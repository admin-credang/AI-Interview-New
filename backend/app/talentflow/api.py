"""
TalentFlow AI backend (v123).

Replaces the mock API layer of CandidateLifecycleAI.jsx. Every record belongs
to ONE recruiter (the logged-in interviewer); nobody else can read or change it.

  GET    /talentflow/bootstrap                         everything for the screen
  POST   /talentflow/seed                              sample data (only when empty)
  DELETE /talentflow/sample                            remove the sample candidates
  POST   /talentflow/clients                           new client company
  PUT    /talentflow/clients/{id}/rounds               its interview rounds
  PATCH  /talentflow/clients/{id}                      notify switches / recruiter / prep kit
  POST   /talentflow/candidates                        new candidate
  PUT    /talentflow/candidates/{id}                   save candidate (stage, scores, feedback ...)
  POST   /talentflow/candidates/{id}/meeting           schedule (real Google Meet when Google is connected)
  DELETE /talentflow/candidates/{id}/meeting           cancel (removes the Google Calendar event)
  POST   /talentflow/candidates/{id}/messages          recruiter message -> real e-mail
  POST   /talentflow/notifications                     automatic round update -> real e-mail
  GET    /talentflow/candidates/{id}/communications    sent messages of one round
  PUT    /talentflow/reminders/settings                reminder settings
  POST   /talentflow/reminders/log                     a reminder that was sent
  GET    /talentflow/ai/interviews                     my AI interviews (for "AI video interview" rounds)
  POST   /talentflow/candidates/{id}/ai-interview      invite to a REAL AI interview of this platform
  GET    /talentflow/candidates/{id}/ai-interview      its status + score

Sample candidates (sample=true, fake e-mails) never get a real e-mail,
calendar invite or interview invitation.
WhatsApp / SMS are not connected: they are recorded as "not connected".
"""

from __future__ import annotations

import json
import os
import random
import re
import string
import uuid
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import JSON, DateTime, String, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, Session, mapped_column
from sqlalchemy.orm.attributes import flag_modified

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.base import Base
from app.models.user import User

MAX_DOC_BYTES = 600_000          # one candidate / client record
MAX_CANDIDATES = 2000
MAX_LOG = 500                    # reminder log entries kept
MAX_NOTIFS = 3000
KINDS = {"human", "ai", "aiVideo", "assignment"}
LOCKED = {"applied", "offer", "onboarding"}
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
AUTO_EMAIL = os.getenv("TALENTFLOW_AUTO_EMAIL", "1").strip().lower() not in {"0", "false", "no", "off"}


# =========================================================
# storage: one JSON document per record, owned by a recruiter
# =========================================================

class TalentflowRecord(Base):
    __tablename__ = "talentflow_records"
    __table_args__ = (UniqueConstraint("owner_id", "kind", "rec_id", name="uq_talentflow_record"),)

    id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    owner_id: Mapped[uuid.UUID] = mapped_column(PGUUID(as_uuid=True), nullable=False, index=True)
    # client | candidate | notification | settings | reminder_log
    kind: Mapped[str] = mapped_column(String(20), nullable=False, index=True)
    rec_id: Mapped[str] = mapped_column(String(120), nullable=False)
    data: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False,
    )


_ready = {"done": False}


def ensure_tables(db: Session = Depends(get_db)):
    if not _ready["done"]:
        try:
            TalentflowRecord.__table__.create(bind=db.get_bind(), checkfirst=True)
            _ready["done"] = True
        except Exception as exc:  # noqa: BLE001
            print(f"talentflow table setup skipped: {exc}")


router = APIRouter(prefix="/talentflow", tags=["TalentFlow AI"], dependencies=[Depends(ensure_tables)])


def _hiring(user: User = Depends(get_current_user)) -> User:
    if (user.role or "").lower() not in ("interviewer", "admin"):
        raise HTTPException(403, "Only recruiters / interviewers can use TalentFlow.")
    return user


def _rows(db: Session, user: User, kind: str):
    return db.query(TalentflowRecord).filter(TalentflowRecord.owner_id == user.id, TalentflowRecord.kind == kind)


