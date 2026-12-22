
import logging
import os
import re
import time
import wave
from io import BytesIO
from pathlib import Path

from app.config import settings
from app.services.transcript_normalizer import normalize_transcript

logger = logging.getLogger(__name__)

MAX_AUDIO_BYTES = 24 * 1024 * 1024
MIN_AUDIO_BYTES = 1200

PRIMARY_MODEL = os.getenv(
    "OPENAI_TRANSCRIBE_MODEL",
    "gpt-4o-mini-transcribe",
)
FALLBACK_MODEL = "whisper-1"

# ---------------------------------------------------------------------------
# SPEED: the whole answer transcription must finish inside this budget
# (seconds). The browser waits about the same time and then uses its own
# live transcript, so the interview never hangs on "Transcribing...".
# Override with STT_TOTAL_BUDGET_SECONDS in .env (e.g. 3 or 5).
# ---------------------------------------------------------------------------
# v105: 4.5 -> 2.8 s (the browser waits 3 s, then uses its live transcript)
STT_TOTAL_BUDGET_S = float(os.getenv("STT_TOTAL_BUDGET_SECONDS", "2.8"))
# a fallback model is only tried when at least this much time is left
STT_MIN_ATTEMPT_S = float(os.getenv("STT_MIN_ATTEMPT_SECONDS", "1.5"))

# After an OpenAI quota/authentication error, avoid repeated failing requests.
ACCOUNT_RETRY_AFTER_S = 300
_ACCOUNT_DOWN_UNTIL = 0.0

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
            key = (
                settings.openai_api_key
                or os.getenv("OPENAI_API_KEY")
                or ""
            ).strip()

            if not key:
                raise RuntimeError("OPENAI_API_KEY is not configured.")

            from openai import OpenAI

            # No hidden SDK retries (default 2) and no 10-minute default
            # timeout: every call gets its own short deadline instead.
            _LazyOpenAI._inst = OpenAI(
                api_key=key,
                max_retries=0,
                timeout=STT_TOTAL_BUDGET_S,
            )

        return getattr(_LazyOpenAI._inst, name)


client = _LazyOpenAI()


def audio_suffix(
    content_type: str | None,
    filename: str | None,
) -> str:
    base = (content_type or "").split(";")[0].strip().lower()

    if base in _ALLOWED_SUFFIX:
        return _ALLOWED_SUFFIX[base]

    suffix = Path(filename or "").suffix.lower()

    if suffix in {
        ".webm",
        ".ogg",
        ".mp4",
        ".mp3",
        ".wav",
        ".m4a",
    }:
        return suffix

    return ".webm"


def audio_container(audio_bytes: bytes) -> str:
    """Identify common recording container headers."""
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
    audio_bytes: bytes,
    suffix: str,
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


# v121: Live Interview Guard "Tamil + English" mode. None = let the model detect
# the language (Tamil stays Tamil instead of a made-up English translation).
import contextvars as _cv

STT_LANGUAGE: "_cv.ContextVar[str | None]" = _cv.ContextVar("stt_language", default="en")


def _transcribe_with(
    model: str,
    audio_bytes: bytes,
    filename: str,
    content_type: str | None,
    *,
    temperature: float = 0.0,
    use_prompt: bool = True,
    timeout: float | None = None,
) -> str:
    kwargs = {
        "model": model,
        "temperature": temperature,
    }
    language = STT_LANGUAGE.get()
    if language:
        kwargs["language"] = language

    if use_prompt:
        kwargs["prompt"] = TRANSCRIBE_PROMPT

    audio_file = (
        (filename, audio_bytes, content_type)
        if content_type
        else (filename, audio_bytes)
    )

    if timeout is not None:
        kwargs["timeout"] = max(0.5, float(timeout))

    result = client.audio.transcriptions.create(
        file=audio_file,
        **kwargs,
    )

    return (getattr(result, "text", "") or "").strip()


def _word_count(text: str) -> int:
    return len((text or "").split())


def estimate_audio_duration_ms(
    audio_bytes: bytes,
    content_type: str | None = None,
) -> int:
    if audio_container(audio_bytes) == "wav":
        try:
            with wave.open(BytesIO(audio_bytes), "rb") as audio:
                frame_rate = audio.getframerate()
                if frame_rate > 0:
                    return round(audio.getnframes() * 1000 / frame_rate)
        except (wave.Error, EOFError):
            pass

    # MediaRecorder is configured for 32 kbps; this is a conservative
    # duration estimate for compressed uploads when client VAD timing is absent.
    return max(1, round(len(audio_bytes) * 8 * 1000 / 32_000))


def transcript_implausibility_reason(
    transcript: str,
    speech_ms: int,
) -> str | None:
    words = _word_count(transcript)
    if (
        speech_ms < settings.min_speech_ms_for_long_text
        and words > 8
    ):
        return "too_many_words_for_short_speech"
    if (
        words >= settings.min_words_for_rate_check
        and speech_ms > 0
        and words / (speech_ms / 1000)
        > settings.max_words_per_speech_second
    ):
        return "words_per_speech_second_exceeded"
    return None


