"""v118: full answers from the interview video + full coding report in the PDF."""
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.services import full_transcript as ft

T0 = datetime(2026, 12, 17, 8, 45, 0, tzinfo=timezone.utc)


class Clock(unittest.TestCase):
    def test_no_pause(self):
        rec = SimpleNamespace(started_at=T0, timeline=[{"action": "started", "at": T0.isoformat()}])
        self.assertEqual(ft._clock(rec, 30), T0 + timedelta(seconds=30))

    def test_pause_moves_clock(self):
        rec = SimpleNamespace(started_at=T0, timeline=[
            {"action": "paused", "at": (T0 + timedelta(seconds=60)).isoformat()},
            {"action": "resumed", "at": (T0 + timedelta(seconds=100)).isoformat()},
        ])
        self.assertEqual(ft._clock(rec, 50), T0 + timedelta(seconds=50))     # before the pause
        self.assertEqual(ft._clock(rec, 70), T0 + timedelta(seconds=110))    # 10 s after resume


class Build(unittest.TestCase):
    def setUp(self):
        from app.models.base import Base
        import app.models  # noqa
        import app.models.interview_configuration  # noqa
        import app.models.interview_recording  # noqa
        from app.models.answer import Answer
        from app.models.interview import Interview
        from app.models.interview_recording import InterviewRecording
        from app.models.question import Question
        from app.models.session import InterviewSession
        from app.models.user import User

        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _uuid(c, _r):
            c.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        hr = User(id=uuid.uuid4(), name="H", email="h@x", role="interviewer")
        cand = User(id=uuid.uuid4(), name="C", email="c@x", role="candidate")
        iv = Interview(id=uuid.uuid4(), title="T", created_by=hr.id, duration=30, status="active")
        s = InterviewSession(id=uuid.uuid4(), interview_id=iv.id, candidate_id=cand.id, status="completed")
        self.q1 = Question(id=uuid.uuid4(), session_id=s.id, question="Intro?", category="x", difficulty="easy", type="x", question_order=1)
        self.q2 = Question(id=uuid.uuid4(), session_id=s.id, question="Steps?", category="x", difficulty="easy", type="x", question_order=2)
        db.add_all([hr, cand, iv, s, self.q1, self.q2])
        db.add(Answer(id=uuid.uuid4(), session_id=s.id, question_id=self.q1.id, answer_text="my name is",
                      answered_at=T0 + timedelta(seconds=40)))
        db.add(Answer(id=uuid.uuid4(), session_id=s.id, question_id=self.q2.id, answer_text="Then of these steps.",
                      answered_at=T0 + timedelta(seconds=100)))
        db.add(InterviewRecording(id=uuid.uuid4(), session_id=s.id, segment="seg1", status="complete", storage="local",
                                  mime="video/webm", audio=True, chunks=[0, 1], bytes=10, timeline=[],
                                  started_at=T0))
        db.commit()
        self.sid, self.hr = s.id, hr
        db.close()
        ft.session_factory = self.Session
        ft.run_inline = True
        ft.make_pieces = lambda storage, rec, folder: ["piece0.mp3"]
        ft.transcribe_piece = lambda path, prompt: [
            {"start": 5, "end": 20, "text": "my name is Baki Lakshmi I have a background in computer science"},
            {"start": 43, "end": 50, "text": "and I worked on machine learning projects"},   # right after submit -> Q1
            {"start": 60, "end": 95, "text": "first I clean the data then I handle missing values"},
            {"start": 98, "end": 103, "text": "then of these steps I scale the features"},
            {"start": 140, "end": 150, "text": "thank you"},                                   # after the last answer
        ]

    def tearDown(self):
        ft.session_factory = ft.make_pieces = ft.transcribe_piece = None
        ft.run_inline = False
        self.engine.dispose()

    def test_build_puts_speech_under_questions(self):
        db = self.Session()
        row = ft.build(db, self.sid)
        self.assertEqual(row.status, "ready")
        q1 = row.by_question[str(self.q1.id)]
        q2 = row.by_question[str(self.q2.id)]
        self.assertIn("Baki Lakshmi", q1)
        self.assertIn("machine learning projects", q1)      # speech after the cut still belongs to Q1
        self.assertIn("missing values", q2)
        self.assertIn("scale the features", q2)
        self.assertNotIn("thank you", q1 + q2)
        db.close()

    def test_no_recording(self):
        from app.models.interview_recording import InterviewRecording
        db = self.Session()
        db.query(InterviewRecording).delete()
        db.commit()
        row = ft.build(db, self.sid)
        self.assertEqual(row.status, "failed")
        self.assertIn("No interview video", row.note)
        db.close()

    def test_transcribe_error_is_reported(self):
        def boom(path, prompt):
            raise RuntimeError("rate limit")
        ft.transcribe_piece = boom
        db = self.Session()
        row = ft.build(db, self.sid)
        self.assertEqual(row.status, "failed")
        self.assertIn("rate limit", row.note)
        db.close()

    def test_hr_endpoint(self):
        from app.api import interview_recording as ir
        from app.api.auth.auth import get_current_user
        from app.database import get_db
        app = FastAPI()
        app.include_router(ir.router)

        def _db():
            s = self.Session()
            try:
                yield s
            finally:
                s.close()
        app.dependency_overrides[get_db] = _db
        app.dependency_overrides[get_current_user] = lambda: self.hr
        app.dependency_overrides[ir.get_current_user] = lambda: self.hr
        c = TestClient(app)
        self.assertIsNone(c.get(f"/hiring/sessions/{self.sid}/full-transcript").json()["full_transcript"])
        r = c.post(f"/hiring/sessions/{self.sid}/full-transcript").json()
        self.assertTrue(r["started"])
        data = c.get(f"/hiring/sessions/{self.sid}/full-transcript").json()["full_transcript"]
        self.assertEqual(data["status"], "ready")
        self.assertEqual(len(data["by_question"]), 2)


