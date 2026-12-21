
import os
import json
import base64
import logging
import time
from threading import Lock
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, status
from fastapi.responses import Response, StreamingResponse
from google.cloud import texttospeech
from google.oauth2 import service_account
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import (
    get_db,
    start_db_statement_tracking,
    stop_db_statement_tracking,
)
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.user import User
from app.api.auth.dependencies import get_current_user
from app.services.interview_policy import (
    NOT_INVITED_MESSAGE,
    candidate_can_access,
    owns_interview,
)
from app.services.interview_voice import (
    ALLOWED_VOICES,
    DEFAULT_VOICE,
    get_voice_language_code,
)
from app.services.request_tracking import answer_request_id
from app.services.session_db_cache import (
    SESSION_DB_CACHE,
    get_cached_auth,
    get_cached_interview_configuration,
    set_cached_auth,
)

logger = logging.getLogger(__name__)


def _log_speech_db_tracking(request_id: str, endpoint: str) -> dict:
    tracking = stop_db_statement_tracking()
    count = int(tracking["count"])
    elapsed = round(float(tracking["elapsed_ms"]), 3)
    average = round(elapsed / count, 3) if count else 0.0
    logger.info(
        "[BARGEIN] db-statements endpoint=%s request_id=%s "
        "count=%d round_trip_total_ms=%.3f round_trip_avg_ms=%.3f",
        endpoint,
        request_id,
        count,
        elapsed,
        average,
    )
    return tracking

router = APIRouter(
    prefix="/interviews",
    tags=["Interview Speech"],
)


def tts_credentials_configured() -> bool:
    """True when a Google service account key is present in the env."""
    return bool(
        (os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON_BASE64") or "").strip()
        or (os.getenv("GOOGLE_SERVICE_ACCOUNT_JSON") or "").strip()
    )


# print the "not configured" notice only once, not on every question
_TTS_NOTICE_SHOWN = False
_GOOGLE_TTS_CLIENT = None
_GOOGLE_TTS_CLIENT_LOCK = Lock()


class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=3000)
    voice_name: str | None = None
    speaking_rate: float | None = Field(default=None, ge=0.25, le=4.0)
    pitch: float | None = Field(default=None, ge=-20.0, le=20.0)


def get_google_tts_client():
    """
    Create a Google Text-to-Speech client using credentials
    stored in environment variables.

    Supported environment variables:
    - GOOGLE_SERVICE_ACCOUNT_JSON_BASE64
    - GOOGLE_SERVICE_ACCOUNT_JSON
    """

    global _GOOGLE_TTS_CLIENT

    if _GOOGLE_TTS_CLIENT is not None:
        return _GOOGLE_TTS_CLIENT

    with _GOOGLE_TTS_CLIENT_LOCK:
        if _GOOGLE_TTS_CLIENT is not None:
            return _GOOGLE_TTS_CLIENT

        credentials_base64 = os.getenv(
            "GOOGLE_SERVICE_ACCOUNT_JSON_BASE64"
        )

        credentials_json = os.getenv(
            "GOOGLE_SERVICE_ACCOUNT_JSON"
        )

        try:
            if credentials_base64:
                credentials_info = json.loads(
                    base64.b64decode(
                        credentials_base64,
                        validate=True,
                    ).decode("utf-8")
                )

            elif credentials_json:
                credentials_info = json.loads(credentials_json)

            else:
                raise RuntimeError(
                    "Google service account credentials are not configured"
                )

            credentials = service_account.Credentials.from_service_account_info(
                credentials_info,
                scopes=[
                    "https://www.googleapis.com/auth/cloud-platform"
                ],
            )

            _GOOGLE_TTS_CLIENT = texttospeech.TextToSpeechClient(
                credentials=credentials
            )
            return _GOOGLE_TTS_CLIENT

        except Exception as exc:
            logger.exception(
                "Failed to initialize Google Text-to-Speech credentials"
            )
            raise RuntimeError(
                "Google Text-to-Speech authentication failed"
            ) from exc


