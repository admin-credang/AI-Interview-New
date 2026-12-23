"""Live Interview Guard API - live interviews on Google Meet / Zoom / Teams.

Interviewer (logged in):
  GET    /live-guard/google/status               is Google Calendar connected?
  GET    /live-guard/google/connect-url          Google consent page (calendar permission)
  GET    /live-guard/google/callback             Google sends the interviewer back here
  DELETE /live-guard/google                      disconnect
  POST   /live-guard/interviews                  schedule (+ auto Google Meet + invites)
  GET    /live-guard/interviews                  list
  DELETE /live-guard/interviews/{id}             cancel (calendar event too)
  POST   /live-guard/interviews/{id}/resend      send the invitation e-mail again
  POST   /live-guard/interviews/{id}/command     start a check on the candidate's page
  POST   /live-guard/interviews/{id}/report      the tool uploads its PDF + JSON (automatic)
  GET    /live-guard/interviews/{id}/report.pdf  download the saved PDF

Candidate (no login, secret token in the link):
  GET    /live-guard/public/{token}              interview details for the check page
  GET    /live-guard/public/{token}/command      next check to run (polled every 3 s)
"""

import json
import os
import secrets
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlencode, urlparse
from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import RedirectResponse, Response
from jose import JWTError, jwt
from pydantic import BaseModel, EmailStr, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session

from app.api.auth.auth import ALGORITHM, SECRET_KEY, get_current_user
from app.config import settings
from app.database import get_db
from app.models.user import User
from app.services import mailbox as mailbox_service
from app.services.email_service import send_email
from app.services.url_config import FrontendURLConfigurationError, frontend_base_url

from . import google_calendar, team
from . import audio_analysis as audio_mod
from .google_calendar import CalendarError
from .models import TABLES, LiveGuardGoogleAccount, LiveGuardInterview

PUBLIC_DIR = "live-guard"  # frontend/public/live-guard
HIRING_ROLES = {"interviewer", "admin"}
PLATFORM_NAMES = {"meet": "Google Meet", "zoom": "Zoom", "teams": "Microsoft Teams"}
PLATFORM_HOSTS = {
    "meet": ("meet.google.com",),
    "zoom": ("zoom.us",),
    "teams": ("teams.microsoft.com", "teams.live.com"),
}
MAX_PDF_BYTES = 25 * 1024 * 1024
MAX_AUDIO_BYTES = 25 * 1024 * 1024
COMMAND_TTL = {"calibrate": 120, "challenge": 240}  # seconds a command stays valid
STATE_PURPOSE = "live-guard-calendar"


# ------------------------------------------------------------------ tables (created on first use)

_tables_ready = False
_tables_lock = threading.Lock()


def ensure_tables() -> None:
    """Creates this feature's own tables once. Nothing else in the database is changed."""
    global _tables_ready
    if _tables_ready:
        return
    with _tables_lock:
        if _tables_ready:
            return
        try:
            from app.database import engine

            for table in TABLES:
                table.create(bind=engine, checkfirst=True)
            _tables_ready = True
        except Exception as exc:  # the request itself will report a DB problem
            print(f"Live Interview Guard: table setup skipped: {exc}")


router = APIRouter(prefix="/live-guard", tags=["Live Interview Guard"], dependencies=[Depends(ensure_tables)])


# ------------------------------------------------------------------ helpers

def _hiring_user(current_user: User = Depends(get_current_user)) -> User:
    if current_user.role not in HIRING_ROLES:
        raise HTTPException(status_code=403, detail="Only interviewers and admins can use Live Interview Guard.")
    return current_user


@router.get("/audio-analysis/status")
def audio_analysis_status(user: User = Depends(_hiring_user)):
    return audio_mod.check_install()


@router.post("/audio-analysis")
def analyze_audio(
    audio: UploadFile = File(...),
    segments: str = Form("[]"),
    language: str = Form("en"),
    user: User = Depends(_hiring_user),
):
    data = audio.file.read(MAX_AUDIO_BYTES + 1)
    if not data:
        raise HTTPException(status_code=400, detail="Audio is required.")
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(status_code=413, detail="The audio recording is too large.")

    parsed_segments = audio_mod.parse_segments(segments)
    if not parsed_segments:
        raise HTTPException(status_code=400, detail="Valid audio segments are required.")

    suffix = Path(audio.filename or "").suffix.lower()
    if suffix not in {".webm", ".ogg", ".mp4", ".m4a", ".wav", ".mp3"}:
        suffix = ".webm"
    path = audio_mod.save_upload(data, suffix)
    try:
        normalized_language = (language or "en").split("-", 1)[0].strip().lower()
        return audio_mod.analyse_file(
            path,
            parsed_segments,
            normalized_language or "en",
        )
    except audio_mod.AnalysisUnavailable as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    finally:
        if os.path.exists(path):
            os.remove(path)


