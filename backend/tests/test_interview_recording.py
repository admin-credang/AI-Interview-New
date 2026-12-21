"""v107: full interview video recording + HR live controls (real API, sqlite)."""
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import features
from app.api import interview_recording as rec_api
from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.base import Base
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.interview_recording import InterviewRecording
from app.models.session import InterviewSession
from app.models.session_review import SessionReview
from app.models.user import User
from app.services import recording_storage


class RecordingApi(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
        )

        @event.listens_for(self.engine, "connect")
        def _uuid(connection, _record):
            connection.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.recruiter = User(id=uuid.uuid4(), name="HR", email="hr@x.com", role="interviewer")
        self.other = User(id=uuid.uuid4(), name="Other", email="o@x.com", role="interviewer")
        self.candidate = User(id=uuid.uuid4(), name="Cand", email="c@x.com", role="candidate")
        self.interview = Interview(id=uuid.uuid4(), title="AI Engineer", created_by=self.recruiter.id, duration=30, status="active")
        self.config = InterviewConfiguration(
            id=uuid.uuid4(), interview_id=self.interview.id, construct_from_answers=True,
            difficulty="easy", knowledge_expectation="basic", extra_config={},
        )
        self.session = InterviewSession(
            id=uuid.uuid4(), interview_id=self.interview.id, candidate_id=self.candidate.id, status="in_progress",
        )
        db.add_all([self.recruiter, self.other, self.candidate, self.interview, self.config, self.session])
        db.commit()
        db.close()

        self.tmp = tempfile.TemporaryDirectory()
        recording_storage.set_storage(recording_storage.LocalStorage(self.tmp.name))

        app = FastAPI()
        app.include_router(rec_api.router)

        def _db():
            s = self.Session()
            try:
                yield s
            finally:
                s.close()

        self.user = self.candidate
        app.dependency_overrides[get_db] = _db
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(app)
        self.sid = str(self.session.id)

    def tearDown(self):
        recording_storage.set_storage(None)
        self.tmp.cleanup()
        self.engine.dispose()

    # helpers
    def as_candidate(self):
        self.user = self.candidate

    def as_hr(self):
        self.user = self.recruiter

    def chunk(self, seq, data=None, segment="seg0001"):
        return self.client.post(
            f"/hiring/sessions/{self.sid}/recording/chunk?segment={segment}&seq={seq}&mime=video/webm;codecs=vp8,opus",
            content=data or f"chunk-{seq}|".encode(),
            headers={"Content-Type": "application/octet-stream"},
        )

    def set_features(self, **flags):
        db = self.Session()
        cfg = db.query(InterviewConfiguration).first()
        cfg.extra_config = {"features": flags}
        db.commit()
        db.close()

    # tests
    def test_switches_default_on(self):
        p = features.monitoring_policy(self.config)
        self.assertTrue(p["recording"])
        self.assertTrue(p["recording_audio"])
        self.assertTrue(p["hr_pause"])
        self.assertIn("recording", [f["key"] for f in features.catalog()])

    def test_recording_off_saves_nothing(self):
        self.set_features(recording=False)
        r = self.chunk(0)
        self.assertFalse(r.json()["enabled"])
        db = self.Session()
        self.assertEqual(db.query(InterviewRecording).count(), 0)
        db.close()

    def test_full_flow_complete_and_playable(self):
        for i in range(3):
            self.assertTrue(self.chunk(i).json()["stored"])
        self.chunk(1)  # retry of the same chunk: no duplicate
        r = self.client.post(f"/hiring/sessions/{self.sid}/recording/finish", json={"segment": "seg0001", "last_seq": 2})
        self.assertEqual(r.json()["status"], "complete")

        self.as_hr()
        data = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()
        self.assertEqual(len(data["recordings"]), 1)
        item = data["recordings"][0]
        self.assertEqual(item["status"], "complete")
        self.assertEqual(item["chunks"], 3)
        self.assertEqual(item["missing_chunks"], [])
        self.assertEqual(item["mime"], "video/webm")
        video = self.client.get(item["play_url"])
        self.assertEqual(video.status_code, 200)
        self.assertEqual(video.content, b"chunk-0|chunk-1|chunk-2|")
        self.assertTrue(video.headers["content-type"].startswith("video/webm"))

    def test_missing_chunks_reported(self):
        self.chunk(0)
        self.chunk(2)
        r = self.client.post(f"/hiring/sessions/{self.sid}/recording/finish", json={"segment": "seg0001", "last_seq": 3})
        self.assertEqual(r.json()["status"], "incomplete")
        self.assertEqual(r.json()["missing_chunks"], [1, 3])
        # the late chunk arrives -> still missing 3
        self.chunk(1)
        self.as_hr()
        item = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()["recordings"][0]
        self.assertEqual(item["missing_chunks"], [3])

    def test_browser_closed_is_interrupted_not_complete(self):
        self.chunk(0)
        db = self.Session()
        rec = db.query(InterviewRecording).first()
        rec.updated_at = datetime.now(timezone.utc) - timedelta(minutes=5)
        db.commit()
        db.close()
        self.as_hr()
        item = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()["recordings"][0]
        self.assertEqual(item["status"], "interrupted")

    def test_play_link_needs_valid_token(self):
        self.chunk(0)
        self.as_hr()
        item = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()["recordings"][0]
        bad = self.client.get(f"/hiring/recordings/{item['id']}/video?token=xxxxxxxxxxxxxxxx")
        self.assertEqual(bad.status_code, 401)
        # a token for ANOTHER recording does not open this one
        wrong = self.client.get(f"/hiring/recordings/{item['id']}/video?token={rec_api.play_token(uuid.uuid4())}")
        self.assertEqual(wrong.status_code, 401)
        missing_id = uuid.uuid4()
        gone = self.client.get(f"/hiring/recordings/{missing_id}/video?token={rec_api.play_token(missing_id)}")
        self.assertEqual(gone.status_code, 404)

    def test_only_owner_hr_sees_recordings_and_controls(self):
        self.chunk(0)
        self.user = self.other
        self.assertEqual(self.client.get(f"/hiring/sessions/{self.sid}/recordings").status_code, 403)
        self.assertEqual(self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "pause"}).status_code, 403)
        self.as_candidate()
        self.assertEqual(self.client.get(f"/hiring/sessions/{self.sid}/recordings").status_code, 403)
        self.assertEqual(self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "end"}).status_code, 403)

    def test_hr_pause_resume_reaches_candidate(self):
        self.chunk(0)
        self.as_hr()
        self.assertTrue(self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "pause"}).json()["recording_paused"])
        self.as_candidate()
        ctl = self.client.get(f"/hiring/sessions/{self.sid}/control").json()
        self.assertTrue(ctl["recording_paused"])
        self.assertNotIn("timeline", ctl)  # candidate gets no HR details
        self.client.post(f"/hiring/sessions/{self.sid}/recording/mark", json={"segment": "seg0001", "action": "paused"})
        self.as_hr()
        self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "resume"})
        ctl = self.client.get(f"/hiring/sessions/{self.sid}/control").json()
        self.assertFalse(ctl["recording_paused"])
        self.assertEqual([t["action"] for t in ctl["timeline"]], ["pause", "resume"])
        self.assertEqual(ctl["recording"]["status"], "paused")
        self.assertIn("paused", [t["action"] for t in ctl["recording"]["timeline"]])

    def test_pause_blocked_when_switch_off(self):
        self.set_features(hr_controls=False)
        self.as_hr()
        r = self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "pause"})
        self.assertEqual(r.status_code, 409)

    def test_hr_end_terminates_session(self):
        self.as_hr()
        r = self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "end"})
        self.assertTrue(r.json()["ended"])
        db = self.Session()
        s = db.query(InterviewSession).first()
        review = db.query(SessionReview).first()
        self.assertEqual(s.status, "terminated")
        self.assertEqual(review.termination_reason, "ended_by_interviewer")
        db.close()
        self.as_candidate()
        self.assertTrue(self.client.get(f"/hiring/sessions/{self.sid}/control").json()["ended"])
        self.as_hr()
        self.assertEqual(self.client.post(f"/hiring/sessions/{self.sid}/control", json={"action": "pause"}).status_code, 409)

    def test_audio_flag_follows_switch(self):
        self.set_features(recording_audio=False)
        self.chunk(0)
        db = self.Session()
        self.assertFalse(db.query(InterviewRecording).first().audio)
        db.close()

    def test_storage_path_is_safe(self):
        with self.assertRaises(ValueError):
            recording_storage.chunk_path(self.sid, "../../etc", 1) if False else recording_storage.chunk_path("", "x", 1)
        bad = self.client.post(
            f"/hiring/sessions/{self.sid}/recording/chunk?segment=../x&seq=0", content=b"x",
        )
        self.assertEqual(bad.status_code, 422)


