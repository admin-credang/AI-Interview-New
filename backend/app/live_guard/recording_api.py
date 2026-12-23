"""
v110: LIVE GUARD - full interview video recording + AI screen check.

The same features the AI interview has, for live interviews on Google Meet /
Zoom / Teams watched by the Live Guard tool (public/live-guard/app.html):

  POST /live-guard/recordings                    start a recording -> {id}
  POST /live-guard/recordings/{id}/chunk?seq=N   one 10-second WebM part
  POST /live-guard/recordings/{id}/mark          paused / resumed (timeline)
  POST /live-guard/recordings/{id}/finish        complete / incomplete
  GET  /live-guard/recordings                    the interviewer's videos
  GET  /live-guard/recordings/{id}               one video (status, parts)
  GET  /live-guard/recordings/{id}/download      ONE file (MP4 or WebM)

  POST /live-guard/screen-check                  AI looks at the candidate's
                                                 shared screen (ChatGPT, ...)

Only the interviewer who recorded a video (or an admin) can see it.
Storage, MP4 export and the AI screen check are the SAME code the AI
interview uses (recording_storage, recording_export, screen_check).
"""

from __future__ import annotations

import os
import re
from datetime import datetime, timezone
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.api.interview_recording import CHUNK_SECONDS, MAX_CHUNK_BYTES, MAX_CHUNKS, missing_chunks, shown_status
from app.database import get_db
from app.models.user import User
from app.services import recording_storage

from . import team
from .models import LiveGuardInterview, LiveGuardRecording

HIRING_ROLES = {"interviewer", "admin"}

router = APIRouter(prefix="/live-guard", tags=["Live Interview Guard - recording"])


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value):
    if value is None:
        return None
    return (value if value.tzinfo else value.replace(tzinfo=timezone.utc)).isoformat()


def _hiring_user(current_user: User = Depends(get_current_user)) -> User:
    if current_user.role not in HIRING_ROLES:
        raise HTTPException(status_code=403, detail="Only interviewers and admins can use Live Interview Guard.")
    return current_user


def _tables():
    from .api import ensure_tables

    ensure_tables()


def _own(db: Session, rec_id: UUID, user: User) -> LiveGuardRecording:
    rec = db.query(LiveGuardRecording).filter(LiveGuardRecording.id == rec_id).first()
    if rec is None or (user.role != "admin" and rec.created_by != user.id and not (rec.interview_id and team.can_open(db, rec.interview_id, user))):
        raise HTTPException(status_code=404, detail="Recording not found.")
    return rec


def describe(rec: LiveGuardRecording) -> dict:
    chunks = sorted(set(int(s) for s in (rec.chunks or [])))
    return {
        "id": str(rec.id),
        "interview_id": str(rec.interview_id) if rec.interview_id else None,
        "candidate": rec.candidate_name or "",
        "status": shown_status(rec),
        "audio": bool(rec.audio),
        "storage": rec.storage,
        "chunks": len(chunks),
        "missing_chunks": missing_chunks(rec),
        "approx_seconds": len(chunks) * CHUNK_SECONDS,
        "bytes": int(rec.bytes or 0),
        "mime": rec.mime,
        "started_at": _iso(rec.started_at),
        "finished_at": _iso(rec.finished_at),
        "timeline": list(rec.timeline or []),
        "download_url": f"/live-guard/recordings/{rec.id}/download",
    }


# ------------------------------------------------------------- record

class StartRequest(BaseModel):
    candidate: str | None = Field(None, max_length=200)
    interview_id: UUID | None = None
    audio: bool = True
    mime: str = Field("video/webm", max_length=80)


