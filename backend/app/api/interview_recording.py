"""
v107: FULL INTERVIEW VIDEO RECORDING + HR LIVE CONTROLS
=======================================================

Candidate browser (InterviewSession.jsx -> features/recording):
  * records the SAME camera stream that AI monitoring / Live Guard use
    (+ the microphone when "recording_audio" is ON) with MediaRecorder
  * uploads one chunk every 10 s:  POST /hiring/sessions/{id}/recording/chunk
  * at the end:                    POST /hiring/sessions/{id}/recording/finish
  * every few seconds asks:        GET  /hiring/sessions/{id}/control
    -> pauses / resumes the recorder, or ends the interview, when HR says so

Interviewer (Live monitoring page / candidate report):
  * POST /hiring/sessions/{id}/control   {"action": "pause"|"resume"|"end"}
  * GET  /hiring/sessions/{id}/recordings  -> parts, status, missing chunks,
                                              timeline, play URL
  * GET  /hiring/recordings/{rec_id}/video?token=...  -> the WebM video
    (the token is short-lived, so a plain <video src> can play it)

A recording that stopped getting chunks without "finish" (browser closed,
network lost) is shown as "interrupted" - never as complete.
"""

from __future__ import annotations

import os
from datetime import datetime, timedelta, timezone
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, StreamingResponse
from jose import JWTError, jwt
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app import features
from app.api.auth.auth import ALGORITHM, SECRET_KEY, get_current_user
from app.database import get_db
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.interview_recording import InterviewRecording
from app.models.session import InterviewSession
from app.models.session_review import SessionReview
from app.models.user import User
from app.services import recording_storage

router = APIRouter(prefix="/hiring", tags=["Interview recording"])

MAX_CHUNK_BYTES = int(os.getenv("RECORDING_MAX_CHUNK_BYTES", str(12 * 1024 * 1024)))
MAX_CHUNKS = int(os.getenv("RECORDING_MAX_CHUNKS", "1200"))  # 1200 x 10 s = 3 h 20 min
CHUNK_SECONDS = 10
STALE_AFTER = timedelta(seconds=int(os.getenv("RECORDING_STALE_SECONDS", "90")))
PLAY_TOKEN_MINUTES = 120
RECRUITER_ROLES = {"interviewer", "admin"}


# ---------------------------------------------------------------- helpers

def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _session(db: Session, session_id: UUID) -> InterviewSession:
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if session is None:
        raise HTTPException(status_code=404, detail="Interview session not found")
    return session


def _is_owner_recruiter(db: Session, user: User, session: InterviewSession) -> bool:
    if user.role not in RECRUITER_ROLES:
        return False
    if user.role == "admin":
        return True
    interview = db.query(Interview).filter(Interview.id == session.interview_id).first()
    return interview is not None and interview.created_by == user.id


def _candidate_session(db: Session, user: User, session_id: UUID) -> InterviewSession:
    session = _session(db, session_id)
    if user.role != "candidate" or session.candidate_id != user.id:
        raise HTTPException(status_code=403, detail="You can only access your own interview")
    return session


def _recruiter_session(db: Session, user: User, session_id: UUID) -> InterviewSession:
    session = _session(db, session_id)
    if not _is_owner_recruiter(db, user, session):
        raise HTTPException(status_code=403, detail="You do not own this interview")
    return session


def _configuration(db: Session, session: InterviewSession):
    return (
        db.query(InterviewConfiguration)
        .filter(InterviewConfiguration.interview_id == session.interview_id)
        .first()
    )


def _review(db: Session, session_id) -> SessionReview:
    review = db.query(SessionReview).filter(SessionReview.session_id == session_id).first()
    if review is None:
        review = SessionReview(session_id=session_id, decision="pending")
        db.add(review)
        db.flush()
    return review


def _control(review: SessionReview | None) -> dict:
    data = dict((review.hr_control or {}) if review is not None else {})
    data.setdefault("recording_paused", False)
    data.setdefault("timeline", [])
    return data