def _own(db: Session, interview_id: UUID, user: User) -> LiveGuardInterview:
    row = db.query(LiveGuardInterview).filter(LiveGuardInterview.id == interview_id).first()
    if not row or (user.role != "admin" and row.created_by != user.id and not team.can_open(db, row.id, user)):
        raise HTTPException(status_code=404, detail="Interview not found.")
    return row


def _frontend() -> str:
    try:
        return frontend_base_url(settings.frontend_base_url)
    except FrontendURLConfigurationError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


def _clean_api_base(value: str | None) -> str:
    value = (value or "").strip().rstrip("/")
    parsed = urlparse(value)
    if parsed.scheme in {"http", "https"} and parsed.netloc and not parsed.query and not parsed.fragment:
        return value
    return ""


def _google(db: Session, user_id) -> LiveGuardGoogleAccount | None:
    return db.query(LiveGuardGoogleAccount).filter(LiveGuardGoogleAccount.user_id == user_id).first()


def _refresh_token(acc: LiveGuardGoogleAccount | None) -> str | None:
    return mailbox_service.decrypt(acc.refresh_token_enc) if acc else None


def companion_link(row: LiveGuardInterview, api_base: str = "") -> str:
    params = {"t": row.candidate_token}
    if api_base:
        params["api"] = api_base
    return f"{_frontend()}/{PUBLIC_DIR}/Candidate_Companion.html?{urlencode(params)}"


def _valid_meeting(platform: str, url: str) -> bool:
    try:
        u = urlparse(url)
    except ValueError:
        return False
    host = (u.hostname or "").lower()
    return u.scheme == "https" and any(host == h or host.endswith("." + h) for h in PLATFORM_HOSTS[platform])


def _invite_text(row: LiveGuardInterview, interviewer: User, link: str) -> tuple[str, str]:
    platform = PLATFORM_NAMES.get(row.platform, "online")
    company = settings.company_name
    when = row.starts_at.strftime("%A, %d %B %Y, %H:%M UTC") if row.starts_at else "To be confirmed"
    subject = f"Interview invitation{f' - {row.role}' if row.role else ''} ({platform})"
    body = "\n".join([
        f"Hi {row.candidate_name},",
        "",
        f"Thank you for your interest{f' in the {row.role} role' if row.role else ''} at {company}.",
        f"Your interview will be on {platform}.",
        "",
        f"When:  {when} ({row.duration_min} minutes)",
        f"Join:  {row.meeting_url or 'the meeting link will be shared with you'}",
        "",
        "Interview check page (please open it 5 minutes before the interview and keep it open):",
        link,
        "",
        "How to prepare:",
        "  - Use a laptop or desktop with Google Chrome and a working camera and microphone.",
        "  - Sit in a quiet, well-lit place so your face, hands and desk are visible.",
        "  - Please do not use a virtual background or blur.",
        "  - During the interview the check page may ask you to look at a few numbers on",
        "    the screen and say them aloud (about 1 minute). It starts by itself.",
        "",
        "The interview may be recorded and transcribed, and an AI tool looks at the camera",
        "(face / eye direction) to keep the interview fair. It cannot see your files or other tabs.",
        "",
        "Best regards,",
        interviewer.name or company,
        company,
    ])
    return subject, body


def _send_invite(row: LiveGuardInterview, interviewer: User, link: str) -> str:
    subject, body = _invite_text(row, interviewer, link)
    sent, info = send_email(
        row.candidate_email,
        subject,
        body,
        from_name=settings.company_name,
        reply_to=interviewer.email,
        mailbox=mailbox_service.gmail_account(interviewer),
    )
    return ("Invitation e-mail sent" if sent else f"Invitation e-mail not sent: {info}")[:500]