class Pdf(unittest.TestCase):
    def test_full_answer_and_coding_details_render(self):
        from io import BytesIO
        from reportlab.platypus import SimpleDocTemplate
        from app.services import pdf_compact_report as pcr
        from app.services.pdf_report_service import _styles
        s, st = pcr._ig_styles(), _styles()
        data = {"qa": [{"question_id": "q1", "order": 1, "question": "Intro?", "answer": "my name is",
                        "overall": 50, "feedback": "ok"}],
                "full_transcript": {"status": "ready", "by_question": {"q1": "my name is Baki Lakshmi and I have a background in CS"}}}
        flow = pcr._feedback_short(data, s, st)
        text = " ".join(getattr(f, "text", "") for f in flow)
        self.assertIn("Full answer (from the interview video", text)
        self.assertIn("Baki Lakshmi", text)
        coding = {"enabled": True, "score": 100, "status": "completed", "time_used_s": 80, "duration_min": 30, "runs": 1,
                  "questions": [{"title": "Remove duplicates", "difficulty": "easy", "description": "Read rows <and> print unique",
                                 "time_limit": 2, "language": "python", "language_label": "Python 3.14", "passed": 2, "total": 2,
                                 "score": 100, "status": "accepted", "submitted_at": "2026-12-17T08:58:58+00:00",
                                 "history": [{"at": "2026-12-17T08:57:00+00:00", "language": "Python 3.14", "verdict": "wrong_answer", "passed": 1, "total": 2, "auto": False},
                                             {"at": "2026-12-17T08:58:58+00:00", "language": "Python 3.14", "verdict": "accepted", "passed": 2, "total": 2, "auto": False}],
                                 "best": {"code": "rows = input().split()\nprint(' '.join(dict.fromkeys(rows)))", "passed": 2, "total": 2, "score": 100,
                                          "result": {"tests": [{"n": 1, "hidden": False, "verdict": "accepted", "input": "a a b", "expected": "a b", "output": "a b", "time": "0.02"},
                                                               {"n": 2, "hidden": True, "verdict": "accepted"}]}}}]}
        cflow = pcr._coding_short(coding, s, st)
        ctext = " ".join(getattr(f, "text", "") for f in cflow)
        self.assertIn("Best submission", ctext)
        self.assertIn("dict.fromkeys", ctext)
        self.assertIn("All attempts", ctext)
        buf = BytesIO()
        SimpleDocTemplate(buf).build(flow + cflow)
        self.assertTrue(buf.getvalue().startswith(b"%PDF"))