def is_degenerate_transcript(text: str) -> bool:
    """Detect an obvious repeated phrase loop in a transcript."""
    words = re.findall(r"[\w']+", (text or "").lower())

    if len(words) < 12:
        return False

    max_phrase_size = min(8, len(words) // 3)

    for phrase_size in range(3, max_phrase_size + 1):
        for start in range(
            len(words) - (3 * phrase_size) + 1
        ):
            phrase = words[start:start + phrase_size]

            first_repeat = words[
                start + phrase_size:start + (2 * phrase_size)
            ]

            second_repeat = words[
                start + (2 * phrase_size):start + (3 * phrase_size)
            ]

            if (
                phrase == first_repeat
                and phrase == second_repeat
            ):
                return True

    return False


def _best_transcript(
    audio_bytes: bytes | str,
    filename: str | None = None,
    content_type: str | None = None,
    request_id: str = "untracked",
    question: str | None = None,
    budget_s: float | None = None,
) -> str:
    global _ACCOUNT_DOWN_UNTIL

    if time.monotonic() < _ACCOUNT_DOWN_UNTIL:
        raise RuntimeError(
            "OpenAI account problem (retry after cooldown)."
        )

    primary = (
        PRIMARY_MODEL,
        {
            "temperature": 0.0,
            "use_prompt": True,
        },
    )

    fallbacks = [
        (
            "gpt-4o-transcribe",
            {
                "temperature": 0.0,
                "use_prompt": False,
            },
        ),
        (
            FALLBACK_MODEL,
            {
                "temperature": 0.2,
                "use_prompt": False,
            },
        ),
    ]

    attempts = [primary] + fallbacks
    # v111: Live Guard is not time-critical and may give a longer budget
    deadline = time.perf_counter() + (budget_s or STT_TOTAL_BUDGET_S)

    for attempt_number, (model, opts) in enumerate(
        attempts,
        start=1,
    ):
        attempt_started = time.perf_counter()
        remaining = deadline - attempt_started

        # Never start a new model when the time budget is used up:
        # the browser transcript is faster than a slow retry.
        if attempt_number > 1 and remaining < STT_MIN_ATTEMPT_S:
            logger.warning(
                "STT time budget used up request_id=%s "
                "skipped_model=%s remaining_seconds=%.3f",
                request_id,
                model,
                remaining,
            )
            break

        try:
            text = _transcribe_with(
                model,
                audio_bytes,
                filename,
                content_type,
                timeout=max(remaining, STT_MIN_ATTEMPT_S),
                **opts,
            )

        except Exception as error:
            error_text = str(error).lower()
            error_type = type(error).__name__

            account_error = (
                "insufficient_quota" in error_text
                or "credit_balance_exhausted" in error_text
                or "exceeded your current quota" in error_text
                or error_type in {
                    "AuthenticationError",
                    "PermissionDeniedError",
                }
            )

            if account_error:
                logger.error(
                    "OpenAI account error request_id=%s "
                    "error_type=%s",
                    request_id,
                    error_type,
                )

                _ACCOUNT_DOWN_UNTIL = (
                    time.monotonic() + ACCOUNT_RETRY_AFTER_S
                )

                raise RuntimeError(
                    "OpenAI account problem."
                ) from error

            logger.exception(
                "STT attempt failed request_id=%s attempt=%s "
                "model=%s elapsed_seconds=%.3f error_type=%s",
                request_id,
                attempt_number,
                model,
                time.perf_counter() - attempt_started,
                error_type,
            )

            continue

        attempt_seconds = time.perf_counter() - attempt_started

        if not text:
            logger.info(
                "STT attempt returned empty text request_id=%s "
                "attempt=%s model=%s elapsed_seconds=%.3f",
                request_id,
                attempt_number,
                model,
                attempt_seconds,
            )
            continue

        if is_degenerate_transcript(text):
            logger.warning(
                "Degenerate transcript request_id=%s "
                "attempt=%s model=%s; accepting non-empty result",
                request_id,
                attempt_number,
                model,
            )
        logger.info(
            "STT attempt succeeded request_id=%s attempt=%s "
            "model=%s elapsed_seconds=%.3f "
            "transcript_characters=%s",
            request_id,
            attempt_number,
            model,
            attempt_seconds,
            len(text),
        )

        return text

    logger.warning(
        "All STT attempts returned no usable transcript "
        "request_id=%s",
        request_id,
    )

    return ""


def transcribe_answer_audio(
    audio_bytes: bytes,
    content_type: str | None,
    filename: str | None,
    request_id: str | None = None,
    question: str | None = None,
    budget_s: float | None = None,
) -> str:
    """Return the full, cleaned transcript of one recorded answer."""
    if len(audio_bytes) < MIN_AUDIO_BYTES:
        return ""

    if len(audio_bytes) > MAX_AUDIO_BYTES:
        raise ValueError("Audio file exceeds the maximum allowed size.")

    request_id = request_id or "untracked"
    started = time.perf_counter()

    prepare_started = time.perf_counter()

    audio_filename = (
        "answer" + audio_suffix(content_type, filename)
    )

    prepare_seconds = time.perf_counter() - prepare_started

    stt_started = time.perf_counter()

    try:
        text = _best_transcript(
            audio_bytes,
            audio_filename,
            content_type,
            request_id=request_id,
            question=question,
            budget_s=budget_s,
        )

    except Exception as error:
        logger.exception(
            "STT pipeline failed request_id=%s "
            "elapsed_seconds=%.3f error_type=%s",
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
        "Transcription pipeline completed request_id=%s "
        "bytes=%s audio_prepare_seconds=%.3f "
        "stt_seconds=%.3f normalize_seconds=%.3f "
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