def _coding_open(db, session: InterviewSession) -> bool:
    """v116: the AI questions are done (status 'completed') but the coding
    round of the SAME interview still runs or is pending."""
    if db is None or session.status != "completed":
        return False
    try:
        from app.coding.api import _round, settings_for

        row = _round(db, session.id)
        if row is not None:
            return row.finished_at is None
        return bool(settings_for(db, session.interview_id).get("enabled"))
    except Exception:
        return False


def _ended(session: InterviewSession, db=None) -> bool:
    """Finished for good. 'completed' with an open coding round is NOT ended:
    camera, recording and HR controls keep working during the coding round."""
    if session.status == "terminated":
        return True
    return session.status == "completed" and not _coding_open(db, session)


def _ended_by_interviewer(db, session: InterviewSession) -> bool:
    if session.status != "terminated":
        return False
    review = db.query(SessionReview).filter(SessionReview.session_id == session.id).first()
    return bool(review and review.termination_reason == "ended_by_interviewer")


def shown_status(rec: InterviewRecording, session: InterviewSession | None = None) -> str:
    """Status for people: 'interrupted' when chunks stopped without finish."""
    if rec.status in {"complete", "incomplete"}:
        return rec.status
    last = _aware(rec.updated_at) or _aware(rec.started_at)
    stale = last is not None and _now() - last > STALE_AFTER
    if stale or (session is not None and _ended(session) and last and _now() - last > timedelta(seconds=30)):
        return "interrupted"
    return rec.status


def missing_chunks(rec: InterviewRecording) -> list[int]:
    got = set(int(s) for s in (rec.chunks or []))
    if not got and rec.last_seq is None:
        return []
    top = rec.last_seq if rec.last_seq is not None else max(got)
    return [s for s in range(0, top + 1) if s not in got][:200]


def play_token(rec_id) -> str:
    return jwt.encode(
        {"rec": str(rec_id), "use": "recording", "exp": _now() + timedelta(minutes=PLAY_TOKEN_MINUTES)},
        SECRET_KEY,
        algorithm=ALGORITHM,
    )


def _check_play_token(token: str, rec_id) -> None:
    try:
        data = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        raise HTTPException(status_code=401, detail="The video link expired - reload the report")
    if data.get("use") != "recording" or data.get("rec") != str(rec_id):
        raise HTTPException(status_code=401, detail="Wrong video link")


def describe(rec: InterviewRecording, session: InterviewSession | None = None) -> dict:
    chunks = sorted(set(int(s) for s in (rec.chunks or [])))
    return {
        "id": str(rec.id),
        "segment": rec.segment,
        "status": shown_status(rec, session),
        "audio": bool(rec.audio),
        "storage": rec.storage,
        "chunks": len(chunks),
        "missing_chunks": missing_chunks(rec),
        "approx_seconds": len(chunks) * CHUNK_SECONDS,
        "bytes": int(rec.bytes or 0),
        "started_at": _aware(rec.started_at).isoformat() if rec.started_at else None,
        "finished_at": _aware(rec.finished_at).isoformat() if rec.finished_at else None,
        "timeline": list(rec.timeline or []),
        "mime": rec.mime,
    }


def summary_for_report(db: Session, session: InterviewSession, configuration=None) -> dict:
    """v108: what the reports (dashboard + PDF) say about the video."""
    policy = features.monitoring_policy(configuration if configuration is not None else _configuration(db, session))
    recs = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session.id)
        .order_by(InterviewRecording.started_at.asc())
        .all()
    )
    parts = [describe(r, session) for r in recs]
    if not parts:
        review = db.query(SessionReview).filter(SessionReview.session_id == session.id).first()
        why = (
            "Video recording was switched off for this interview."
            if not policy.get("recording")
            else _why_no_video(_control(review))
        )
        return {"enabled": bool(policy.get("recording")), "parts": [], "status": "none", "why": why}
    seconds = sum(p["approx_seconds"] for p in parts)
    statuses = {p["status"] for p in parts}
    status_ = (
        "complete" if statuses == {"complete"}
        else "interrupted" if "interrupted" in statuses
        else "incomplete" if "incomplete" in statuses
        else "recording"
    )
    return {
        "enabled": bool(policy.get("recording")),
        "parts": parts,
        "status": status_,
        "seconds": seconds,
        "audio": any(p["audio"] for p in parts),
        "missing": sum(len(p["missing_chunks"]) for p in parts),
        "mb": round(sum(p["bytes"] for p in parts) / 1024 / 1024, 1),
    }


