
import os
import json
import base64
import logging
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import Response
from google.cloud import texttospeech
from google.oauth2 import service_account
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.database import get_db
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

logger = logging.getLogger(__name__)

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


class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=3000)
    voice_name: str | None = None


def get_google_tts_client():
    """
    Create a Google Text-to-Speech client using credentials
    stored in environment variables.

    Supported environment variables:
    - GOOGLE_SERVICE_ACCOUNT_JSON_BASE64
    - GOOGLE_SERVICE_ACCOUNT_JSON
    """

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

        return texttospeech.TextToSpeechClient(
            credentials=credentials
        )

    except Exception as exc:
        logger.exception(
            "Failed to initialize Google Text-to-Speech credentials"
        )
        raise RuntimeError(
            "Google Text-to-Speech authentication failed"
        ) from exc


@router.post("/{interview_id}/speech")
def generate_interview_speech(
    interview_id: UUID,
    request: SpeechRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    interview = (
        db.query(Interview)
        .filter(Interview.id == interview_id)
        .first()
    )

    if interview is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Interview not found",
        )

    configuration = (
        db.query(InterviewConfiguration)
        .filter(
            InterviewConfiguration.interview_id == interview_id
        )
        .first()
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
        if not candidate_can_access(
            db,
            interview_id,
            current_user,
            configuration,
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=NOT_INVITED_MESSAGE,
            )

    else:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You cannot access interview speech",
        )

    extra = configuration.extra_config or {}
    voice_name = (
        request.voice_name
        if isinstance(request.voice_name, str)
        else extra.get("voice_name", DEFAULT_VOICE)
    )

    if (
        not isinstance(voice_name, str)
        or voice_name not in ALLOWED_VOICES
    ):
        voice_name = DEFAULT_VOICE

    speech_text = request.text.strip()

    if not speech_text:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Speech text cannot be empty",
        )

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
        return Response(
            status_code=status.HTTP_204_NO_CONTENT,
            headers={
                "Cache-Control": "no-store",
                "X-TTS-Disabled": "1",
            },
        )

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
        )

        result = client.synthesize_speech(
            input=synthesis_input,
            voice=voice,
            audio_config=audio_config,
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
            "Google Text-to-Speech request failed"
        )

        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Interview speech is temporarily unavailable",
        )
