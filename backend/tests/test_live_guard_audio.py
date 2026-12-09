"""Live Interview Guard - server audio analysis (faster-whisper + librosa). Whisper itself is mocked (no model download in tests)."""
import json
import os
import tempfile
import unittest
import uuid
from types import SimpleNamespace
from unittest import mock

import numpy as np

from app.live_guard import audio_analysis as aa

SR = 16000


def _voice(dur, f0_start, f0_end):
    t = np.arange(int(dur * SR)) / SR
    f0 = np.linspace(f0_start, f0_end, len(t))
    ph = 2 * np.pi * np.cumsum(f0) / SR
    y = sum(np.sin(k * ph) / k for k in range(1, 6))
    env = np.minimum(1, np.minimum(t, dur - t) * 20)
    return (0.3 * y * env).astype(np.float32)


def _silence(d):
    return np.zeros(int(d * SR), dtype=np.float32)


def _write(y):
    import soundfile as sf
    fd, p = tempfile.mkstemp(suffix=".wav"); os.close(fd)
    sf.write(p, y, SR)
    return p


def _words(text, start, end, jitter=None):
    ws = text.split(); n = len(ws)
    times = np.linspace(start, end - 0.3, n) if jitter is None else jitter
    return [{"word": w, "start": float(t), "end": float(t) + 0.25} for w, t in zip(ws, times)]


READ_TEXT = ("Overfitting occurs when a machine learning model learns the training data too well which results in poor performance "
             "on unseen data. It can be reduced by using techniques such as cross validation regularization and early stopping. "
             "In addition more training data helps the model generalize.")
OWN_TEXT = ("um so overfitting is like the model the model learns too much uh from training data sorry I mean it remembers "
            "the noise also and then on test data it is um not good so we can we can reduce it by more data or simple model")


class Prosody(unittest.TestCase):
    def test_read_out_vs_own_words(self):
        # READ: even 1.6 s phrases, flat pitch, short regular pauses, steady words
        read = np.concatenate([np.concatenate([_voice(1.6, 180, 182), _silence(0.3)]) for _ in range(11)])
        # OWN: bursty phrases, lively pitch, long pauses, uneven word timing
        parts = []
        for d, a, b in [(0.5, 140, 260), (2.8, 260, 150), (0.4, 200, 300), (1.2, 150, 240), (3.0, 300, 140), (0.6, 160, 280), (2.2, 220, 130)]:
            parts += [_voice(d, a, b), _silence(1.5 if d > 2 else 0.25)]
        own = np.concatenate(parts)
        rp, op = _write(read), _write(own)
        try:
            rlen, olen = len(read) / SR, len(own) / SR
            rng = np.random.default_rng(1)
            own_times = np.sort(rng.uniform(0, olen - 0.5, len(OWN_TEXT.split())))
            with mock.patch.object(aa, "transcribe", side_effect=[_words(READ_TEXT, 0, rlen), _words(OWN_TEXT, 0, olen, own_times)]):
                r = aa.analyse_file(rp, [{"label": "Q1", "start": 0, "end": rlen}])
                o = aa.analyse_file(op, [{"label": "Q2", "start": 0, "end": olen}])
        finally:
            os.remove(rp); os.remove(op)
        R, O = r["segments"][0], o["segments"][0]
        print("\nREAD", R["level"], R["read_score"], R["reasons"], R["pitch_sd_st"], R["rhythm_cv"], R["rate_cv"])
        print("OWN ", O["level"], O["read_score"], O["reasons"], O["pitch_sd_st"], O["rhythm_cv"], O["rate_cv"])
        self.assertEqual(R["level"], "READ_LIKE")
        self.assertEqual(O["level"], "NATURAL")
        self.assertGreater(O["fillers"], 2)
        self.assertGreaterEqual(O["repeats"], 2)

    def test_segments_parsing(self):
        self.assertEqual(aa.parse_segments("nope"), [])
        self.assertEqual(aa.parse_segments(json.dumps([{"label": "Q1", "start": 1, "end": 9}, {"x": 1}])), [{"label": "Q1", "start": 1.0, "end": 9.0}])


class Install(unittest.TestCase):
    def test_reports_missing_package_and_this_python(self):
        import importlib
        real = importlib.import_module
        def fake(name, *a, **k):
            if name == "librosa":
                raise ImportError("No module named 'librosa'")
            if name in {"faster_whisper", "ctranslate2", "av", "soundfile"}:
                return SimpleNamespace()
            return real(name, *a, **k)
        with mock.patch.object(importlib, "import_module", side_effect=fake):
            out = aa.check_install()
        self.assertFalse(out["available"])
        self.assertEqual(out["missing"], ["librosa"])
        self.assertIn("-m pip install -r requirements-live-guard.txt", out["detail"])
        self.assertIn(out["python"], out["detail"])


class Endpoint(unittest.TestCase):
    def setUp(self):
        from fastapi.testclient import TestClient
        from app.api.auth.auth import get_current_user
        from app.live_guard import api as lg
        from app.main import app
        self.app, self.lg = app, lg
        self.user = SimpleNamespace(id=uuid.uuid4(), role="interviewer", name="A", email="a@x.com")
        app.dependency_overrides[get_current_user] = lambda: self.user
        app.dependency_overrides[lg.ensure_tables] = lambda: None
        self.client = TestClient(app)

    def tearDown(self):
        self.app.dependency_overrides.clear()

    def test_upload_is_analysed_and_deleted(self):
        seen = {}

        def fake(path, segs, lang):
            seen["path"], seen["segs"], seen["lang"] = path, segs, lang
            self.assertTrue(os.path.exists(path))
            return {"model": "faster-whisper small", "segments": [{"label": "Q1", "level": "READ_LIKE"}], "seconds": 1}

        with mock.patch.object(self.lg.audio_mod, "analyse_file", side_effect=fake):
            r = self.client.post("/live-guard/audio-analysis", files={"audio": ("a.webm", b"xxxx", "audio/webm")},
                                 data={"segments": json.dumps([{"label": "Q1", "start": 0, "end": 10}]), "language": "en-IN"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["segments"][0]["level"], "READ_LIKE")
        self.assertEqual(seen["lang"], "en")
        self.assertFalse(os.path.exists(seen["path"]))  # deleted after the analysis

    def test_missing_packages_message(self):
        with mock.patch.object(self.lg.audio_mod, "analyse_file", side_effect=aa.AnalysisUnavailable("pip install -r requirements-live-guard.txt")):
            r = self.client.post("/live-guard/audio-analysis", files={"audio": ("a.webm", b"xxxx", "audio/webm")},
                                 data={"segments": json.dumps([{"label": "Q1", "start": 0, "end": 10}])})
        self.assertEqual(r.status_code, 503)
        self.assertIn("requirements-live-guard", r.json()["detail"])

    def test_needs_segments_and_audio(self):
        self.assertEqual(self.client.post("/live-guard/audio-analysis", files={"audio": ("a.webm", b"x", "audio/webm")}, data={"segments": "[]"}).status_code, 400)
        self.assertEqual(self.client.post("/live-guard/audio-analysis", files={"audio": ("a.webm", b"", "audio/webm")}, data={"segments": json.dumps([{"start": 0, "end": 5}])}).status_code, 400)

    def test_candidates_cannot_use_it(self):
        self.user.role = "candidate"
        self.assertEqual(self.client.get("/live-guard/audio-analysis/status").status_code, 403)


if __name__ == "__main__":
    unittest.main()
