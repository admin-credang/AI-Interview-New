"""Speech-to-text for interview answers (server side).

The browser's built-in speech recognition drops words, stops after short
silences and mishears technical terms. Instead the browser records the
whole answer as audio and this service transcribes the complete
recording, word for word.
"""

import logging
import os
import time
from pathlib import Path

from app.config import settings
from app.services.transcript_normalizer import normalize_transcript

logger = logging.getLogger(__name__)

MAX_AUDIO_BYTES = 24 * 1024 * 1024  # OpenAI limit is 25 MB
MIN_AUDIO_BYTES = 1200

# gpt-4o-mini-transcribe is the fastest accurate model; set
# OPENAI_TRANSCRIBE_MODEL=gpt-4o-transcribe for the larger one.
PRIMARY_MODEL = os.getenv("OPENAI_TRANSCRIBE_MODEL", "gpt-4o-mini-transcribe")
FALLBACK_MODEL = "whisper-1"

# Shown to the model as "what the speaker said before". It biases the
# spelling of technical words and keeps filler words / every word.
TRANSCRIBE_PROMPT = (
    "Interview answer by an Indian-English speaker about data science, "
    "machine learning, Python and SQL. Spelled-out letters are acronyms: "
    "J S O N is JSON, S Q L is SQL, A P I is API, K P I is KPI, E T L is "
    "ETL. Technical terms: JSON, SQL, API, KPI, ETL, CSV, Python, pandas, "
    "NumPy, Excel, Power BI, Tableau, MySQL, PostgreSQL, MongoDB, React, "
    "FastAPI, JavaScript, machine learning, deep learning, data cleaning, "
    "outliers, null values, overfitting, dashboard, stakeholders."
)

_ALLOWED_SUFFIX = {
    "audio/webm": ".webm",
    "video/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/x-m4a": ".m4a",
}


class _LazyOpenAI:
    _inst = None

    def __getattr__(self, name):
        if _LazyOpenAI._inst is None:
            key = (settings.openai_api_key or os.getenv("OPENAI_API_KEY") or "").strip()
            if not key:
                raise RuntimeError("OPENAI_API_KEY is not configured.")
            from openai import OpenAI

            _LazyOpenAI._inst = OpenAI(api_key=key)
        return getattr(_LazyOpenAI._inst, name)


client = _LazyOpenAI()


def audio_suffix(content_type: str | None, filename: str | None) -> str:
    base = (content_type or "").split(";")[0].strip().lower()
    if base in _ALLOWED_SUFFIX:
        return _ALLOWED_SUFFIX[base]
    suffix = Path(filename or "").suffix.lower()
    if suffix in {".webm", ".ogg", ".mp4", ".mp3", ".wav", ".m4a"}:
        return suffix
    return ".webm"


def audio_container(audio_bytes: bytes) -> str:
    """Identify common recording container headers without decoding audio."""
    if audio_bytes.startswith(b"\x1a\x45\xdf\xa3"):
        return "webm"
    if audio_bytes.startswith(b"OggS"):
        return "ogg"
    if len(audio_bytes) >= 12 and audio_bytes[4:8] == b"ftyp":
        return "mp4"
    if (
        len(audio_bytes) >= 12
        and audio_bytes[:4] == b"RIFF"
        and audio_bytes[8:12] == b"WAVE"
    ):
        return "wav"
    if audio_bytes.startswith(b"ID3") or (
        len(audio_bytes) >= 2
        and audio_bytes[0] == 0xFF
        and audio_bytes[1] & 0xE0 == 0xE0
    ):
        return "mp3"
    return "unknown"


def audio_signature_matches_suffix(
    audio_bytes: bytes, suffix: str
) -> bool:
    expected_container = {
        ".webm": "webm",
        ".ogg": "ogg",
        ".mp4": "mp4",
        ".m4a": "mp4",
        ".wav": "wav",
        ".mp3": "mp3",
    }.get(suffix)
    return (
        expected_container is None
        or audio_container(audio_bytes) == expected_container
    )