def _get(db: Session, user: User, kind: str, rec_id: str) -> TalentflowRecord | None:
    return _rows(db, user, kind).filter(TalentflowRecord.rec_id == str(rec_id)).first()


def _need(db: Session, user: User, kind: str, rec_id: str) -> TalentflowRecord:
    row = _get(db, user, kind, rec_id)
    if row is None:
        raise HTTPException(404, f"{'Candidate' if kind == 'candidate' else 'Client'} not found.")
    return row


def _clean_id(value, what="id") -> str:
    v = str(value or "").strip()
    if not v or len(v) > 120 or not re.match(r"^[A-Za-z0-9_.:\-]+$", v):
        raise HTTPException(400, f"Invalid {what}.")
    return v


def _check_size(doc: dict):
    if len(json.dumps(doc, default=str)) > MAX_DOC_BYTES:
        raise HTTPException(413, "This record is too large to save.")


def _put(db: Session, user: User, kind: str, rec_id: str, data: dict) -> TalentflowRecord:
    _check_size(data)
    row = _get(db, user, kind, rec_id)
    if row is None:
        row = TalentflowRecord(owner_id=user.id, kind=kind, rec_id=str(rec_id), data=data)
        db.add(row)
    else:
        row.data = data
        flag_modified(row, "data")
    return row


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# =========================================================
# validation (same rules as the screen)
# =========================================================

def _validate_rounds(rounds: list) -> list:
    if not isinstance(rounds, list) or len(rounds) > 40:
        raise HTTPException(400, "Rounds must be a list (at most 40).")
    seen_ids, seen_labels, out = set(), set(), []
    for r in rounds:
        if not isinstance(r, dict):
            raise HTTPException(400, "Each round must be an object.")
        rid = _clean_id(r.get("id"), "round id")
        label = str(r.get("label") or "").strip()
        if rid in LOCKED:
            raise HTTPException(400, f'"{rid}" is reserved.')
        if not label or len(label) > 60:
            raise HTTPException(400, "Round names must be 1-60 characters.")
        if label.lower() in LOCKED:
            raise HTTPException(400, f'"{label}" is already a fixed stage.')
        kind = r.get("kind")
        if kind not in KINDS:
            raise HTTPException(400, f'Choose how "{label}" is run.')
        clean = {"id": rid, "label": label, "kind": kind}
        if kind != "human":
            pm = r.get("passMark")
            if not isinstance(pm, (int, float)) or not 0 <= pm <= 100:
                raise HTTPException(400, f'Pass mark for "{label}" must be 0-100.')
            clean["passMark"] = pm
        if r.get("remind") is False:
            clean["remind"] = False
        if rid in seen_ids or label.lower() in seen_labels:
            raise HTTPException(400, f'"{label}" is listed twice.')
        seen_ids.add(rid)
        seen_labels.add(label.lower())
        out.append(clean)
    return out


# =========================================================
# bootstrap / seed
# =========================================================

DEFAULT_REMINDERS = None  # the screen sends its defaults when nothing is saved


@router.get("/bootstrap")
def bootstrap(db: Session = Depends(get_db), user: User = Depends(_hiring)):
    clients = [r.data for r in _rows(db, user, "client").order_by(TalentflowRecord.created_at).all()]
    candidates = [r.data for r in _rows(db, user, "candidate").order_by(TalentflowRecord.created_at.desc()).all()]
    notifs = [r.data for r in _rows(db, user, "notification").order_by(TalentflowRecord.created_at.desc()).limit(MAX_NOTIFS).all()]
    settings_row = _get(db, user, "settings", "reminders")
    log_row = _get(db, user, "reminder_log", "log")
    return {
        "clients": clients,
        "candidates": candidates,
        "notifications": notifs,
        "reminderSettings": settings_row.data if settings_row else DEFAULT_REMINDERS,
        "reminderLog": (log_row.data or {}).get("entries", []) if log_row else [],
        "user": {"name": user.name, "email": user.email},
    }


class SeedBody(BaseModel):
    clients: list[dict] = Field(default_factory=list, max_length=20)
    candidates: list[dict] = Field(default_factory=list, max_length=100)


@router.post("/seed")
def seed(body: SeedBody, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    """First visit: store the sample client(s) and sample candidates (only when empty)."""
    if _rows(db, user, "client").first() is not None:
        return {"seeded": False}
    for c in body.clients:
        cid = _clean_id(c.get("id"), "client id")
        _put(db, user, "client", cid, {**c, "id": cid, "rounds": _validate_rounds(c.get("rounds") or [])})
    for c in body.candidates:
        cid = _clean_id(c.get("id"), "candidate id")
        _put(db, user, "candidate", cid, {**c, "id": cid, "sample": True})
    db.commit()
    return {"seeded": True}


@router.delete("/sample")
def remove_sample(db: Session = Depends(get_db), user: User = Depends(_hiring)):
    removed = 0
    for row in _rows(db, user, "candidate").all():
        if (row.data or {}).get("sample"):
            for n in _rows(db, user, "notification").all():
                if (n.data or {}).get("candidateId") == row.rec_id:
                    db.delete(n)
            db.delete(row)
            removed += 1
    db.commit()
    return {"removed": removed}


# =========================================================
# clients
# =========================================================

@router.post("/clients")
def create_client(client: dict, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    cid = _clean_id(client.get("id"), "client id")
    name = str(client.get("name") or "").strip()
    if not name or len(name) > 120:
        raise HTTPException(400, "Company name must be 1-120 characters.")
    if _get(db, user, "client", cid):
        raise HTTPException(409, "This client already exists.")
    if _rows(db, user, "client").count() >= 200:
        raise HTTPException(400, "Too many clients.")
    data = {**client, "id": cid, "name": name, "rounds": _validate_rounds(client.get("rounds") or [])}
    _put(db, user, "client", cid, data)
    db.commit()
    return data


class RoundsBody(BaseModel):
    rounds: list[dict]


@router.put("/clients/{client_id}/rounds")
def save_rounds(client_id: str, body: RoundsBody, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    row = _need(db, user, "client", client_id)
    data = {**row.data, "rounds": _validate_rounds(body.rounds)}
    _put(db, user, "client", client_id, data)
    db.commit()
    return {"id": client_id, "rounds": data["rounds"]}


@router.patch("/clients/{client_id}")
def update_client(client_id: str, patch: dict, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    row = _need(db, user, "client", client_id)
    allowed = {"notifyWhatsApp", "notifyEmail", "recruiter", "prep"}
    if not patch or set(patch) - allowed:
        raise HTTPException(400, "Unknown client setting.")
    for k in ("notifyWhatsApp", "notifyEmail"):
        if k in patch and not isinstance(patch[k], bool):
            raise HTTPException(400, f"{k} must be true or false.")
    rc = patch.get("recruiter")
    if rc is not None:
        if not isinstance(rc, dict) or (rc.get("email") and not EMAIL_RE.match(rc["email"])):
            raise HTTPException(400, "Enter a valid recruiter email.")
    data = {**row.data, **patch}
    _put(db, user, "client", client_id, data)
    db.commit()
    return {"id": client_id, **patch}


# =========================================================
# candidates
# =========================================================

def _candidate_in(c: dict, cid: str | None = None) -> dict:
    if not isinstance(c, dict):
        raise HTTPException(400, "Candidate must be an object.")
    cid = _clean_id(cid or c.get("id"), "candidate id")
    name = str(c.get("name") or "").strip()
    if not name or len(name) > 120:
        raise HTTPException(400, "Candidate name must be 1-120 characters.")
    email = str(c.get("email") or "").strip()
    if email and not EMAIL_RE.match(email):
        raise HTTPException(400, "Enter a valid candidate email.")
    if c.get("status") not in (None, "active", "rejected", "hired"):
        raise HTTPException(400, "Unknown status.")
    return {**c, "id": cid, "name": name, "email": email}


@router.post("/candidates")
def create_candidate(c: dict, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    data = _candidate_in(c)
    if _rows(db, user, "candidate").count() >= MAX_CANDIDATES:
        raise HTTPException(400, "Candidate limit reached.")
    data["sample"] = False  # added for real
    if _get(db, user, "candidate", data["id"]):
        raise HTTPException(409, "This candidate already exists.")
    _put(db, user, "candidate", data["id"], data)
    db.commit()
    return data


@router.put("/candidates/{candidate_id}")
def sync_candidate(candidate_id: str, c: dict, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    row = _get(db, user, "candidate", candidate_id)
    data = _candidate_in(c, candidate_id)
    # the screen can never turn a sample into a real candidate (or back), and
    # never overwrite the real AI interview link the server made
    data["sample"] = bool((row.data or {}).get("sample")) if row else bool(c.get("sample"))
    if row and (row.data or {}).get("aiInterview") and not data.get("aiInterview"):
        data["aiInterview"] = row.data["aiInterview"]
    _put(db, user, "candidate", candidate_id, data)
    db.commit()
    return data


# =========================================================
# messages and automatic notifications -> real e-mail
# =========================================================

CHANNELS = {"email", "whatsapp", "sms", "inapp"}


def _deliver_email(user: User, cand: dict, subject: str, body: str) -> str:
    if cand.get("sample"):
        return "not sent (sample candidate)"
    to = str(cand.get("email") or "").strip()
    if not EMAIL_RE.match(to):
        return "not sent (no e-mail address)"
    try:
        from app.config import settings
        from app.services import mailbox as mailbox_service
        from app.services.email_service import send_email

        sent, info = send_email(
            to, subject or "Update on your application", body,
            from_name=settings.company_name, reply_to=user.email,
            mailbox=mailbox_service.gmail_account(user),
        )
        return "sent" if sent else f"not sent ({info})"[:200]
    except Exception as exc:  # noqa: BLE001
        return f"not sent ({type(exc).__name__})"


def _deliveries(user: User, cand: dict, channels: list, subject: str, body: str, send_email_now: bool) -> dict:
    out = {}
    for ch in channels:
        if ch == "email":
            out["email"] = _deliver_email(user, cand, subject, body) if send_email_now else "recorded (automatic e-mails are off)"
        elif ch == "inapp":
            out["inapp"] = "shown in the candidate portal"
        else:
            out[ch] = "not connected"  # WhatsApp / SMS provider not set up
    return out


def _store_notif(db, user, cand: dict, *, subject: str, text: str, channels: list, round_id: str | None,
                 manual: bool, kind: str, resent_from: str | None, delivery: dict) -> dict:
    nid = uuid.uuid4().hex[:16]
    rec = {
        "id": nid, "candidateId": cand["id"], "subject": subject, "text": text, "channels": channels,
        "at": _now(), "round": round_id, "manual": manual, "kind": kind, "resentFrom": resent_from,
        "delivery": delivery, "to": {"email": cand.get("email"), "phone": cand.get("phone")},
    }
    _put(db, user, "notification", nid, rec)
    return rec


class MessageBody(BaseModel):
    channels: list[str] = Field(..., min_length=1, max_length=4)
    title: str | None = Field(None, max_length=200)
    body: str = Field(..., min_length=1, max_length=10000)
    kind: str | None = Field(None, max_length=30)
    round: str | None = Field(None, max_length=120)
    resentFrom: str | None = Field(None, max_length=60)


@router.post("/candidates/{candidate_id}/messages")
def send_message(candidate_id: str, m: MessageBody, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    cand = _need(db, user, "candidate", candidate_id).data
    if set(m.channels) - CHANNELS:
        raise HTTPException(400, "Unknown channel.")
    if m.kind != "feedback" and len(m.body) > 1000:
        raise HTTPException(400, "Messages can be up to 1000 characters.")
    if "email" in m.channels and not (m.title or "").strip():
        raise HTTPException(400, "Add an email subject.")
    delivery = _deliveries(user, cand, m.channels, (m.title or "").strip(), m.body.strip(), True)
    rec = _store_notif(db, user, cand, subject=(m.title or "").strip() or "Message from the hiring team", text=m.body.strip(),
                       channels=m.channels, round_id=m.round or cand.get("stageId"), manual=True,
                       kind="aiFeedback" if m.kind == "feedback" else "manual", resent_from=m.resentFrom, delivery=delivery)
    db.commit()
    return {"ok": True, "id": rec["id"], "delivery": delivery}


class NotifBody(BaseModel):
    candidateId: str
    title: str = Field(..., max_length=200)
    body: str = Field(..., max_length=4000)
    channels: list[str] = Field(..., max_length=4)
    round: str | None = Field(None, max_length=120)
    kind: str | None = Field(None, max_length=40)


@router.post("/notifications")
def record_notification(n: NotifBody, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    """Automatic round update / reminder: stored, and e-mailed to real candidates."""
    cand = _need(db, user, "candidate", n.candidateId).data
    channels = [c for c in n.channels if c in CHANNELS]
    delivery = _deliveries(user, cand, channels, n.title, n.body, AUTO_EMAIL)
    rec = _store_notif(db, user, cand, subject=n.title, text=n.body, channels=channels, round_id=n.round,
                       manual=False, kind=n.kind or "auto", resent_from=None, delivery=delivery)
    db.commit()
    return {"ok": True, "id": rec["id"], "delivery": delivery}


@router.get("/candidates/{candidate_id}/communications")
def communications(candidate_id: str, round: str = Query(..., max_length=120),
                   db: Session = Depends(get_db), user: User = Depends(_hiring)):
    cand = _need(db, user, "candidate", candidate_id).data
    out = []
    for row in _rows(db, user, "notification").order_by(TalentflowRecord.created_at.desc()).all():
        n = row.data or {}
        if n.get("candidateId") != candidate_id or (n.get("round") or cand.get("stageId")) != round:
            continue
        to = n.get("to") or {}
        ch = n.get("channels") or []
        msg = {
            "id": n["id"], "sentAt": n.get("at"), "subject": n.get("subject"),
            "type": "resent" if n.get("resentFrom") else ("manual" if n.get("manual") else "automatic"),
            "aiFeedback": n.get("kind") == "aiFeedback", "delivery": n.get("delivery") or {},
        }
        if "email" in ch:
            msg["email"] = {"subject": n.get("subject"), "body": n.get("text"), "to": to.get("email")}
        if "whatsapp" in ch:
            msg["whatsapp"] = {"body": n.get("text"), "to": to.get("phone")}
        if "sms" in ch:
            msg["sms"] = {"body": n.get("text"), "to": to.get("phone")}
        if "inapp" in ch:
            msg["inapp"] = {"body": n.get("text")}
        out.append(msg)
    return {"messages": out}


# =========================================================
# reminders (the screen works them out; settings + log are saved here)
# =========================================================

@router.put("/reminders/settings")
def save_reminder_settings(s: dict, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    if not isinstance(s.get("enabled"), bool) or not isinstance(s.get("types"), dict):
        raise HTTPException(400, "Turn automatic reminders on or off.")
    _put(db, user, "settings", "reminders", s)
    db.commit()
    return s


@router.post("/reminders/log")
def log_reminder(entry: dict, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    row = _get(db, user, "reminder_log", "log")
    entries = ((row.data or {}).get("entries", []) if row else [])
    entries = [entry, *entries][:MAX_LOG]
    _put(db, user, "reminder_log", "log", {"entries": entries})
    db.commit()
    return {"ok": True, "count": len(entries)}


# =========================================================
# interview scheduling: real Google Meet when Google is connected
# =========================================================

DURATIONS = {30, 45, 60, 90}
IST = timezone(timedelta(hours=5, minutes=30))


def _demo_meet() -> str:
    pick = lambda n: "".join(random.choice(string.ascii_lowercase) for _ in range(n))  # noqa: E731
    return f"https://meet.google.com/{pick(3)}-{pick(4)}-{pick(3)}"


class MeetingBody(BaseModel):
    platform: str = Field(..., pattern="^(gmeet|teams)$")
    date: str = Field(..., pattern=r"^\d{4}-\d{2}-\d{2}$")
    time: str = Field(..., pattern=r"^\d{2}:\d{2}$")
    duration: int
    interviewers: list[str] = Field(default_factory=list, max_length=20)
    notes: str = Field("", max_length=1000)
    link: str | None = Field(None, max_length=500)
    round: str | None = Field(None, max_length=120)


@router.post("/candidates/{candidate_id}/meeting")
def schedule(candidate_id: str, m: MeetingBody, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    cand = _need(db, user, "candidate", candidate_id).data
    if m.duration not in DURATIONS:
        raise HTTPException(400, "Choose a valid duration.")
    bad = next((e for e in m.interviewers if not EMAIL_RE.match(e)), None)
    if bad:
        raise HTTPException(400, f'"{bad}" isn\'t a valid email address.')
    try:
        start = datetime.strptime(f"{m.date} {m.time}", "%Y-%m-%d %H:%M").replace(tzinfo=IST)
    except ValueError:
        raise HTTPException(400, "Pick a date and time.") from None
    if start < datetime.now(timezone.utc):
        raise HTTPException(400, "The interview time must be in the future.")
    out = m.model_dump(exclude={"round"})
    link = (m.link or "").strip()
    if link:
        if not re.match(r"^https://", link):
            raise HTTPException(400, "The meeting link must start with https://")
        out["link"] = link
        out["created"] = "pasted"
        return out
    if cand.get("sample"):
        out["link"] = _demo_meet() if m.platform == "gmeet" else f"https://teams.microsoft.com/l/meetup-join/demo-{uuid.uuid4().hex[:12]}"
        out["created"] = "demo (sample candidate)"
        return out
    if m.platform != "gmeet":
        raise HTTPException(400, "Paste the Microsoft Teams meeting link (Teams links can't be created automatically yet).")
    from app.live_guard import google_calendar
    from app.live_guard.google_calendar import CalendarError
    from app.live_guard.models import LiveGuardGoogleAccount
    from app.services import mailbox as mailbox_service

    acc = db.query(LiveGuardGoogleAccount).filter(LiveGuardGoogleAccount.user_id == user.id).first()
    refresh = mailbox_service.decrypt(acc.refresh_token_enc) if acc else None
    if not refresh:
        raise HTTPException(400, "Connect your Google account in Live Interview Guard (Connect Google) to create Google Meet links automatically, or paste the meeting link.")
    if not EMAIL_RE.match(str(cand.get("email") or "")):
        raise HTTPException(400, "This candidate has no e-mail address for the calendar invite.")
    try:
        event = google_calendar.create_meet_event(
            refresh,
            summary=f"Interview: {cand.get('name')} - {cand.get('role') or ''}".strip(" -"),
            description=(m.notes or "") + ("\n\nInterviewers: " + ", ".join(m.interviewers) if m.interviewers else ""),
            start=start, end=start + timedelta(minutes=m.duration), attendee_email=cand["email"],
        )
    except CalendarError as exc:
        raise HTTPException(502, str(exc)) from None
    out["link"] = event["meet_url"]
    out["eventId"] = event["event_id"]
    out["created"] = "Google Calendar invite sent"
    return out


@router.delete("/candidates/{candidate_id}/meeting")
def cancel(candidate_id: str, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    cand = _need(db, user, "candidate", candidate_id).data
    event_id = ((cand.get("meeting") or {}).get("eventId"))
    removed = False
    if event_id:
        try:
            from app.live_guard import google_calendar
            from app.live_guard.models import LiveGuardGoogleAccount
            from app.services import mailbox as mailbox_service

            acc = db.query(LiveGuardGoogleAccount).filter(LiveGuardGoogleAccount.user_id == user.id).first()
            refresh = mailbox_service.decrypt(acc.refresh_token_enc) if acc else None
            if refresh:
                google_calendar.delete_event(refresh, event_id)
                removed = True
        except Exception as exc:  # noqa: BLE001
            print("TalentFlow: calendar event not removed:", exc)
    return {"ok": True, "calendarRemoved": removed}


# =========================================================
# REAL AI interview (this platform) for "AI video interview" rounds
# =========================================================

@router.get("/ai/interviews")
def my_ai_interviews(db: Session = Depends(get_db), user: User = Depends(_hiring)):
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration

    q = db.query(Interview)
    if user.role != "admin":
        q = q.filter(Interview.created_by == user.id)
    out = []
    for iv in q.order_by(Interview.created_at.desc()).limit(200).all():
        cfg = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == iv.id).first()
        extra = (cfg.extra_config or {}) if cfg else {}
        if extra.get("coding_only"):
            continue  # hidden coding tests from Live Guard
        out.append({"id": str(iv.id), "title": iv.title, "status": getattr(iv, "status", None)})
    return {"interviews": out}


class AIInviteBody(BaseModel):
    interview_id: UUID
    send_email: bool = True


def _own_interview(db: Session, user: User, interview_id):
    from app.models.interview import Interview

    iv = db.query(Interview).filter(Interview.id == interview_id).first()
    if iv is None or (user.role != "admin" and iv.created_by != user.id):
        raise HTTPException(404, "Interview not found.")
    return iv


@router.post("/candidates/{candidate_id}/ai-interview")
def send_ai_interview(candidate_id: str, body: AIInviteBody, background_tasks: BackgroundTasks,
                      db: Session = Depends(get_db), user: User = Depends(_hiring)):
    row = _need(db, user, "candidate", candidate_id)
    cand = row.data
    if cand.get("sample"):
        raise HTTPException(400, "This is a sample candidate (fake e-mail). Add a real candidate to send a real AI interview.")
    email = str(cand.get("email") or "").strip().lower()
    if not EMAIL_RE.match(email):
        raise HTTPException(400, "The candidate needs a valid e-mail address.")
    iv = _own_interview(db, user, body.interview_id)
    from app.api.hiring import CandidateIn, InviteRequest, _configured_frontend_base_url, invite_candidates
    from app.models.interview_configuration import InterviewConfiguration
    from app.services.url_config import build_invite_url

    result = invite_candidates(
        iv.id,
        InviteRequest(candidates=[CandidateIn(name=cand.get("name"), email=email, phone=(cand.get("phone") or None))],
                      send_email=body.send_email, role=(cand.get("role") or None)),
        background_tasks, db, user,
    )
    cfg = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == iv.id).first()
    record = (((cfg.extra_config or {}) if cfg else {}).get("invitations") or {}).get(email) or {}
    link = build_invite_url(_configured_frontend_base_url(), record["code"]) if record.get("code") else result.get("link")
    info = {
        "interviewId": str(iv.id), "title": iv.title, "link": link, "code": record.get("code"),
        "emailSent": bool(body.send_email), "sentAt": _now(), "round": cand.get("stageId"),
    }
    cand = {**cand, "aiInterview": info}
    _put(db, user, "candidate", candidate_id, cand)
    db.commit()
    return info


@router.get("/candidates/{candidate_id}/ai-interview")
def ai_interview_status(candidate_id: str, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    cand = _need(db, user, "candidate", candidate_id).data
    info = cand.get("aiInterview")
    if not info:
        return {"exists": False}
    from app.models.report import Report
    from app.models.session import InterviewSession

    email = str(cand.get("email") or "").strip().lower()
    person = db.query(User).filter(func.lower(User.email) == email).first() if email else None
    session = None
    if person is not None:
        session = (
            db.query(InterviewSession)
            .filter(InterviewSession.interview_id == UUID(info["interviewId"]), InterviewSession.candidate_id == person.id)
            .order_by(InterviewSession.started_at.desc().nullslast())
            .first()
        )
    state, score, report_url = "invited", None, None
    if session is not None:
        state = "in_progress" if session.status not in ("completed", "terminated") else session.status
        report = db.query(Report).filter(Report.session_id == session.id).first()
        if report is not None and report.overall_score is not None:
            score = round(float(report.overall_score))
        report_url = f"/dashboard/candidates/{session.id}"
    return {"exists": True, **info, "state": state, "score": score,
            "session_id": str(session.id) if session else None, "report_url": report_url}
