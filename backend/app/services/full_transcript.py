"""
v118: FULL ANSWERS from the interview video.

During the interview each answer is cut when the candidate pauses (smart pause)
and the fast speech-to-text has only ~3 s, so the saved answer can be a short
piece ("Then of these steps."). The interview VIDEO has everything the candidate
said. After the interview this module:

  1. takes the audio of every recorded part (ffmpeg, mono 16 kHz MP3,
     10-minute pieces so each piece stays far below OpenAI's 25 MB limit)
  2. transcribes it with timestamps (OpenAI whisper-1, verbose_json) - no time limit
  3. turns the video time into clock time (pauses of the recording counted)
  4. puts every piece of speech under the question it belongs to:
     from shortly after the previous answer was submitted until shortly after
     this answer was submitted (speech right after a submit still belongs to
     the answer that was cut)

Stored in the table session_transcripts; shown in the dashboard and the PDF.
The text can also contain the AI interviewer's voice when the speakers were
loud - the report says "approximate".
"""

from __future__ import annotations

import glob
import os
import shutil
import subprocess
import tempfile
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from sqlalchemy import JSON, DateTime, ForeignKey, String, Text, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

MODEL = os.getenv("FULL_TRANSCRIPT_MODEL", "whisper-1")
PIECE_S = 600            # 10-minute audio pieces
SPILL_S = 6.0            # speech up to 6 s after a submit still belongs to that answer
MAX_TEXT = 6000          # per question in the report

_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="full-transcript")
_running: set[str] = set()
_lock = threading.Lock()

# tests replace these
session_factory = None
transcribe_piece = None      # callable(path, prompt) -> list[{"start","end","text"}]
make_pieces = None           # callable(storage, rec, folder) -> [audio file paths]
run_inline = False


class SessionTranscript(Base):
    __tablename__ = "session_transcripts"

    session_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True,
    )
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="preparing")  # preparing|ready|failed
    segments: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    by_question: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False,
    )


TABLES = (SessionTranscript.__table__,)


def _aware(value):
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _parse(at):
    try:
        return _aware(datetime.fromisoformat(str(at)))
    except (TypeError, ValueError):
        return None


# =========================================================
# audio
# =========================================================

def _audio_pieces(storage, rec, folder: str) -> list[str]:
    from app.services.recording_export import ffmpeg_path, write_webm

    exe = ffmpeg_path()
    if not exe:
        raise RuntimeError("ffmpeg is not available (pip install imageio-ffmpeg)")
    webm = write_webm(storage, rec.session_id, rec.segment, rec.chunks or [], folder)
    pattern = os.path.join(folder, f"{rec.segment}_%03d.mp3")
    cmd = [exe, "-v", "error", "-y", "-fflags", "+genpts", "-i", webm, "-vn", "-ac", "1", "-ar", "16000",
           "-c:a", "libmp3lame", "-b:a", "32k", "-f", "segment", "-segment_time", str(PIECE_S),
           "-reset_timestamps", "1", pattern]
    subprocess.run(cmd, check=True, timeout=1800, capture_output=True)
    try:
        os.remove(webm)
    except OSError:
        pass
    return sorted(glob.glob(os.path.join(folder, f"{rec.segment}_*.mp3")))


def _openai_piece(path: str, prompt: str) -> list[dict]:
    from openai import OpenAI

    client = OpenAI(api_key=os.getenv("OPENAI_API_KEY"), timeout=300, max_retries=2)
    with open(path, "rb") as audio:
        kwargs = {"model": MODEL, "file": audio, "response_format": "verbose_json",
                  "timestamp_granularities": ["segment"]}
        if prompt:
            kwargs["prompt"] = prompt[:800]
        result = client.audio.transcriptions.create(**kwargs)
    segments = getattr(result, "segments", None) or []
    out = []
    for seg in segments:
        get = seg.get if isinstance(seg, dict) else (lambda k, s=seg: getattr(s, k, None))
        text = " ".join(str(get("text") or "").split())
        if text:
            out.append({"start": float(get("start") or 0), "end": float(get("end") or 0), "text": text})
    if not out and getattr(result, "text", ""):
        out.append({"start": 0.0, "end": 0.0, "text": " ".join(result.text.split())})
    return out


# =========================================================
# video time -> clock time (pauses of the recording counted)
# =========================================================

def _clock(rec, offset_s: float) -> datetime:
    """Clock time of a moment in the video. The video does not run while the
    recording is paused, so every pause moves the clock forward."""
    run_start = _aware(rec.started_at)      # clock time when the current recording run began
    video_before = 0.0                       # video seconds recorded before this run
    paused = False
    for event in rec.timeline or []:
        at = _parse(event.get("at"))
        action = event.get("action")
        if at is None or action not in ("paused", "resumed"):
            continue
        if action == "paused" and not paused:
            run = max(0.0, (at - run_start).total_seconds())
            if video_before + run >= offset_s:
                break
            video_before += run
            paused = True
        elif action == "resumed" and paused:
            run_start = at
            paused = False
    return run_start + timedelta(seconds=max(0.0, offset_s - video_before))


