"""Interview speech: no Google key -> quiet 204, never a 503 traceback."""
import os
import unittest
from types import SimpleNamespace
from unittest import mock
from uuid import uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import interview_speech
from app.api.auth.dependencies import get_current_user
from app.database import get_db


class _Query:
    def __init__(self, result):
        self._result = result

    def filter(self, *args, **kwargs):
        return self

    def outerjoin(self, *args, **kwargs):
        return self

    def first(self):
        return self._result


class _FakeDb:
    def __init__(self, interview, configuration):
        self._interview = interview
        self._configuration = configuration

    def query(self, *models):
        if models == (
            interview_speech.Interview,
            interview_speech.InterviewConfiguration,
        ):
            return _Query((self._interview, self._configuration))
        raise AssertionError(f"Unexpected query: {models}")


def _client(user):
    interview = SimpleNamespace(id=uuid4(), created_by=user.id)
    configuration = SimpleNamespace(extra_config={})
    app = FastAPI()
    app.include_router(interview_speech.router)
    app.dependency_overrides[get_db] = lambda: _FakeDb(interview, configuration)
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app), interview.id


class InterviewSpeechWithoutCredentials(unittest.TestCase):
    def setUp(self):
        self.user = SimpleNamespace(id=uuid4(), role="interviewer")
        patcher = mock.patch.object(interview_speech, "owns_interview", return_value=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_returns_204_and_does_not_call_google(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GOOGLE_SERVICE_ACCOUNT")}
        with mock.patch.dict(os.environ, env, clear=True), \
             mock.patch.object(interview_speech, "get_google_tts_client") as tts:
            client, interview_id = _client(self.user)
            res = client.post(f"/interviews/{interview_id}/speech", json={"text": "Hello"})
            stream_res = client.post(
                f"/interviews/{interview_id}/speech/stream",
                json={"text": "Hello"},
            )
        self.assertEqual(res.status_code, 204)
        self.assertEqual(res.headers.get("X-TTS-Disabled"), "1")
        self.assertEqual(stream_res.status_code, 204)
        self.assertEqual(stream_res.headers.get("X-TTS-Disabled"), "1")
        tts.assert_not_called()

    def test_configured_key_still_uses_google(self):
        fake = mock.Mock()
        fake.synthesize_speech.return_value = SimpleNamespace(audio_content=b"mp3")
        with mock.patch.dict(os.environ, {"GOOGLE_SERVICE_ACCOUNT_JSON": "{}"}), \
             mock.patch.object(interview_speech, "get_google_tts_client", return_value=fake):
            client, interview_id = _client(self.user)
            res = client.post(f"/interviews/{interview_id}/speech", json={"text": "Hello"})
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.content, b"mp3")

    def test_sync_tts_request_applies_explicit_speed_and_pitch(self):
        fake = mock.Mock()
        fake.synthesize_speech.return_value = SimpleNamespace(audio_content=b"mp3")
        with mock.patch.dict(os.environ, {"GOOGLE_SERVICE_ACCOUNT_JSON": "{}"}), \
             mock.patch.object(interview_speech, "get_google_tts_client", return_value=fake):
            client, interview_id = _client(self.user)
            res = client.post(
                f"/interviews/{interview_id}/speech",
                json={
                    "text": "Hello",
                    "speaking_rate": 1.25,
                    "pitch": 2.5,
                },
            )
        self.assertEqual(res.status_code, 200)
        audio_config = fake.synthesize_speech.call_args.kwargs["audio_config"]
        self.assertEqual(audio_config.speaking_rate, 1.25)
        self.assertEqual(audio_config.pitch, 2.5)

    def test_streaming_endpoint_returns_chirp_pcm(self):
        fake = mock.Mock()
        fake.streaming_synthesize.return_value = iter(
            [
                SimpleNamespace(audio_content=b"\x00\x00"),
                SimpleNamespace(audio_content=b"\x01\x00"),
            ]
        )
        with mock.patch.dict(os.environ, {"GOOGLE_SERVICE_ACCOUNT_JSON": "{}"}), \
             mock.patch.object(interview_speech, "get_google_tts_client", return_value=fake):
            client, interview_id = _client(self.user)
            response = client.post(
                f"/interviews/{interview_id}/speech/stream",
                json={"text": "Hello"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, b"\x00\x00\x01\x00")
        self.assertEqual(
            response.headers.get("content-type"),
            "audio/pcm; rate=24000; endian=little",
        )
        requests = iter(fake.streaming_synthesize.call_args.args[0])
        config_request = next(requests)
        text_request = next(requests)
        self.assertEqual(
            config_request.streaming_config.streaming_audio_config.audio_encoding,
            interview_speech.texttospeech.AudioEncoding.PCM,
        )
        self.assertEqual(
            config_request.streaming_config.streaming_audio_config.sample_rate_hertz,
            24000,
        )
        self.assertEqual(text_request.input.text, "Hello")

    def test_google_tts_client_is_reused(self):
        previous_client = interview_speech._GOOGLE_TTS_CLIENT
        interview_speech._GOOGLE_TTS_CLIENT = None
        credentials = mock.Mock()
        client = mock.Mock()
        try:
            with mock.patch.dict(
                os.environ,
                {"GOOGLE_SERVICE_ACCOUNT_JSON": "{}"},
                clear=True,
            ), mock.patch.object(
                interview_speech.service_account.Credentials,
                "from_service_account_info",
                return_value=credentials,
            ), mock.patch.object(
                interview_speech.texttospeech,
                "TextToSpeechClient",
                return_value=client,
            ) as client_factory:
                first = interview_speech.get_google_tts_client()
                second = interview_speech.get_google_tts_client()

            self.assertIs(first, client)
            self.assertIs(second, client)
            client_factory.assert_called_once_with(credentials=credentials)
        finally:
            interview_speech._GOOGLE_TTS_CLIENT = previous_client


if __name__ == "__main__":
    unittest.main()
