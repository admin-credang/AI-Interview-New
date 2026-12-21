import io
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from app.api import interview_transcription
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
import app.services.transcription_service as transcription_service

from app.services.transcription_service import (
    MIN_AUDIO_BYTES,
    audio_container,
    audio_signature_matches_suffix,
)


@pytest.mark.parametrize(
    ("audio_bytes", "expected"),
    [
        (b"\x1a\x45\xdf\xa3\x00", "webm"),
        (b"OggS\x00\x02", "ogg"),
        (b"\x00\x00\x00\x18ftypisom", "mp4"),
        (b"RIFF\x00\x00\x00\x00WAVE", "wav"),
        (b"ID3\x04\x00\x00", "mp3"),
    ],
)
def test_audio_container_identifies_supported_headers(audio_bytes, expected):
    assert audio_container(audio_bytes) == expected


def test_audio_signature_rejects_truncated_webm_with_webm_suffix():
    assert not audio_signature_matches_suffix(b"\x40\xed\x81\x00", ".webm")
    assert audio_signature_matches_suffix(
        b"\x1a\x45\xdf\xa3\x00", ".webm"
    )


@pytest.mark.parametrize("audio_bytes", [b"", b"x" * MIN_AUDIO_BYTES])
def test_empty_or_unknown_audio_is_rejected_before_transcription(
    monkeypatch, audio_bytes
):
    interview_id = uuid4()
    interview = SimpleNamespace(id=interview_id)
    configuration = SimpleNamespace(interview_id=interview_id)

    class Query:
        def __init__(self, value):
            self.value = value

        def filter(self, *_args):
            return self

        def outerjoin(self, *_args):
            return self

        def first(self):
            return self.value

    class Database:
        def query(self, *models):
            if models == (Interview, InterviewConfiguration):
                return Query((interview, configuration))
            raise AssertionError(f"Unexpected query: {models}")

    monkeypatch.setattr(
        interview_transcription,
        "candidate_can_access",
        lambda *_args: True,
    )
    monkeypatch.setattr(
        interview_transcription,
        "transcribe_answer_audio",
        lambda *_args, **_kwargs: pytest.fail(
            "Invalid audio must not reach transcription."
        ),
    )

    with pytest.raises(HTTPException) as error:
        interview_transcription.transcribe_interview_answer(
            interview_id,
            SimpleNamespace(
                file=io.BytesIO(audio_bytes),
                content_type="audio/webm",
                filename="answer.webm",
            ),
            Database(),
            SimpleNamespace(role="candidate"),
            None,
        )

    assert error.value.status_code == 422


def test_stt_upload_uses_in_memory_audio_tuple(monkeypatch):
    calls = []
    transcription_response = SimpleNamespace(text="Transcript.")

    def create(**kwargs):
        calls.append(kwargs)
        return transcription_response

    client = SimpleNamespace(
        audio=SimpleNamespace(
            transcriptions=SimpleNamespace(
                create=create,
            ),
        ),
    )
    monkeypatch.setattr(transcription_service, "client", client)

    assert transcription_service._transcribe_with(
        transcription_service.PRIMARY_MODEL,
        b"recorded audio",
        "answer.webm",
        "audio/webm",
    ) == "Transcript."
    assert len(calls) == 1
    assert calls[0]["file"] == (
        "answer.webm",
        b"recorded audio",
        "audio/webm",
    )