# =========================================================
# speech -> questions
# =========================================================

def _assign(db, session_id, segments: list[dict]) -> dict:
    from app.models.answer import Answer
    from app.models.question import Question

    rows = (
        db.query(Question.id, Question.question_order, Answer.answered_at)
        .join(Answer, Answer.question_id == Question.id)
        .filter(Question.session_id == session_id)
        .order_by(Answer.answered_at)
        .all()
    )
    answers = [(str(qid), _aware(at)) for qid, _order, at in rows if at is not None]
    result: dict[str, list[str]] = {}
    if not answers:
        return {}
    for seg in segments:
        at = _parse(seg.get("at"))
        if at is None:
            continue
        chosen = None
        previous_end = None
        for qid, answered_at in answers:
            window_start = (previous_end + timedelta(seconds=SPILL_S)) if previous_end else None
            window_end = answered_at + timedelta(seconds=SPILL_S)
            if (window_start is None or at > window_start) and at <= window_end:
                chosen = qid
                break
            previous_end = answered_at
        if chosen is None:
            continue  # after the last answer (closing / coding round)
        seg["q"] = chosen
        result.setdefault(chosen, []).append(seg["text"])
    return {qid: " ".join(parts)[:MAX_TEXT] for qid, parts in result.items()}


# =========================================================
# build
# =========================================================

def _question_prompt(db, session_id) -> str:
    from app.models.question import Question

    rows = db.query(Question.question).filter(Question.session_id == session_id).limit(12).all()
    return "Job interview. Questions: " + " ".join(str(r[0])[:120] for r in rows)


def build(db, session_id) -> "SessionTranscript":
    from app.models.interview_recording import InterviewRecording
    from app.services.recording_storage import get_storage

    row = db.query(SessionTranscript).filter(SessionTranscript.session_id == session_id).first()
    if row is None:
        row = SessionTranscript(session_id=session_id, status="preparing", segments=[], by_question={})
        db.add(row)
    row.status = "preparing"
    row.note = None
    db.commit()

    recordings = (
        db.query(InterviewRecording)
        .filter(InterviewRecording.session_id == session_id)
        .order_by(InterviewRecording.started_at)
        .all()
    )
    recordings = [r for r in recordings if r.audio and (r.chunks or [])]
    if not recordings:
        row.status = "failed"
        row.note = "No interview video with sound was recorded for this interview."
        db.commit()
        return row

    piece_fn = transcribe_piece or _openai_piece
    if piece_fn is _openai_piece and not (os.getenv("OPENAI_API_KEY") or "").strip():
        row.status = "failed"
        row.note = "OPENAI_API_KEY is not set in backend .env"
        db.commit()
        return row

    storage = get_storage()
    prompt = _question_prompt(db, session_id)
    segments: list[dict] = []
    folder = tempfile.mkdtemp(prefix="full-transcript-")
    try:
        for rec in recordings:
            pieces = (make_pieces or _audio_pieces)(storage, rec, folder)
            for n, path in enumerate(pieces):
                for seg in piece_fn(path, prompt):
                    offset = n * PIECE_S + float(seg.get("start") or 0)
                    segments.append({
                        "part": rec.segment,
                        "offset": round(offset, 1),
                        "at": _clock(rec, offset).isoformat(),
                        "text": seg["text"],
                    })
    except Exception as exc:
        db.rollback()
        row = db.query(SessionTranscript).filter(SessionTranscript.session_id == session_id).first()
        row.status = "failed"
        row.note = f"Could not make the full transcript: {type(exc).__name__}: {str(exc)[:200]}"
        db.commit()
        print(f"[full-transcript] {row.note}")
        return row
    finally:
        shutil.rmtree(folder, ignore_errors=True)

    segments.sort(key=lambda s: s["at"])
    by_question = _assign(db, session_id, segments)
    row.segments = segments
    row.by_question = by_question
    row.status = "ready"
    row.note = None if segments else "No speech was found in the interview video."
    db.commit()
    print(f"[full-transcript] session {session_id}: {len(segments)} speech pieces, {len(by_question)} answers")
    return row


def _job(session_id):
    factory = session_factory
    if factory is None:
        from app.database import SessionLocal as factory  # noqa: N813
    db = factory()
    try:
        build(db, session_id)
    except Exception as exc:
        print(f"[full-transcript] job failed: {type(exc).__name__}: {exc}")
    finally:
        db.close()
        with _lock:
            _running.discard(str(session_id))


def schedule(session_id) -> bool:
    """Start building in the background (once at a time per session)."""

    if os.getenv("FULL_TRANSCRIPT", "1").lower() in ("0", "false", "no", "off"):
        return False
    key = str(session_id)
    with _lock:
        if key in _running:
            return False
        _running.add(key)
    if run_inline:
        _job(session_id)
    else:
        _pool.submit(_job, session_id)
    return True


def summary(db, session_id) -> dict | None:
    row = db.query(SessionTranscript).filter(SessionTranscript.session_id == session_id).first()
    if row is None:
        return None
    return {
        "status": row.status,
        "note": row.note,
        "by_question": row.by_question or {},
        "segments": len(row.segments or []),
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }
