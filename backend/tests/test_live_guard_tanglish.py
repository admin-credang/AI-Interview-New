"""v121: Live Guard 'Tamil + English' speech mode."""
import unittest
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.live_guard import recording_api as ra
from app.services import transcription_service as ts


class Tanglish(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(ra.router)
        app.dependency_overrides[ra._hiring_user] = lambda: object()
        self.c = TestClient(app)
        self.seen = []

    def fake_stt(self, *a, **k):
        self.seen.append(ts.STT_LANGUAGE.get())
        return "Python-ல list என்ன?"

    def test_english_mode_forces_english(self):
        with mock.patch("app.services.transcription_service.transcribe_answer_audio", self.fake_stt), \
             mock.patch.object(ra, "to_tanglish", lambda t: "should not run"):
            r = self.c.post("/live-guard/transcribe?who=interviewer", content=b"x" * 5000).json()
        self.assertEqual(self.seen, ["en"])
        self.assertNotIn("original", r)

    def test_mix_mode_detects_language_and_writes_tanglish(self):
        with mock.patch("app.services.transcription_service.transcribe_answer_audio", self.fake_stt), \
             mock.patch.object(ra, "to_tanglish", lambda t: "Python-la list enna?"):
            r = self.c.post("/live-guard/transcribe?who=interviewer&lang=mix", content=b"x" * 5000).json()
        self.assertEqual(self.seen, [None])
        self.assertEqual(r["text"], "Python-la list enna?")
        self.assertEqual(r["original"], "Python-ல list என்ன?")
        self.assertEqual(ts.STT_LANGUAGE.get(), "en")  # reset after the request

    def test_mix_mode_keeps_tamil_when_ai_unavailable(self):
        with mock.patch("app.services.transcription_service.transcribe_answer_audio", self.fake_stt), \
             mock.patch.object(ra, "to_tanglish", lambda t: ""):
            r = self.c.post("/live-guard/transcribe?who=candidate&lang=mix", content=b"x" * 5000).json()
        self.assertEqual(r["text"], "Python-ல list என்ன?")

    def test_language_param_reaches_the_model_call(self):
        calls = []

        class C:
            class audio:
                class transcriptions:
                    @staticmethod
                    def create(**kw):
                        calls.append(kw)
                        return mock.Mock(text="hi")
        with mock.patch.object(ts, "client", C):
            ts._transcribe_with("m", b"x", "a.wav", None)
            tok = ts.STT_LANGUAGE.set(None)
            try:
                ts._transcribe_with("m", b"x", "a.wav", None)
            finally:
                ts.STT_LANGUAGE.reset(tok)
        self.assertEqual(calls[0]["language"], "en")
        self.assertNotIn("language", calls[1])