def _transcribe_with(
    model: str,
    audio_bytes: bytes,
    filename: str,
    content_type: str | None,
    *,
    temperature: float = 0.0,
    use_prompt: bool = True,
) -> str:
    kwargs = {
        "model": model,
        "language": "en",
        "temperature": temperature,
    }
    if use_prompt:
        kwargs["prompt"] = TRANSCRIBE_PROMPT

    audio_file = (
        (filename, audio_bytes, content_type)
        if content_type
        else (filename, audio_bytes)
    )
    result = client.audio.transcriptions.create(file=audio_file, **kwargs)

    return (getattr(result, "text", "") or "").strip()


def _word_count(text: str) -> int:
    return len((text or "").split())


def _best_transcript(
    audio_bytes: bytes,
    filename: str,
    content_type: str | None,
    request_id: str = "untracked",
) -> str:
    """Retry only after an STT error or empty result."""
    primary = (PRIMARY_MODEL, {"temperature": 0.0, "use_prompt": True})
    fallbacks = [
        ("gpt-4o-transcribe", {"temperature": 0.0, "use_prompt": False}),
        (FALLBACK_MODEL, {"temperature": 0.2, "use_prompt": False}),
    ]
    attempts = [primary] + fallbacks

    for attempt_number, (model, opts) in enumerate(attempts, start=1):
        attempt_started = time.perf_counter()
        try:
            text = _transcribe_with(
                model,
                audio_bytes,
                filename,
                content_type,
                **opts,
            )
        except Exception as error:
            error_text = str(error).lower()
            if (
                "insufficient_quota" in error_text
                or "credit_balance_exhausted" in error_text
                or type(error).__name__
                in {"AuthenticationError", "PermissionDeniedError"}
            ):
                logger.error(
                    "Transcription stopped for an OpenAI account error "
                    "request_id=%s error_type=%s",
                    request_id,
                    type(error).__name__,
                )
                raise RuntimeError(
                    f"OpenAI account problem: {error}"
                ) from error
            logger.exception(
                "STT attempt failed request_id=%s attempt=%s model=%s "
                "elapsed_seconds=%.3f error_type=%s",
                request_id,
                attempt_number,
                model,
                time.perf_counter() - attempt_started,
                type(error).__name__,
            )
            continue

        attempt_seconds = time.perf_counter() - attempt_started
        if not text:
            logger.info(
                "STT attempt returned empty text request_id=%s attempt=%s "
                "model=%s elapsed_seconds=%.3f",
                request_id,
                attempt_number,
                model,
                attempt_seconds,
            )
            if attempt_number < len(attempts):
                continue
            return ""
        logger.info(
            "STT attempt succeeded request_id=%s attempt=%s model=%s "
            "elapsed_seconds=%.3f transcript_characters=%s",
            request_id,
            attempt_number,
            model,
            attempt_seconds,
            len(text),
        )
        return text

    raise RuntimeError("All transcription attempts failed")


def transcribe_answer_audio(
    audio_bytes: bytes,
    content_type: str | None,
    filename: str | None,
    request_id: str | None = None,
) -> str:
    """Return the full, cleaned transcript of one recorded answer."""
    if len(audio_bytes) < MIN_AUDIO_BYTES:
        return ""

    request_id = request_id or "untracked"
    started = time.perf_counter()

    prepare_started = time.perf_counter()
    audio_filename = "answer" + audio_suffix(content_type, filename)
    prepare_seconds = time.perf_counter() - prepare_started

    stt_started = time.perf_counter()
    try:
        text = _best_transcript(
            audio_bytes,
            audio_filename,
            content_type,
            request_id=request_id,
        )
    except Exception as error:
        logger.exception(
            "STT pipeline failed request_id=%s elapsed_seconds=%.3f "
            "error_type=%s",
            request_id,
            time.perf_counter() - stt_started,
            type(error).__name__,
        )
        raise
    stt_seconds = time.perf_counter() - stt_started

    normalize_started = time.perf_counter()
    normalized_text = normalize_transcript(text)
    normalize_seconds = time.perf_counter() - normalize_started

    logger.info(
        "Transcription pipeline completed request_id=%s bytes=%s "
        "audio_prepare_seconds=%.3f stt_seconds=%.3f normalize_seconds=%.3f "
        "total_seconds=%.3f transcript_characters=%s",
        request_id,
        len(audio_bytes),
        prepare_seconds,
        stt_seconds,
        normalize_seconds,
        time.perf_counter() - started,
        len(normalized_text),
    )

    return normalized_text
