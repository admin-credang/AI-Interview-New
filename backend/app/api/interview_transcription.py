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
from app.database import get_db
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
)
from app.services.request_tracking import answer_request_id

logger = logging.getLogger(__name__)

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
    question: str | None = Form(None),  # v99: the question asked, as context for speech-to-text
):
    request_id = answer_request_id(request_id_header)
    endpoint_started = time.perf_counter()
    database_started = time.perf_counter()

    interview = (
        db.query(Interview).filter(Interview.id == interview_id).first()
    )

    if interview is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Interview not found",
        )

    configuration = (
        db.query(InterviewConfiguration)
        .filter(InterviewConfiguration.interview_id == interview_id)
        .first()
    )

    if current_user.role in {"interviewer", "admin"}:
        if not owns_interview(current_user, interview):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not have access to this interview",
            )
    elif current_user.role == "candidate":
        if not candidate_can_access(
            db, interview_id, current_user, configuration
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=NOT_INVITED_MESSAGE,
            )
    else:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You cannot transcribe interview answers",
        )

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
            question=question if isinstance(question, str) else None,
        )
    except Exception as exc:
        # OpenAI not available: answer 200 with empty text - the browser
        # then keeps its own live transcript (no error, interview goes on)
        logger.warning("Answer transcription unavailable, browser text is used: %s", exc)
        return {"text": "", "fallback": True}


    logger.info(
        "Transcription endpoint completed request_id=%s "
        "elapsed_seconds=%.3f transcript_characters=%s",
        request_id,
        time.perf_counter() - endpoint_started,
        len(text),
    )
    return {"text": text}