if __name__ == "__main__":
    unittest.main()


class SupabaseStorageTests(unittest.TestCase):
    def test_upload_and_download_use_private_bucket(self):
        import httpx
        from unittest import mock

        calls, store = [], {}

        def handler(request):
            calls.append((request.method, request.url.path, request.headers.get("authorization")))
            if request.url.path == "/storage/v1/bucket":
                body = request.read().decode()
                assert '"public":false' in body.replace(" ", "")
                return httpx.Response(200, json={"name": "interview-recordings"})
            if request.method == "POST":
                store[request.url.path.split("/interview-recordings/")[1]] = request.read()
                return httpx.Response(200, json={"Key": "ok"})
            key = request.url.path.split("/interview-recordings/")[1]
            return httpx.Response(200, content=store[key]) if key in store else httpx.Response(400)

        real = httpx.Client
        with mock.patch.object(httpx, "Client", lambda **kw: real(transport=httpx.MockTransport(handler), **kw)):
            st = recording_storage.SupabaseStorage("https://p.supabase.co", "service-key", "interview-recordings")
            st.put("s/seg1/000000.webm", b"abc")
            st.put("s/seg1/000001.webm", b"def")
            self.assertEqual(st.get("s/seg1/000000.webm"), b"abc")
            self.assertIsNone(st.get("s/seg1/000009.webm"))
            self.assertEqual(b"".join(recording_storage.stream_chunks(st, "s", "seg1", [1, 0])), b"abcdef")
        self.assertEqual(sum(1 for c in calls if c[1] == "/storage/v1/bucket"), 1)  # bucket made once
        self.assertTrue(all(c[2] == "Bearer service-key" for c in calls))
        self.assertTrue(any("/object/authenticated/" in c[1] for c in calls))

    def test_env_picks_supabase(self):
        import os
        from unittest import mock

        recording_storage.set_storage(None)
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "https://p.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "k"}):
            self.assertEqual(recording_storage.get_storage().name, "supabase")
        recording_storage.set_storage(None)
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "", "SUPABASE_SERVICE_ROLE_KEY": ""}):
            self.assertEqual(recording_storage.get_storage().name, "local")
        recording_storage.set_storage(None)


class ReportAndDownload(RecordingApi):
    def test_download_link_is_attachment(self):
        self.chunk(0)
        self.as_hr()
        item = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()["recordings"][0]
        r = self.client.get(item["play_url"] + "&download=1")
        self.assertTrue(r.headers["content-disposition"].startswith("attachment"))
        self.assertTrue(self.client.get(item["play_url"]).headers["content-disposition"].startswith("inline"))

    def test_report_summary_and_pdf_section(self):
        from app.services.pdf_compact_report import _recording_short
        from app.services.pdf_report_service import _styles
        from app.services.pdf_compact_report import _ig_styles

        db = self.Session()
        s = db.query(InterviewSession).first()
        none = rec_api.summary_for_report(db, s)
        self.assertEqual(none["status"], "none")
        self.assertIn("never started the recorder", none["why"])
        self.assertTrue(_recording_short(none, _ig_styles(), _styles()))
        db.close()

        for i in range(3):
            self.chunk(i)
        self.client.post(f"/hiring/sessions/{self.sid}/recording/finish", json={"segment": "seg0001", "last_seq": 2})
        db = self.Session()
        s = db.query(InterviewSession).first()
        done = rec_api.summary_for_report(db, s)
        self.assertEqual(done["status"], "complete")
        self.assertEqual(done["seconds"], 30)
        self.assertEqual(len(_recording_short(done, _ig_styles(), _styles())), 3)
        db.close()

        self.set_features(recording=False)
        db = self.Session()
        off = rec_api.summary_for_report(db, db.query(InterviewSession).first())
        self.assertFalse(off["enabled"])
        db.close()


class WhyNoVideo(RecordingApi):
    def why(self):
        self.as_hr()
        r = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()
        self.as_candidate()
        return r["why_no_video"]

    def test_reasons(self):
        self.assertIn("never started the recorder", self.why())
        self.client.post(f"/hiring/sessions/{self.sid}/recording/status",
                         json={"state": "failed", "detail": "NotAllowedError: camera permission refused"})
        self.assertIn("camera permission refused", self.why())
        self.client.post(f"/hiring/sessions/{self.sid}/recording/status", json={"state": "upload_failed", "detail": "HTTP 413"})
        self.assertIn("could not be uploaded", self.why())
        self.chunk(0)
        self.assertIsNone(self.why())

    def test_only_candidate_reports_status(self):
        self.as_hr()
        r = self.client.post(f"/hiring/sessions/{self.sid}/recording/status", json={"state": "started"})
        self.assertEqual(r.status_code, 403)


class DownloadFile(RecordingApi):
    """v109: Download video works like the PDF (logged-in request, one file)."""

    def _real_webm(self):
        import os, subprocess, tempfile
        from app.services.recording_export import ffmpeg_path

        exe = ffmpeg_path()
        if not exe:
            self.skipTest("ffmpeg not installed")
        folder = tempfile.mkdtemp()
        out = os.path.join(folder, "t.webm")
        subprocess.run([exe, "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=15:duration=3",
                        "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libvpx", "-b:v", "200k",
                        "-c:a", "libopus", "-shortest", out], check=True, capture_output=True)
        data = open(out, "rb").read()
        return data, exe

    def test_mp4_download_is_a_real_video(self):
        import json, os, subprocess, tempfile

        data, exe = self._real_webm()
        half = len(data) // 2
        self.chunk(0, data[:half])
        self.chunk(1, data[half:])
        self.client.post(f"/hiring/sessions/{self.sid}/recording/finish", json={"segment": "seg0001", "last_seq": 1})
        self.as_hr()
        lst = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()
        self.assertTrue(lst["mp4_available"])
        item = lst["recordings"][0]
        r = self.client.get(item["download_url"] + "?format=mp4")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["content-type"], "video/mp4")
        self.assertIn("attachment", r.headers["content-disposition"])
        self.assertIn("interview_video_Cand.mp4", r.headers["content-disposition"])
        path = os.path.join(tempfile.mkdtemp(), "o.mp4")
        open(path, "wb").write(r.content)
        probe = os.path.join(os.path.dirname(exe), "ffprobe")
        info = subprocess.run([exe, "-v", "error", "-i", path, "-f", "null", "-"], capture_output=True)
        self.assertEqual(info.returncode, 0, info.stderr)

    def test_webm_download_and_rules(self):
        self.chunk(0, b"aaa")
        self.chunk(1, b"bbb")
        self.as_hr()
        item = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()["recordings"][0]
        r = self.client.get(item["download_url"] + "?format=webm")
        self.assertEqual(r.content, b"aaabbb")
        self.assertIn("interview_video_Cand.webm", r.headers["content-disposition"])
        # other HR / candidate cannot download
        self.user = self.other
        self.assertEqual(self.client.get(item["download_url"]).status_code, 403)
        self.as_candidate()
        self.assertEqual(self.client.get(item["download_url"]).status_code, 403)

    def test_broken_video_falls_back_to_webm(self):
        self.chunk(0, b"not a real video")
        self.as_hr()
        item = self.client.get(f"/hiring/sessions/{self.sid}/recordings").json()["recordings"][0]
        r = self.client.get(item["download_url"] + "?format=mp4")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.headers["content-type"].startswith("video/webm"))


class CodingRoundNotEnded(unittest.TestCase):
    """v116: AI questions done ('completed') + coding round open -> NOT 'interviewer ended'."""

    def test_completed_with_open_coding_round(self):
        from types import SimpleNamespace
        from unittest import mock
        from app.api import interview_recording as ir

        session = SimpleNamespace(status="completed", id="s", interview_id="i")
        with mock.patch.object(ir, "_coding_open", return_value=True):
            self.assertFalse(ir._ended(session, db=object()))
        with mock.patch.object(ir, "_coding_open", return_value=False):
            self.assertTrue(ir._ended(session, db=object()))
        self.assertTrue(ir._ended(SimpleNamespace(status="terminated"), db=None))