def serialize(row: LiveGuardInterview, api_base: str = "") -> dict:
    now = datetime.now(timezone.utc)
    seen = row.candidate_seen_at
    try:
        link = companion_link(row, api_base)
    except HTTPException:
        link = None
    return {
        "id": str(row.id),
        "candidate_name": row.candidate_name,
        "candidate_email": row.candidate_email,
        "role": row.role,
        "platform": row.platform,
        "meeting_url": row.meeting_url,
        "starts_at": row.starts_at.isoformat() if row.starts_at else None,
        "duration_min": row.duration_min,
        "calendar_event": bool(row.calendar_event_id),
        "invite_status": row.invite_status,
        "candidate_link": link,
        "candidate_online": bool(seen and (now - seen).total_seconds() < 30),
        "candidate_seen_at": seen.isoformat() if seen else None,
        "report": {
            "available": bool(row.report_pdf),
            "final_status": row.final_status,
            "filename": row.report_filename,
            "at": row.report_at.isoformat() if row.report_at else None,
            "reasons": ((row.report_json or {}).get("reasons") or [])[:8],
        },
        "created_at": row.created_at.isoformat() if row.created_at else None,
    }


# ------------------------------------------------------------------ Google Calendar connection

@router.get("/google/status")
def google_status(db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    acc = _google(db, user.id)
    return {
        "configured": google_calendar.configured(),
        "connected": bool(acc),
        "email": acc.email if acc else None,
        "redirect_uri": google_calendar.redirect_uri(),
    }


@router.get("/google/connect-url")
def google_connect_url(user: User = Depends(_hiring_user)):
    state = jwt.encode(
        {"purpose": STATE_PURPOSE, "sub": str(user.id), "exp": datetime.now(timezone.utc) + timedelta(minutes=10)},
        SECRET_KEY, algorithm=ALGORITHM,
    )
    try:
        return {"url": google_calendar.auth_url(state, login_hint=user.email)}
    except CalendarError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from None


@router.get("/google/callback")
def google_callback(
    code: str | None = Query(None),
    state: str | None = Query(None),
    error: str | None = Query(None),
    db: Session = Depends(get_db),
):
    back = f"{_frontend()}/dashboard/live-guard"

    def fail(msg: str):
        return RedirectResponse(f"{back}?{urlencode({'calendar_error': msg[:300]})}", status_code=302)

    try:
        data = jwt.decode(state or "", SECRET_KEY, algorithms=[ALGORITHM])
        if data.get("purpose") != STATE_PURPOSE:
            raise JWTError("wrong purpose")
        user_id = UUID(str(data.get("sub")))
    except (JWTError, ValueError):
        return fail("The Google sign-in link expired. Press Connect again.")
    if error:
        return fail("Google Calendar access was not allowed." if error == "access_denied" else f"Google returned: {error}")
    try:
        email, refresh = google_calendar.exchange_code(code or "")
    except CalendarError as exc:
        return fail(str(exc))

    acc = _google(db, user_id)
    if acc:
        acc.email = email
        acc.refresh_token_enc = mailbox_service.encrypt(refresh)
        acc.connected_at = datetime.now(timezone.utc)
    else:
        db.add(LiveGuardGoogleAccount(user_id=user_id, email=email, refresh_token_enc=mailbox_service.encrypt(refresh)))
    db.commit()
    return RedirectResponse(f"{back}?calendar=connected", status_code=302)


@router.delete("/google")
def google_disconnect(db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    acc = _google(db, user.id)
    if acc:
        token = _refresh_token(acc)
        if token:
            google_calendar.revoke(token)
        db.delete(acc)
        db.commit()
    return {"connected": False}


# ------------------------------------------------------------------ interviews

class InterviewCreate(BaseModel):
    candidate_name: str = Field(min_length=1, max_length=200)
    candidate_email: EmailStr
    role: str | None = Field(default=None, max_length=200)
    platform: Literal["meet", "zoom", "teams"] = "meet"
    meeting_url: str | None = Field(default=None, max_length=2000)  # empty + meet = create automatically
    starts_at: datetime | None = None
    duration_min: int = Field(default=45, ge=10, le=480)
    send_invite: bool = True
    api_base: str | None = Field(default=None, max_length=500)  # this API's URL as the browser sees it


@router.post("/interviews")
def create_interview(payload: InterviewCreate, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    meeting = (payload.meeting_url or "").strip()
    starts = payload.starts_at
    if starts and starts.tzinfo is None:
        starts = starts.replace(tzinfo=timezone.utc)

    auto_meet = payload.platform == "meet" and not meeting
    refresh = None
    if auto_meet:
        if not starts:
            raise HTTPException(status_code=400, detail="Pick the date & time so the Google Meet can be created.")
        refresh = _refresh_token(_google(db, user.id))
        if not refresh:
            raise HTTPException(status_code=400, detail="Connect Google Calendar first (button at the top of Live Interview Guard) so the Meet link can be created automatically.")
    elif not _valid_meeting(payload.platform, meeting):
        raise HTTPException(status_code=400, detail=f"Paste a valid {PLATFORM_NAMES[payload.platform]} meeting link (https://…).")

    _frontend()

    row = LiveGuardInterview(
        created_by=user.id,
        candidate_name=payload.candidate_name.strip(),
        candidate_email=str(payload.candidate_email).strip().lower(),
        role=(payload.role or "").strip() or None,
        platform=payload.platform,
        meeting_url=meeting or None,
        starts_at=starts,
        duration_min=payload.duration_min,
        candidate_token=secrets.token_urlsafe(24),
    )
    api_base = _clean_api_base(payload.api_base)
    link = companion_link(row, api_base)

    if auto_meet:
        try:
            event = google_calendar.create_meet_event(
                refresh,
                summary=f"Interview: {row.candidate_name}{f' - {row.role}' if row.role else ''}",
                description=(
                    f"Interview with {settings.company_name}.\n\n"
                    f"Interview check page (open it 5 minutes before and keep it open):\n{link}\n\n"
                    "Please use a laptop / desktop with Google Chrome and your camera ON."
                ),
                start=starts,
                end=starts + timedelta(minutes=payload.duration_min),
                attendee_email=row.candidate_email,
            )
        except CalendarError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from None
        row.meeting_url = event["meet_url"]
        row.calendar_event_id = event["event_id"]

    statuses = []
    if row.calendar_event_id:
        statuses.append("Google Calendar invite sent")
    if payload.send_invite:
        statuses.append(_send_invite(row, user, link))
    row.invite_status = " · ".join(statuses) or "Not sent"

    db.add(row)
    db.commit()
    db.refresh(row)
    return serialize(row, api_base)


@router.get("/interviews")
def list_interviews(api_base: str | None = Query(None), db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    q = db.query(LiveGuardInterview)
    if user.role != "admin":
        mine = LiveGuardInterview.created_by == user.id
        shared = team.team_ids(db, user)  # rounds of the companies this recruiter works for
        q = q.filter(or_(mine, LiveGuardInterview.id.in_(shared)) if shared else mine)
    rows = q.order_by(LiveGuardInterview.created_at.desc()).limit(200).all()
    base = _clean_api_base(api_base)
    return {"interviews": [serialize(r, base) for r in rows]}


@router.delete("/interviews/{interview_id}")
def cancel_interview(interview_id: UUID, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    row = _own(db, interview_id, user)
    if row.calendar_event_id:
        token = _refresh_token(_google(db, row.created_by))
        if token:
            google_calendar.delete_event(token, row.calendar_event_id)
    db.delete(row)
    db.commit()
    return {"deleted": True}


class ResendRequest(BaseModel):
    api_base: str | None = Field(default=None, max_length=500)


@router.post("/interviews/{interview_id}/resend")
def resend_invite(interview_id: UUID, payload: ResendRequest | None = None, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    row = _own(db, interview_id, user)
    base = _clean_api_base(payload.api_base if payload else None)
    row.invite_status = _send_invite(row, user, companion_link(row, base))
    db.commit()
    db.refresh(row)
    return serialize(row, base)


class CommandRequest(BaseModel):
    type: Literal["calibrate", "challenge"]
    code: str | None = Field(default=None, max_length=12)


@router.post("/interviews/{interview_id}/command")
def send_command(interview_id: UUID, payload: CommandRequest, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    row = _own(db, interview_id, user)
    command = {"type": payload.type, "at": datetime.now(timezone.utc).isoformat()}
    if payload.type == "challenge":
        code = "".join(ch for ch in (payload.code or "") if ch.isdigit())
        if len(code) != 6:
            raise HTTPException(status_code=400, detail="The attention-check code has 6 digits.")
        command["code"] = code
    row.command_seq = (row.command_seq or 0) + 1
    command["seq"] = row.command_seq
    row.command = command
    db.commit()
    return {"ok": True, "command": command, "seq": row.command_seq, "candidate_online": serialize(row)["candidate_online"]}


@router.post("/interviews/{interview_id}/report")
async def upload_report(
    interview_id: UUID,
    pdf: UploadFile = File(...),
    report: str = Form("{}"),
    db: Session = Depends(get_db),
    user: User = Depends(_hiring_user),
):
    row = _own(db, interview_id, user)
    data = await pdf.read(MAX_PDF_BYTES + 1)
    if len(data) > MAX_PDF_BYTES:
        raise HTTPException(status_code=413, detail="The PDF report is too large.")
    if not data.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="That is not a PDF file.")
    try:
        parsed = json.loads(report or "{}")
        if not isinstance(parsed, dict):
            parsed = {}
    except ValueError:
        parsed = {}
    status = parsed.get("finalStatus") if isinstance(parsed.get("finalStatus"), dict) else {}
    row.report_pdf = data
    row.report_json = parsed
    row.report_filename = (pdf.filename or "Interview_Report.pdf")[:255]
    row.final_status = str(status.get("level") or "")[:60] or None
    row.report_at = datetime.now(timezone.utc)
    # a hand monitoring section that arrived before this report: add it now
    _attach_pending_hand(row, user)
    db.commit()
    try:
        team.report_saved(db, row, user)
    except Exception as exc:  # the report itself is already saved
        db.rollback()
        print(f"Live Guard: pipeline was not told about the report: {type(exc).__name__}")
    return {"saved": True, "final_status": row.final_status}


@router.get("/interviews/{interview_id}/report.pdf")
def download_report(interview_id: UUID, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    row = _own(db, interview_id, user)
    if not row.report_pdf:
        raise HTTPException(status_code=404, detail="No report has been saved for this interview yet.")
    name = (row.report_filename or "Interview_Report.pdf").replace('"', "")
    return Response(content=row.report_pdf, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


# ------------------------------------------------------------------ hand monitoring report
#
# The Live Guard page follows the candidate's hands on the shared meeting
# video (handGuard.js). When the interview ends it sends the summary and a
# few proof photos here: we build a "Hand, finger and arm monitoring" PDF
# section, return it for download and add it to the end of the interview's
# saved Live Guard report. When the tool's report is not saved yet, the
# section waits (30 min) and is added as soon as the report arrives.

HAND_PENDING_MINUTES = 30
_HAND_PENDING: dict = {}  # user id -> {"pdf", "summary", "at"}
_HAND_LOCK = threading.Lock()


class HandPhoto(BaseModel):
    type: str = Field(..., max_length=40)
    t: int = Field(0, ge=0, le=86_400)
    image: str = Field(..., max_length=400_000)


class HandReportRequest(BaseModel):
    summary: dict
    photos: list[HandPhoto] = Field(default_factory=list, max_length=12)
    title: str | None = Field(None, max_length=120)
    attach: bool = True


def _merge_hand(row: LiveGuardInterview, pdf: bytes, summary: dict) -> None:
    from .hand_report import append_pdf, hand_level

    level, why = hand_level(summary)
    report = dict(row.report_json or {})
    report["hand_monitoring"] = {**summary, "level": level, "why": why}
    row.report_json = report
    merged = append_pdf(row.report_pdf, pdf) if row.report_pdf else None
    if merged:
        row.report_pdf = merged


def _attach_pending_hand(row: LiveGuardInterview, user: User) -> None:
    with _HAND_LOCK:
        item = _HAND_PENDING.pop(str(user.id), None)
    if not item:
        return
    if datetime.now(timezone.utc) - item["at"] > timedelta(minutes=HAND_PENDING_MINUTES):
        return
    try:
        _merge_hand(row, item["pdf"], item["summary"])
    except Exception:  # never break the report upload
        pass


@router.post("/hand-report")
def hand_report(payload: HandReportRequest, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    """Hand, finger and arm monitoring section -> PDF download, and added to
    the interview's saved Live Guard report (now or when it is saved)."""
    from .hand_report import build_hand_report_pdf

    photos = [p.model_dump() for p in payload.photos]
    pdf = build_hand_report_pdf(payload.summary, photos, payload.title)
    attached_to = ""
    if payload.attach:
        since = datetime.now(timezone.utc) - timedelta(minutes=HAND_PENDING_MINUTES)
        row = (
            db.query(LiveGuardInterview)
            .filter(LiveGuardInterview.created_by == user.id,
                    LiveGuardInterview.report_pdf.isnot(None),
                    LiveGuardInterview.report_at >= since)
            .order_by(LiveGuardInterview.report_at.desc())
            .first()
        )
        if row is not None:
            _merge_hand(row, pdf, payload.summary)
            db.commit()
            attached_to = row.candidate_name or "the interview"
        else:
            with _HAND_LOCK:
                _HAND_PENDING[str(user.id)] = {
                    "pdf": pdf, "summary": payload.summary, "at": datetime.now(timezone.utc)}
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={
            "Content-Disposition": 'attachment; filename="Hand_Monitoring_Report.pdf"',
            "X-Attached-To": attached_to[:80].encode("ascii", "ignore").decode(),
            "Access-Control-Expose-Headers": "X-Attached-To",
        },
    )


class ObjectCheckRequest(BaseModel):
    image: str = Field(..., min_length=100, max_length=400_000)
    look: str | None = Field("forward", max_length=20)
    run: str = Field("live", max_length=40)
    count_persons: bool = True


@router.post("/object-check")
def object_check(payload: ObjectCheckRequest, user: User = Depends(_hiring_user)):
    """YOLOv8 object & person check (AI_CHEATING_DETECTION) on the candidate's
    picture from the meeting. Alerts come back with a photo (boxes drawn)."""
    from app.services import object_detection

    if not payload.image.startswith("data:image/"):
        raise HTTPException(status_code=422, detail="Image expected")
    try:
        return object_detection.check_picture(
            f"lg:{user.id}:{payload.run}", payload.image, payload.look or "forward", payload.count_persons)
    except Exception as exc:  # never break the guard
        return {"enabled": False, "reason": f"check failed: {exc}", "alerts": []}


class EyeMLTrain(BaseModel):
    run: str = Field("live", max_length=40)
    samples: list[dict] = Field(..., max_length=4000)
    screen_w: float | None = None
    screen_h: float | None = None


class EyeMLFrames(BaseModel):
    run: str = Field("live", max_length=40)
    frames: list[dict] = Field(default_factory=list, max_length=600)
    summary: bool = False


@router.post("/eye-ml/train")
def eye_ml_train(payload: EyeMLTrain, user: User = Depends(_hiring_user)):
    """ML eye movement (Random Forest) for the candidate in the meeting: trained
    from the console's 9-number gaze calibration."""
    from app.services import eye_ml
    try:
        return eye_ml.train(f"lg:{user.id}:{payload.run}", payload.samples, payload.screen_w, payload.screen_h)
    except Exception as exc:
        return {"enabled": False, "reason": f"training failed: {exc}"}


@router.post("/eye-ml/frames")
def eye_ml_frames(payload: EyeMLFrames, user: User = Depends(_hiring_user)):
    from app.services import eye_ml
    try:
        return eye_ml.frames(f"lg:{user.id}:{payload.run}", payload.frames, want_summary=payload.summary)
    except Exception as exc:
        return {"enabled": False, "reason": f"prediction failed: {exc}", "matches": []}


# ------------------------------------------------------------------ candidate (no login)

def _by_token(db: Session, token: str) -> LiveGuardInterview:
    row = None
    if 16 <= len(token or "") <= 64:
        row = db.query(LiveGuardInterview).filter(LiveGuardInterview.candidate_token == token).first()
    if not row:
        raise HTTPException(status_code=404, detail="This interview link is not valid any more.")
    return row


@router.get("/public/{token}")
def public_interview(token: str, db: Session = Depends(get_db)):
    row = _by_token(db, token)
    interviewer = db.query(User).filter(User.id == row.created_by).first()
    return {
        "candidate_name": row.candidate_name,
        "role": row.role,
        "platform": row.platform,
        "platform_name": PLATFORM_NAMES.get(row.platform, row.platform),
        "meeting_url": row.meeting_url,
        "starts_at": row.starts_at.isoformat() if row.starts_at else None,
        "duration_min": row.duration_min,
        "company": settings.company_name,
        "interviewer": interviewer.name if interviewer else None,
    }


@router.get("/public/{token}/command")
def public_command(token: str, after: int = Query(0, ge=0), db: Session = Depends(get_db)):
    row = _by_token(db, token)
    row.candidate_seen_at = datetime.now(timezone.utc)
    db.commit()
    command = row.command or {}
    seq = int(command.get("seq") or 0)
    if seq <= after:
        return {"seq": seq, "command": None}
    try:
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(command["at"])).total_seconds()
    except (KeyError, ValueError, TypeError):
        age = 10**9
    if age > COMMAND_TTL.get(command.get("type"), 120):
        return {"seq": seq, "command": None}
    return {"seq": seq, "command": {"type": command.get("type"), "code": command.get("code")}}