def _prepare_speech_request(interview_id, request, db, current_user):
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

    if configuration is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Interview configuration not found",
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
                db,
                interview_id,
                current_user,
                configuration,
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
            detail="You cannot access interview speech",
        )

    database_seconds = time.perf_counter() - database_started
    extra = configuration.extra_config or {}
    voice_name = (
        request.voice_name
        if isinstance(request.voice_name, str)
        else extra.get("voice_name", DEFAULT_VOICE)
    )
    if not isinstance(voice_name, str) or voice_name not in ALLOWED_VOICES:
        voice_name = DEFAULT_VOICE

    speech_text = request.text.strip()
    if not speech_text:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Speech text cannot be empty",
        )

    speaking_rate = (
        request.speaking_rate
        if request.speaking_rate is not None
        else extra.get("speaking_rate", 1.0)
    )
    pitch = (
        request.pitch
        if request.pitch is not None
        else extra.get("pitch", 0.0)
    )
    try:
        speaking_rate = float(speaking_rate)
        pitch = float(pitch)
    except (TypeError, ValueError):
        speaking_rate, pitch = 1.0, 0.0
    speaking_rate = min(4.0, max(0.25, speaking_rate))
    pitch = min(20.0, max(-20.0, pitch))

    return (
        voice_name,
        speech_text,
        database_seconds,
        speaking_rate,
        pitch,
    )


@router.post("/{interview_id}/speech")
def generate_interview_speech(
    interview_id: UUID,
    request: SpeechRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    request_id_header: str | None = Header(
        default=None,
        alias="X-Answer-Request-ID",
    ),
):
    request_id = answer_request_id(request_id_header)
    start_db_statement_tracking(request_id)
    endpoint_started = time.perf_counter()
    voice_name, speech_text, database_seconds, speaking_rate, pitch = _prepare_speech_request(
        interview_id,
        request,
        db,
        current_user,
    )
    _log_speech_db_tracking(request_id, "speech")

    # No Google key in .env -> no error, no traceback.
    # 204 tells the frontend to use the browser voice instead.
    if not tts_credentials_configured():
        global _TTS_NOTICE_SHOWN
        if not _TTS_NOTICE_SHOWN:
            _TTS_NOTICE_SHOWN = True
            logger.warning(
                "Google Text-to-Speech is not configured "
                "(GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 missing) - "
                "candidates hear the browser voice."
            )
            print(
                "TTS: Google Text-to-Speech not configured - "
                "using the browser voice."
            )
        logger.info(
            "Interview speech endpoint completed request_id=%s "
            "database_seconds=%.3f total_seconds=%.3f provider=browser",
            request_id,
            database_seconds,
            time.perf_counter() - endpoint_started,
        )
        return Response(
            status_code=status.HTTP_204_NO_CONTENT,
            headers={
                "Cache-Control": "no-store",
                "X-TTS-Disabled": "1",
            },
        )

    synthesis_started = time.perf_counter()
    try:
        client = get_google_tts_client()

        synthesis_input = texttospeech.SynthesisInput(
            text=speech_text
        )

        voice = texttospeech.VoiceSelectionParams(
            language_code=get_voice_language_code(voice_name),
            name=voice_name,
        )

        audio_config = texttospeech.AudioConfig(
            audio_encoding=texttospeech.AudioEncoding.MP3,
            speaking_rate=speaking_rate,
            pitch=pitch,
        )

        result = client.synthesize_speech(
            input=synthesis_input,
            voice=voice,
            audio_config=audio_config,
            timeout=6.0,
        )
        logger.info(
            "Google TTS synthesis completed request_id=%s "
            "elapsed_seconds=%.3f audio_bytes=%s",
            request_id,
            time.perf_counter() - synthesis_started,
            len(result.audio_content),
        )
        logger.info(
            "Interview speech endpoint completed request_id=%s "
            "database_seconds=%.3f total_seconds=%.3f provider=google",
            request_id,
            database_seconds,
            time.perf_counter() - endpoint_started,
        )

        return Response(
            content=result.audio_content,
            media_type="audio/mpeg",
            headers={
                "Cache-Control": "no-store"
            },
        )

    except Exception:
        logger.exception(
            "Google Text-to-Speech request failed "
            "request_id=%s elapsed_seconds=%.3f",
            request_id,
            time.perf_counter() - synthesis_started,
        )

        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Interview speech is temporarily unavailable",
        )


