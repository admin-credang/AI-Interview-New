import logging
import time
from uuid import UUID

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    UploadFile,
    status,
)
from sqlalchemy.orm import Session

from app.api.auth.dependencies import get_current_user
from app.config import settings
from app.database import (
    get_db,
    start_db_statement_tracking,
    stop_db_statement_tracking,
)
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.user import User
from app.services.interview_policy import (
    NOT_INVITED_MESSAGE,
    candidate_can_access,
    owns_interview,
)
from app.services.transcription_service import (
    MAX_AUDIO_BYTES,
    MIN_AUDIO_BYTES,
    audio_container,
    audio_signature_matches_suffix,
    audio_suffix,
    transcribe_answer_audio,
    estimate_audio_duration_ms,
    transcript_implausibility_reason,
)
from app.services.session_db_cache import (
    SESSION_DB_CACHE,
    get_cached_auth,
    get_cached_interview_configuration,
    set_cached_auth,
)
from app.services.request_tracking import answer_request_id

logger = logging.getLogger(__name__)


def _log_transcribe_db_tracking(request_id: str) -> dict:
    tracking = stop_db_statement_tracking()
    count = int(tracking["count"])
    elapsed = round(float(tracking["elapsed_ms"]), 3)
    average = round(elapsed / count, 3) if count else 0.0
    logger.info(
        "[BARGEIN] db-statements endpoint=transcribe request_id=%s "
        "count=%d round_trip_total_ms=%.3f round_trip_avg_ms=%.3f",
        request_id,
        count,
        elapsed,
        average,
    )
    return tracking

router = APIRouter(
    prefix="/interviews",
    tags=["Interview Transcription"],
)


@router.post("/{interview_id}/transcribe")
def transcribe_interview_answer(
    interview_id: UUID,
    audio: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    request_id_header: str | None = Header(
        default=None,
        alias="X-Answer-Request-ID",
    ),
    speech_ms: int | None = Form(default=None, ge=0),
):
    request_id = answer_request_id(request_id_header)
    start_db_statement_tracking(request_id)
    endpoint_started = time.perf_counter()
    database_started = time.perf_counter()

    interview_and_configuration = (
        get_cached_interview_configuration(db, interview_id)
        if SESSION_DB_CACHE
        else None
    )
    if interview_and_configuration is None:
        interview_and_configuration = (
            db.query(Interview, InterviewConfiguration)
            .outerjoin(
                InterviewConfiguration,
                InterviewConfiguration.interview_id == Interview.id,
            )
            .filter(Interview.id == interview_id)
            .first()
        )
    interview, configuration = (
        interview_and_configuration
        if interview_and_configuration is not None
        else (None, None)
    )

    if interview is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Interview not found",
        )

    if current_user.role in {"interviewer", "admin"}:
        if not owns_interview(current_user, interview):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not have access to this interview",
            )
    elif current_user.role == "candidate":
        cached_allowed = (
            get_cached_auth(
                db,
                interview_id,
                getattr(current_user, "id", None),
                configuration,
            )
            if SESSION_DB_CACHE
            else None
        )
        allowed = (
            cached_allowed
            if cached_allowed is not None
            else candidate_can_access(
                db, interview_id, current_user, configuration
            )
        )
        if cached_allowed is None:
            set_cached_auth(
                interview_id,
                getattr(current_user, "id", None),
                allowed,
            )
        if not allowed:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=NOT_INVITED_MESSAGE,
            )
    else:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You cannot transcribe interview answers",
        )

    _log_transcribe_db_tracking(request_id)
    database_seconds = time.perf_counter() - database_started
    upload_read_started = time.perf_counter()
    data = audio.file.read(MAX_AUDIO_BYTES + 1)
    upload_read_seconds = time.perf_counter() - upload_read_started

    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="Answer recording is too long",
        )

    if len(data) < MIN_AUDIO_BYTES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="The uploaded recording is empty or incomplete",
        )

    suffix = audio_suffix(audio.content_type, audio.filename)
    container = audio_container(data)
    logger.info(
        "Interview audio upload: content_type=%s suffix=%s "
        "request_id=%s bytes=%d container=%s "
        "database_seconds=%.3f upload_read_seconds=%.3f",
        audio.content_type,
        suffix,
        request_id,
        len(data),
        container,
        database_seconds,
        upload_read_seconds,
    )
    if not audio_signature_matches_suffix(data, suffix):
        logger.warning(
            "Rejecting malformed interview audio: suffix=%s container=%s "
            "bytes=%d",
            suffix,
            container,
            len(data),
        )
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="The uploaded recording is incomplete or has an invalid audio format",
        )

    try:
        text = transcribe_answer_audio(
            data,
            audio.content_type,
            audio.filename,
            request_id=request_id,
        )
    except Exception as exc:
        # OpenAI not available: answer 200 with empty text - the browser
        # then keeps its own live transcript (no error, interview goes on)
        logger.warning("Answer transcription unavailable, browser text is used: %s", exc)
        return {"text": "", "fallback": True}

    measured_speech_ms = (
        speech_ms
        if speech_ms and speech_ms > 0
        else estimate_audio_duration_ms(data, audio.content_type)
    )
    plausibility_reason = (
        transcript_implausibility_reason(text, measured_speech_ms)
        if settings.stt_plausibility_check
        else None
    )
    if plausibility_reason:
        words = len((text or "").split())
        logger.warning(
            "[BARGEIN] stt-hallucination request_id=%s bytes=%d "
            "speechMs=%d words=%d reason=%s estimated=%s",
            request_id,
            len(data),
            measured_speech_ms,
            words,
            plausibility_reason,
            not bool(speech_ms),
        )
        return {
            "text": text,
            "implausible": True,
            "speech_ms": measured_speech_ms,
            "plausibility_reason": plausibility_reason,
        }

    logger.info(
        "Transcription endpoint completed request_id=%s "
        "elapsed_seconds=%.3f transcript_characters=%s",
        request_id,
        time.perf_counter() - endpoint_started,
        len(text),
    )
    return {"text": text}