# ---------------------------------------------------- candidate: upload

@router.post("/sessions/{session_id}/recording/chunk")
async def upload_chunk(
    session_id: UUID,
    request: Request,
    segment: str = Query(..., min_length=4, max_length=40, pattern=r"^[A-Za-z0-9_-]+$"),
    seq: int = Query(..., ge=0, le=100000),
    audio: bool = Query(True),
    mime: str = Query("video/webm", max_length=80),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    session = _candidate_session(db, current_user, session_id)
    policy = features.monitoring_policy(_configuration(db, session))
    if not policy.get("recording"):
        return {"enabled": False, "reason": "recording is switched off for this interview"}
    if seq >= MAX_CHUNKS:
        return {"enabled": True, "stored": False, "reason": "recording length limit reached"}

    data = await request.body()
    if not data:
        raise HTTPException(status_code=422, detail="Empty chunk")
    if len(data) > MAX_CHUNK_BYTES:
        raise HTTPException(status_code=413, detail="Chunk too large")

    rec = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session.id, InterviewRecording.segment == segment)
        .first()
    )
    storage = recording_storage.get_storage()
    if rec is None:
        rec = InterviewRecording(
            session_id=session.id,
            segment=segment,
            status="recording",
            storage=storage.name,
            mime=(mime or "video/webm").split(";")[0][:80] or "video/webm",
            audio=bool(audio and policy.get("recording_audio")),
            chunks=[],
            bytes=0,
            timeline=[{"action": "started", "at": _now().isoformat()}],
        )
        db.add(rec)
        db.flush()
    elif rec.status in {"complete", "incomplete"}:
        # a late chunk after finish: keep it, recompute below
        pass

    if seq == 0:
        where = getattr(storage, "root", None) or f"Supabase bucket {getattr(storage, 'bucket', '')}"
        print(f"RECORDING started: session {session.id} part {segment} -> {storage.name} ({where})")
    try:
        storage.put(recording_storage.chunk_path(session.id, segment, seq), data)
    except Exception as exc:  # storage down: the browser keeps it and retries
        db.rollback()
        raise HTTPException(status_code=503, detail=f"Video storage is not reachable ({type(exc).__name__})")

    chunks = set(int(s) for s in (rec.chunks or []))
    is_new = seq not in chunks
    chunks.add(seq)
    rec.chunks = sorted(chunks)
    if is_new:
        rec.bytes = int(rec.bytes or 0) + len(data)
    if rec.status in {"complete", "incomplete"}:
        rec.status = "complete" if not missing_chunks(rec) else "incomplete"
    elif rec.status != "paused":
        rec.status = "recording"
    rec.updated_at = _now()
    db.commit()

    control = _control(db.query(SessionReview).filter(SessionReview.session_id == session.id).first())
    return {
        "enabled": True,
        "stored": True,
        "seq": seq,
        "recording_paused": bool(control["recording_paused"]),
        "ended": _ended(session, db),
        "ended_by_interviewer": _ended_by_interviewer(db, session),
    }


class FinishRequest(BaseModel):
    segment: str = Field(..., min_length=4, max_length=40, pattern=r"^[A-Za-z0-9_-]+$")
    last_seq: int | None = Field(None, ge=-1, le=100000)
    reason: str | None = Field(None, max_length=80)