def test_five_kilobyte_hallucination_is_marked_implausible(
    monkeypatch, caplog
):
    interview_id = uuid4()
    interview = SimpleNamespace(id=interview_id)
    configuration = SimpleNamespace(interview_id=interview_id)

    class Query:
        def __init__(self, value):
            self.value = value

        def filter(self, *_args):
            return self

        def outerjoin(self, *_args):
            return self

        def first(self):
            return self.value

    class Database:
        def query(self, *models):
            if models == (Interview, InterviewConfiguration):
                return Query((interview, configuration))
            raise AssertionError(f"Unexpected query: {models}")

    monkeypatch.setattr(
        interview_transcription,
        "candidate_can_access",
        lambda *_args: True,
    )
    monkeypatch.setattr(
        interview_transcription,
        "transcribe_answer_audio",
        lambda *_args, **_kwargs: " ".join(
            f"word{index}" for index in range(105)
        ),
    )

    result = interview_transcription.transcribe_interview_answer(
        interview_id=interview_id,
        audio=SimpleNamespace(
            file=io.BytesIO(b"\x1a\x45\xdf\xa3" + b"x" * 5034),
            content_type="audio/webm",
            filename="answer.webm",
        ),
        db=Database(),
        current_user=SimpleNamespace(role="candidate"),
        request_id_header="hallucination-test",
        speech_ms=None,
    )

    assert result["implausible"] is True
    assert result["speech_ms"] > 0
    assert "bytes=5038" in caplog.text
    assert "words=105" in caplog.text


def test_normal_twenty_second_answer_is_plausible():
    transcript = " ".join(f"word{index}" for index in range(80))
    assert (
        transcription_service.transcript_implausibility_reason(
            transcript,
            20_000,
        )
        is None
    )


def test_short_five_word_reply_at_748ms_is_plausible():
    assert (
        transcription_service.transcript_implausibility_reason(
            "I don't know this answer",
            748,
        )
        is None
    )

def test_primary_stt_success_makes_exactly_one_call(monkeypatch):
    calls = []

    def fake_transcribe(model, audio_bytes, filename, content_type, **kwargs):
        assert audio_bytes == b"audio"
        assert filename == "answer.webm"
        assert content_type == "audio/webm"
        calls.append((model, kwargs))
        return "A complete and useful answer."

    monkeypatch.setattr(transcription_service, "_transcribe_with", fake_transcribe)
    assert transcription_service._best_transcript(
        b"audio",
        "answer.webm",
        "audio/webm",
        request_id="stt-one",
    ) == "A complete and useful answer."
    assert len(calls) == 1
    assert calls[0][0] == transcription_service.PRIMARY_MODEL


def test_stt_fallback_runs_only_after_primary_failure(monkeypatch):
    calls = []

    def fake_transcribe(model, audio_bytes, filename, content_type, **kwargs):
        calls.append(model)
        if len(calls) == 1:
            raise RuntimeError("primary unavailable")
        return "Recovered transcript."

    monkeypatch.setattr(transcription_service, "_transcribe_with", fake_transcribe)
    assert transcription_service._best_transcript(
        b"audio",
        "answer.webm",
        "audio/webm",
        request_id="stt-fallback",
    ) == "Recovered transcript."
    assert calls == [
        transcription_service.PRIMARY_MODEL,
        "gpt-4o-transcribe",
    ]


def test_empty_primary_result_uses_fallback(monkeypatch):
    calls = []

    def fake_transcribe(model, audio_bytes, filename, content_type, **kwargs):
        calls.append(model)
        return "" if len(calls) == 1 else "Recovered transcript."

    monkeypatch.setattr(transcription_service, "_transcribe_with", fake_transcribe)

    assert transcription_service._best_transcript(
        b"audio",
        "answer.webm",
        "audio/webm",
        request_id="stt-empty-fallback",
    ) == "Recovered transcript."
    assert calls == [
        transcription_service.PRIMARY_MODEL,
        "gpt-4o-transcribe",
    ]


def test_non_empty_degenerate_result_does_not_retry(monkeypatch):
    calls = []

    def fake_transcribe(model, audio_bytes, filename, content_type, **kwargs):
        calls.append(model)
        return "yes yes yes yes yes yes yes yes yes yes yes yes"

    monkeypatch.setattr(transcription_service, "_transcribe_with", fake_transcribe)

    transcript = transcription_service._best_transcript(
        b"audio",
        "answer.webm",
        "audio/webm",
        request_id="stt-non-empty",
    )
    assert transcript.startswith("yes")
    assert calls == [transcription_service.PRIMARY_MODEL]