@router.post("/recordings")
def start_recording(body: StartRequest, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    _tables()
    interview_id = None
    if body.interview_id:
        row = db.query(LiveGuardInterview).filter(LiveGuardInterview.id == body.interview_id).first()
        if row is not None and (user.role == "admin" or row.created_by == user.id or team.can_open(db, row.id, user)):
            interview_id = row.id
    storage = recording_storage.get_storage()
    rec = LiveGuardRecording(
        created_by=user.id,
        interview_id=interview_id,
        candidate_name=(body.candidate or "").strip()[:200] or None,
        segment="lg",
        status="recording",
        storage=storage.name,
        mime=(body.mime or "video/webm").split(";")[0][:80] or "video/webm",
        audio=bool(body.audio),
        chunks=[],
        bytes=0,
        timeline=[{"action": "started", "at": _now().isoformat()}],
    )
    db.add(rec)
    db.commit()
    where = getattr(storage, "root", None) or f"Supabase bucket {getattr(storage, 'bucket', '')}"
    print(f"LIVE GUARD RECORDING started: {rec.id} ({rec.candidate_name or 'candidate'}) -> {storage.name} ({where})")
    return describe(rec)


@router.post("/recordings/{rec_id}/chunk")
async def upload_chunk(
    rec_id: UUID,
    request: Request,
    seq: int = Query(..., ge=0, le=100000),
    db: Session = Depends(get_db),
    user: User = Depends(_hiring_user),
):
    _tables()
    rec = _own(db, rec_id, user)
    if seq >= MAX_CHUNKS:
        return {"stored": False, "reason": "recording length limit reached"}
    data = await request.body()
    if not data:
        raise HTTPException(status_code=422, detail="Empty chunk")
    if len(data) > MAX_CHUNK_BYTES:
        raise HTTPException(status_code=413, detail="Chunk too large")
    storage = recording_storage.get_storage()
    try:
        storage.put(recording_storage.chunk_path(rec.session_id, rec.segment, seq), data)
    except Exception as exc:
        db.rollback()
        raise HTTPException(status_code=503, detail=f"Video storage is not reachable ({type(exc).__name__})")
    chunks = set(int(s) for s in (rec.chunks or []))
    if seq not in chunks:
        rec.bytes = int(rec.bytes or 0) + len(data)
    chunks.add(seq)
    rec.chunks = sorted(chunks)
    if rec.status in {"complete", "incomplete"}:
        rec.status = "complete" if not missing_chunks(rec) else "incomplete"
    elif rec.status != "paused":
        rec.status = "recording"
    rec.updated_at = _now()
    db.commit()
    return {"stored": True, "seq": seq}


class MarkRequest(BaseModel):
    action: Literal["paused", "resumed"]


@router.post("/recordings/{rec_id}/mark")
def mark(rec_id: UUID, body: MarkRequest, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    _tables()
    rec = _own(db, rec_id, user)
    rec.timeline = (list(rec.timeline or []) + [{"action": body.action, "at": _now().isoformat(), "by": user.email}])[-300:]
    rec.status = "paused" if body.action == "paused" else "recording"
    rec.updated_at = _now()
    db.commit()
    return {"ok": True, "status": rec.status}


class FinishRequest(BaseModel):
    last_seq: int | None = Field(None, ge=-1, le=100000)


@router.post("/recordings/{rec_id}/finish")
def finish(rec_id: UUID, body: FinishRequest, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    _tables()
    rec = _own(db, rec_id, user)
    if body.last_seq is not None and body.last_seq >= 0:
        rec.last_seq = body.last_seq
    missing = missing_chunks(rec)
    rec.status = "complete" if not missing else "incomplete"
    rec.finished_at = _now()
    rec.timeline = list(rec.timeline or []) + [{"action": "finished", "at": _now().isoformat()}]
    db.commit()
    return describe(rec)


# ------------------------------------------------------------- watch / download

@router.get("/recordings")
def list_recordings(
    interview_id: UUID | None = Query(None),
    db: Session = Depends(get_db),
    user: User = Depends(_hiring_user),
):
    _tables()
    q = db.query(LiveGuardRecording)
    if user.role != "admin":
        q = q.filter(LiveGuardRecording.created_by == user.id)
    if interview_id:
        q = q.filter(LiveGuardRecording.interview_id == interview_id)
    rows = q.order_by(LiveGuardRecording.started_at.desc()).limit(50).all()
    from app.services.recording_export import ffmpeg_path

    return {"recordings": [describe(r) for r in rows], "mp4_available": bool(ffmpeg_path())}


@router.get("/recordings/{rec_id}")
def get_recording(rec_id: UUID, db: Session = Depends(get_db), user: User = Depends(_hiring_user)):
    _tables()
    from app.services.recording_export import ffmpeg_path

    return {**describe(_own(db, rec_id, user)), "mp4_available": bool(ffmpeg_path())}


@router.get("/recordings/{rec_id}/download")
def download(
    rec_id: UUID,
    background_tasks: BackgroundTasks,
    format: Literal["mp4", "webm"] = Query("mp4"),
    db: Session = Depends(get_db),
    user: User = Depends(_hiring_user),
):
    import shutil

    from app.services import recording_export

    _tables()
    rec = _own(db, rec_id, user)
    if not rec.chunks:
        raise HTTPException(status_code=404, detail="No video part reached the server for this recording.")
    try:
        path, media_type, ext = recording_export.export(recording_storage.get_storage(), rec, want=format)
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"The video could not be prepared ({type(exc).__name__})")
    folder = os.path.dirname(path)
    if os.path.getsize(path) == 0:
        shutil.rmtree(folder, ignore_errors=True)
        raise HTTPException(status_code=404, detail="The video parts are missing from the storage")
    name = re.sub(r"[^A-Za-z0-9_-]+", "_", rec.candidate_name or "candidate").strip("_") or "candidate"
    background_tasks.add_task(shutil.rmtree, folder, True)
    return FileResponse(path, media_type=media_type, filename=f"live_interview_video_{name}.{ext}",
                        background=background_tasks)


# ------------------------------------------------------------- speech to text (v111)

LG_STT_BUDGET_S = float(os.getenv("LIVE_GUARD_STT_BUDGET_SECONDS", "8"))


@router.post("/transcribe")
async def live_transcribe(
    request: Request,
    who: Literal["interviewer", "candidate"] = Query("candidate"),
    lang: Literal["en", "mix"] = Query("en"),
    user: User = Depends(_hiring_user),
):
    """v111: one spoken piece (WAV, max ~15 s) from the Live Guard tool ->
    text, with the SAME server speech-to-text as the AI interview (much more
    accurate than the small Whisper model in the browser and than Chrome's
    own engine). The tool falls back to its in-browser Whisper when this
    returns no text."""
    from app.services.transcription_service import transcribe_answer_audio

    data = await request.body()
    if len(data) > 8 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Audio piece too large")
    from app.services.transcription_service import STT_LANGUAGE

    # v121: "mix" = Tamil + English interview. English-only STT turned Tamil
    # questions into a different English sentence ("it's important to handle
    # JSON and CSV ..."). Now the language is detected and Tamil is written in
    # Tanglish (English letters), so the report shows what was really said.
    token = STT_LANGUAGE.set(None if lang == "mix" else "en")
    try:
        text = transcribe_answer_audio(
            data, "audio/wav", "piece.wav", request_id=f"lg-{who}", question=None, budget_s=LG_STT_BUDGET_S,
        )
    except Exception as exc:  # no OpenAI / network: the browser uses its own Whisper
        return {"text": "", "fallback": True, "reason": type(exc).__name__}
    finally:
        STT_LANGUAGE.reset(token)
    original = None
    if text and lang == "mix" and has_indic(text):
        original = text
        text = to_tanglish(text) or text
    out = {"text": text or "", "fallback": not bool(text)}
    if original:
        out["original"] = original
    return out


_INDIC = re.compile(r"[\u0900-\u0DFF]")  # Devanagari ... Sinhala (Tamil = U+0B80-0BFF)
TANGLISH_MODEL = os.getenv("LIVE_GUARD_TANGLISH_MODEL", "gpt-4o-mini")


def has_indic(text: str) -> bool:
    return bool(_INDIC.search(text or ""))


def to_tanglish(text: str) -> str:
    """Tamil script -> Tanglish (Tamil words in English letters, English words
    unchanged). Returns "" when the AI is not available."""
    try:
        from app.services.evaluation_service import client

        response = client.chat.completions.create(
            model=TANGLISH_MODEL,
            temperature=0,
            max_tokens=600,
            timeout=6,
            messages=[
                {"role": "system", "content": (
                    "You transliterate interview speech. Write the Tamil words in English letters the way Tamil people "
                    "chat (Tanglish), e.g. 'Python-la list na enna?'. Keep English and technical words in English. "
                    "Do NOT translate, do NOT answer, do NOT add or remove words. Return only the text."
                )},
                {"role": "user", "content": text[:2000]},
            ],
        )
        out = (response.choices[0].message.content or "").strip()
        return "" if has_indic(out) and len(out) > 0 and _INDIC.sub("", out).strip() == "" else out
    except Exception:  # noqa: BLE001
        return ""


# ------------------------------------------------------------- AI screen check

class ScreenCheckRequest(BaseModel):
    image: str = Field(..., min_length=100, max_length=900_000)


@router.post("/screen-check")
def live_screen_check(body: ScreenCheckRequest, user: User = Depends(_hiring_user)):
    """The interviewer's tool sends the candidate's shared screen (cut out of
    the meeting picture). Same AI check as the AI interview. The verdict goes
    back to the INTERVIEWER's tool (the candidate never sees it)."""
    from app.services import screen_check

    if not body.image.startswith("data:image/"):
        raise HTTPException(status_code=422, detail="Image expected")
    if not screen_check.enabled():
        return {"enabled": False, "reason": "OPENAI_API_KEY is not set on the server"}
    allowed, why = screen_check.allow(f"lg:{user.id}")
    if not allowed:
        return {"enabled": True, "checked": False, "reason": why}
    try:
        result = screen_check.analyze(body.image)
    except Exception as exc:
        return {"enabled": True, "checked": False, "reason": f"check failed: {type(exc).__name__}"}
    return {"enabled": True, "checked": True, **result, "label": screen_check.label(result)}