@router.post("/{interview_id}/speech/stream")
def stream_interview_speech(
    interview_id: UUID,
    request: SpeechRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    request_id_header: str | None = Header(
        default=None,
        alias="X-Answer-Request-ID",
    ),
):
    request_id = answer_request_id(request_id_header)
    start_db_statement_tracking(request_id)
    endpoint_started = time.perf_counter()
    voice_name, speech_text, database_seconds, speaking_rate, pitch = _prepare_speech_request(
        interview_id,
        request,
        db,
        current_user,
    )
    _log_speech_db_tracking(request_id, "speech/stream")

    if not tts_credentials_configured():
        logger.info(
            "Interview streaming speech endpoint completed request_id=%s "
            "database_seconds=%.3f total_seconds=%.3f provider=browser",
            request_id,
            database_seconds,
            time.perf_counter() - endpoint_started,
        )
        return Response(
            status_code=status.HTTP_204_NO_CONTENT,
            headers={
                "Cache-Control": "no-store",
                "X-TTS-Disabled": "1",
            },
        )

    synthesis_started = time.perf_counter()
    try:
        client = get_google_tts_client()
        voice = texttospeech.VoiceSelectionParams(
            language_code=get_voice_language_code(voice_name),
            name=voice_name,
        )
        streaming_config = texttospeech.StreamingSynthesizeConfig(
            voice=voice,
            streaming_audio_config=texttospeech.StreamingAudioConfig(
                audio_encoding=texttospeech.AudioEncoding.PCM,
                sample_rate_hertz=24000,
                speaking_rate=speaking_rate,
            ),
        )

        def requests():
            yield texttospeech.StreamingSynthesizeRequest(
                streaming_config=streaming_config,
            )
            yield texttospeech.StreamingSynthesizeRequest(
                input=texttospeech.StreamingSynthesisInput(
                    text=speech_text,
                ),
            )

        responses = iter(client.streaming_synthesize(requests(), timeout=6.0))
        first_response = None
        for response in responses:
            if response.audio_content:
                first_response = response
                break

        if first_response is None:
            raise RuntimeError("Google TTS returned no streaming audio.")
    except Exception as exc:
        logger.exception(
            "Google streaming TTS request failed request_id=%s "
            "elapsed_seconds=%.3f",
            request_id,
            time.perf_counter() - synthesis_started,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Interview speech is temporarily unavailable",
        ) from exc

    first_audio_seconds = time.perf_counter() - synthesis_started

    def audio_chunks():
        audio_bytes = len(first_response.audio_content)
        try:
            yield first_response.audio_content
            for response in responses:
                if response.audio_content:
                    audio_bytes += len(response.audio_content)
                    yield response.audio_content
            logger.info(
                "Google streaming TTS completed request_id=%s "
                "first_audio_seconds=%.3f total_seconds=%.3f audio_bytes=%d",
                request_id,
                first_audio_seconds,
                time.perf_counter() - synthesis_started,
                audio_bytes,
            )
            logger.info(
                "Interview streaming speech endpoint completed "
                "request_id=%s database_seconds=%.3f total_seconds=%.3f",
                request_id,
                database_seconds,
                time.perf_counter() - endpoint_started,
            )
        except Exception:
            logger.exception(
                "Google streaming TTS response failed request_id=%s "
                "elapsed_seconds=%.3f",
                request_id,
                time.perf_counter() - synthesis_started,
            )
            raise
        finally:
            cancel = getattr(responses, "cancel", None)
            if callable(cancel):
                cancel()

    return StreamingResponse(
        audio_chunks(),
        media_type="audio/pcm; rate=24000; endian=little",
        headers={
            "Cache-Control": "no-store",
        },
    )
