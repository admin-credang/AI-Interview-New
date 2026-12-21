"""v110: Live Guard - full video recording, MP4 download, AI screen check."""
import base64
import io
import os
import subprocess
import tempfile
import unittest
import uuid
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.live_guard import recording_api
from app.live_guard.models import LiveGuardInterview, LiveGuardRecording
from app.models.base import Base
from app.models.user import User
from app.services import recording_storage, screen_check


class LiveGuardRecordingApi(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _uuid(connection, _record):
            connection.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.hr = User(id=uuid.uuid4(), name="HR", email="hr@x.com", role="interviewer")
        self.other = User(id=uuid.uuid4(), name="Other", email="o@x.com", role="interviewer")
        self.cand = User(id=uuid.uuid4(), name="Cand", email="c@x.com", role="candidate")
        self.iv = LiveGuardInterview(
            id=uuid.uuid4(), created_by=self.hr.id, candidate_name="Kiruba", candidate_email="k@x.com",
            platform="meet", duration_min=30, candidate_token=uuid.uuid4().hex, command_seq=0,
        )
        db.add_all([self.hr, self.other, self.cand, self.iv])
        db.commit()
        db.close()

        self.tmp = tempfile.TemporaryDirectory()
        recording_storage.set_storage(recording_storage.LocalStorage(self.tmp.name))
        app = FastAPI()
        app.include_router(recording_api.router)

        def _db():
            s = self.Session()
            try:
                yield s
            finally:
                s.close()

        self.user = self.hr
        app.dependency_overrides[get_db] = _db
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(app)
        self._tables = mock.patch.object(recording_api, "_tables", lambda: None)
        self._tables.start()

    def tearDown(self):
        self._tables.stop()
        recording_storage.set_storage(None)
        self.tmp.cleanup()
        self.engine.dispose()

    def start(self, **kw):
        body = {"candidate": "Kiruba", "interview_id": str(self.iv.id), **kw}
        return self.client.post("/live-guard/recordings", json=body).json()

    def chunk(self, rid, seq, data):
        return self.client.post(f"/live-guard/recordings/{rid}/chunk?seq={seq}", content=data)

    def test_full_flow_pause_finish_list(self):
        rec = self.start()
        self.assertEqual(rec["status"], "recording")
        self.assertEqual(rec["interview_id"], str(self.iv.id))
        for i in range(3):
            self.assertTrue(self.chunk(rec["id"], i, f"p{i}|".encode()).json()["stored"])
        self.client.post(f"/live-guard/recordings/{rec['id']}/mark", json={"action": "paused"})
        self.client.post(f"/live-guard/recordings/{rec['id']}/mark", json={"action": "resumed"})
        done = self.client.post(f"/live-guard/recordings/{rec['id']}/finish", json={"last_seq": 2}).json()
        self.assertEqual(done["status"], "complete")
        self.assertEqual([t["action"] for t in done["timeline"]], ["started", "paused", "resumed", "finished"])
        lst = self.client.get("/live-guard/recordings").json()
        self.assertEqual(len(lst["recordings"]), 1)
        self.assertEqual(self.client.get(f"/live-guard/recordings?interview_id={self.iv.id}").json()["recordings"][0]["id"], rec["id"])
        r = self.client.get(rec["download_url"] + "?format=webm")
        self.assertEqual(r.content, b"p0|p1|p2|")
        self.assertIn("live_interview_video_Kiruba.webm", r.headers["content-disposition"])

    def test_missing_parts_reported(self):
        rec = self.start()
        self.chunk(rec["id"], 0, b"a")
        self.chunk(rec["id"], 2, b"c")
        done = self.client.post(f"/live-guard/recordings/{rec['id']}/finish", json={"last_seq": 2}).json()
        self.assertEqual(done["status"], "incomplete")
        self.assertEqual(done["missing_chunks"], [1])

    def test_only_the_owner_sees_it(self):
        rec = self.start()
        self.chunk(rec["id"], 0, b"a")
        self.user = self.other
        self.assertEqual(self.client.get(rec["download_url"]).status_code, 404)
        self.assertEqual(self.chunk(rec["id"], 1, b"x").status_code, 404)
        self.assertEqual(self.client.get("/live-guard/recordings").json()["recordings"], [])
        self.user = self.cand
        self.assertEqual(self.client.post("/live-guard/recordings", json={}).status_code, 403)

    def test_someone_elses_interview_is_not_linked(self):
        self.user = self.other
        rec = self.start()
        self.assertIsNone(rec["interview_id"])

    def test_mp4_download(self):
        from app.services.recording_export import ffmpeg_path

        exe = ffmpeg_path()
        if not exe:
            self.skipTest("ffmpeg not installed")
        out = os.path.join(tempfile.mkdtemp(), "t.webm")
        subprocess.run([exe, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libvpx", "-b:v", "200k",
                        "-c:a", "libopus", "-shortest", out], check=True, capture_output=True)
        data = open(out, "rb").read()
        rec = self.start()
        self.chunk(rec["id"], 0, data[: len(data) // 2])
        self.chunk(rec["id"], 1, data[len(data) // 2:])
        r = self.client.get(rec["download_url"] + "?format=mp4")
        self.assertEqual(r.headers["content-type"], "video/mp4")
        self.assertIn("live_interview_video_Kiruba.mp4", r.headers["content-disposition"])
        self.assertGreater(len(r.content), 1000)

    def test_screen_check_uses_the_ai(self):
        from PIL import Image

        buf = io.BytesIO()
        Image.new("RGB", (400, 300), (255, 255, 255)).save(buf, "JPEG")
        image = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
        with mock.patch.object(screen_check, "enabled", lambda: False):
            self.assertFalse(self.client.post("/live-guard/screen-check", json={"image": image}).json()["enabled"])
        verdict = {"cheating": True, "category": "ai_chat", "app": "Gemini", "reason": "Gemini open", "confidence": 0.9}
        with mock.patch.object(screen_check, "enabled", lambda: True), \
                mock.patch.object(screen_check, "MIN_INTERVAL_S", 0), \
                mock.patch.object(screen_check, "analyze", lambda img: {**verdict, "flagged": True}):
            r = self.client.post("/live-guard/screen-check", json={"image": image}).json()
        self.assertTrue(r["flagged"])
        self.assertIn("Gemini", r["label"])
        self.user = self.cand
        self.assertEqual(self.client.post("/live-guard/screen-check", json={"image": image}).status_code, 403)


if __name__ == "__main__":
    unittest.main()


class LiveTranscribe(LiveGuardRecordingApi):
    def test_server_text_and_fallback(self):
        from app.services import transcription_service as ts

        wav = b"RIFF" + b"\0" * 4000
        with mock.patch.object(ts, "_best_transcript", lambda *a, **k: "What is a primary key in SQL?") as m:
            r = self.client.post("/live-guard/transcribe?who=interviewer", content=wav).json()
        self.assertEqual(r["text"], "What is a primary key in SQL?")
        self.assertFalse(r["fallback"])

        def boom(*a, **k):
            raise RuntimeError("no network")

        with mock.patch.object(ts, "_best_transcript", boom):
            r = self.client.post("/live-guard/transcribe?who=candidate", content=wav).json()
        self.assertEqual(r["text"], "")
        self.user = self.cand
        self.assertEqual(self.client.post("/live-guard/transcribe", content=wav).status_code, 403)

    def test_budget_is_passed(self):
        from app.services import transcription_service as ts

        seen = {}

        def fake(*a, **k):
            seen.update(k)
            return "ok text"

        with mock.patch.object(ts, "_best_transcript", fake):
            self.client.post("/live-guard/transcribe", content=b"RIFF" + b"\0" * 4000)
        self.assertEqual(seen.get("budget_s"), recording_api.LG_STT_BUDGET_S)