@router.post("/sessions/{session_id}/recording/finish")
def finish_recording(
    session_id: UUID,
    body: FinishRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    session = _candidate_session(db, current_user, session_id)
    rec = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session.id, InterviewRecording.segment == body.segment)
        .first()
    )
    if rec is None:
        return {"finished": False, "reason": "no chunks were uploaded"}
    if body.last_seq is not None and body.last_seq >= 0:
        rec.last_seq = body.last_seq
    missing = missing_chunks(rec)
    rec.status = "complete" if not missing else "incomplete"
    rec.finished_at = _now()
    rec.timeline = list(rec.timeline or []) + [
        {"action": "finished", "at": _now().isoformat(), "detail": body.reason or ""}
    ]
    db.commit()
    # v118: full answers from the video (background, after the interview)
    if rec.audio:
        try:
            from app.services import full_transcript

            full_transcript.schedule(session.id)
        except Exception as exc:  # never break the finish call
            print(f"[full-transcript] not started: {exc}")
    return {"finished": True, "status": rec.status, "missing_chunks": missing}


@router.get("/sessions/{session_id}/full-transcript")
def get_full_transcript(
    session_id: UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """v118: what the candidate said in full (from the interview video)."""
    from app.services import full_transcript

    session = _recruiter_session(db, current_user, session_id)
    return {"full_transcript": full_transcript.summary(db, session.id)}


@router.post("/sessions/{session_id}/full-transcript")
def make_full_transcript(
    session_id: UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """v118: (re)build the full answers from the interview video (takes a minute or two)."""
    from app.services import full_transcript

    session = _recruiter_session(db, current_user, session_id)
    started = full_transcript.schedule(session.id)
    return {"started": started, "full_transcript": full_transcript.summary(db, session.id)}


class RecordingMark(BaseModel):
    segment: str = Field(..., min_length=4, max_length=40, pattern=r"^[A-Za-z0-9_-]+$")
    action: Literal["paused", "resumed", "camera_lost", "camera_back"]


@router.post("/sessions/{session_id}/recording/mark")
def mark_recording(
    session_id: UUID,
    body: RecordingMark,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """The browser confirms that it really paused / resumed (timeline)."""
    session = _candidate_session(db, current_user, session_id)
    rec = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session.id, InterviewRecording.segment == body.segment)
        .first()
    )
    if rec is None:
        return {"ok": False}
    rec.timeline = (list(rec.timeline or []) + [{"action": body.action, "at": _now().isoformat()}])[-300:]
    if body.action == "paused" and rec.status == "recording":
        rec.status = "paused"
    elif body.action == "resumed" and rec.status == "paused":
        rec.status = "recording"
    rec.updated_at = _now()
    db.commit()
    return {"ok": True}


class RecorderStatus(BaseModel):
    state: Literal["ready", "started", "failed", "unsupported", "upload_failed", "stopped"]
    detail: str | None = Field(None, max_length=200)


@router.post("/sessions/{session_id}/recording/status")
def recorder_status(
    session_id: UUID,
    body: RecorderStatus,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """v108: the candidate's browser says what its recorder is doing, so the
    report can explain a missing video (permission refused, no MediaRecorder,
    upload errors...)."""
    session = _candidate_session(db, current_user, session_id)
    review = _review(db, session.id)
    control = _control(review)
    log = list(control.get("recorder_log") or [])
    entry = {"state": body.state, "detail": (body.detail or "")[:200], "at": _now().isoformat()}
    if not log or (log[-1].get("state"), log[-1].get("detail")) != (entry["state"], entry["detail"]):
        log.append(entry)
    control["recorder"] = entry
    control["recorder_log"] = log[-30:]
    review.hr_control = control
    db.commit()
    if body.state in {"failed", "unsupported", "upload_failed"}:
        print(f"RECORDING problem: session {session.id}: {body.state} - {entry['detail']}")
    return {"ok": True}


def _why_no_video(control: dict) -> str:
    rec = control.get("recorder") or {}
    state, detail = rec.get("state"), rec.get("detail") or ""
    if not rec:
        return ("The candidate's interview page never started the recorder: this interview ran on an older "
                "frontend (before the recording update - replace the frontend src folder), or the candidate "
                "left before the interview started.")
    if state == "unsupported":
        return f"The candidate's browser cannot record video ({detail or 'no MediaRecorder'}). Use desktop Chrome or Edge."
    if state == "failed":
        return f"The recording could not start in the candidate's browser: {detail or 'unknown error'}."
    if state == "upload_failed":
        return f"The recorder ran, but the video could not be uploaded to the server: {detail or 'network error'}."
    if state in {"ready", "started"}:
        return ("The recorder started in the candidate's browser, but no 10-second part reached the server "
                "(the interview ended within 10 s, or the network blocked the upload).")
    return f"No video reached the server (last recorder state: {state} {detail})."


# ------------------------------------------- both sides: control state

@router.get("/sessions/{session_id}/control")
def get_control(
    session_id: UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    session = _session(db, session_id)
    is_candidate = current_user.role == "candidate" and session.candidate_id == current_user.id
    if not is_candidate and not _is_owner_recruiter(db, current_user, session):
        raise HTTPException(status_code=403, detail="Not your interview")

    policy = features.monitoring_policy(_configuration(db, session))
    review = db.query(SessionReview).filter(SessionReview.session_id == session.id).first()
    control = _control(review)
    result = {
        "status": session.status,
        "ended": _ended(session, db),
        # v116: only THIS shows "The interviewer has ended this interview"
        "ended_by_interviewer": _ended_by_interviewer(db, session),
        "coding_round": _coding_open(db, session),
        "recording_enabled": bool(policy.get("recording")),
        "recording_audio": bool(policy.get("recording_audio")),
        "recording_paused": bool(control["recording_paused"]) and bool(policy.get("hr_pause")),
        "hr_pause_allowed": bool(policy.get("hr_pause")),
        "ai_monitoring": bool(policy.get("enabled")),
        "live_guard": bool(policy.get("hand")),
        "screen_check": bool(policy.get("screen")),
    }
    if not is_candidate:
        recs = (
            db.query(InterviewRecording)
            .filter(InterviewRecording.session_id == session.id)
            .order_by(InterviewRecording.started_at.asc())
            .all()
        )
        latest = recs[-1] if recs else None
        result["timeline"] = control["timeline"][-50:]
        result["recorder"] = control.get("recorder")
        result["recording"] = describe(latest, session) if latest else None
        result["started_at"] = (
            _aware(getattr(session, "started_at", None)).isoformat()
            if getattr(session, "started_at", None)
            else None
        )
    return result


class ControlRequest(BaseModel):
    action: Literal["pause", "resume", "end"]


@router.post("/sessions/{session_id}/control")
def set_control(
    session_id: UUID,
    body: ControlRequest,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    session = _recruiter_session(db, current_user, session_id)
    if _ended(session, db):
        raise HTTPException(status_code=409, detail="This interview has already ended")

    policy = features.monitoring_policy(_configuration(db, session))
    review = _review(db, session.id)
    control = _control(review)
    who = (getattr(current_user, "email", None) or "interviewer")[:80]
    now = _now().isoformat()

    if body.action in {"pause", "resume"}:
        if not policy.get("hr_pause"):
            raise HTTPException(status_code=409, detail="HR pause / resume is switched off for this interview")
        if not policy.get("recording"):
            raise HTTPException(status_code=409, detail="Recording is switched off for this interview")
        control["recording_paused"] = body.action == "pause"
    control["timeline"] = (list(control["timeline"]) + [{"action": body.action, "at": now, "by": who}])[-200:]
    review.hr_control = control

    if body.action == "end":
        session.status = "terminated"
        session.ended_at = _now()
        review.termination_reason = "ended_by_interviewer"
    db.commit()

    if body.action == "end":
        try:
            from app.api.hiring import notify_interviewer_task

            background_tasks.add_task(notify_interviewer_task, session.id)
        except Exception:
            pass

    return {
        "ok": True,
        "action": body.action,
        "recording_paused": bool(control["recording_paused"]),
        "ended": body.action == "end",
    }


# ------------------------------------------------ interviewer: playback

@router.get("/sessions/{session_id}/recordings")
def list_recordings(
    session_id: UUID,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    session = _recruiter_session(db, current_user, session_id)
    recs = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session.id)
        .order_by(InterviewRecording.started_at.asc())
        .all()
    )
    review = db.query(SessionReview).filter(SessionReview.session_id == session.id).first()
    policy = features.monitoring_policy(_configuration(db, session))
    items = []
    for rec in recs:
        item = describe(rec, session)
        item["play_url"] = f"/hiring/recordings/{rec.id}/video?token={play_token(rec.id)}"
        items.append(item)
    control = _control(review)
    from app.services.recording_export import ffmpeg_path

    for item in items:
        item["download_url"] = f"/hiring/sessions/{session.id}/recordings/{item['id']}/download"
    return {
        "recording_enabled": bool(policy.get("recording")),
        "mp4_available": bool(ffmpeg_path()),
        "recordings": items,
        "hr_timeline": control["timeline"],
        "why_no_video": None if items or not policy.get("recording") else _why_no_video(control),
        "recorder": control.get("recorder"),
    }


@router.get("/sessions/{session_id}/recordings/{rec_id}/download")
def download_recording(
    session_id: UUID,
    rec_id: UUID,
    background_tasks: BackgroundTasks,
    format: Literal["mp4", "webm"] = Query("mp4"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """v109: download ONE part as a file - same login as the PDF report.
    MP4 when ffmpeg is available (opens everywhere), else WebM."""
    import re
    import shutil as _shutil

    from app.services import recording_export

    session = _recruiter_session(db, current_user, session_id)
    rec = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.id == rec_id, InterviewRecording.session_id == session.id)
        .first()
    )
    if rec is None or not rec.chunks:
        raise HTTPException(status_code=404, detail="Recording not found")

    storage = recording_storage.get_storage()
    try:
        path, media_type, ext = recording_export.export(storage, rec, want=format)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"The video could not be prepared ({type(exc).__name__})")
    folder = os.path.dirname(path)
    if os.path.getsize(path) == 0:
        _shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(status_code=404, detail="The video parts are missing from the storage")

    candidate = db.query(User).filter(User.id == session.candidate_id).first()
    name = re.sub(r"[^A-Za-z0-9_-]+", "_", (getattr(candidate, "name", "") or "candidate")).strip("_") or "candidate"
    parts = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session.id)
        .order_by(InterviewRecording.started_at.asc())
        .all()
    )
    index = next((i for i, r in enumerate(parts) if r.id == rec.id), 0) + 1
    suffix = f"_part{index}" if len(parts) > 1 else ""
    background_tasks.add_task(_shutil.rmtree, folder, True)
    return FileResponse(
        path,
        media_type=media_type,
        filename=f"interview_video_{name}{suffix}.{ext}",
        background=background_tasks,
    )


@router.get("/recordings/{rec_id}/video")
def play_recording(
    rec_id: UUID,
    token: str = Query(..., min_length=10),
    download: bool = Query(False),
    db: Session = Depends(get_db),
):
    _check_play_token(token, rec_id)
    rec = db.query(InterviewRecording).filter(InterviewRecording.id == rec_id).first()
    if rec is None or not rec.chunks:
        raise HTTPException(status_code=404, detail="Recording not found")
    storage = recording_storage.get_storage()
    return StreamingResponse(
        recording_storage.stream_chunks(storage, rec.session_id, rec.segment, rec.chunks),
        media_type=rec.mime or "video/webm",
        headers={
            "Cache-Control": "private, max-age=600",
            "Content-Disposition": (
                f'{"attachment" if download else "inline"}; '
                f'filename="interview-video-{str(rec.session_id)[:8]}-{rec.segment}.webm"'
            ),
        },
    )
