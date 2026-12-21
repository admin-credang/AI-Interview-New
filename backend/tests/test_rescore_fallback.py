"""v111: answers that only got the "AI did not respond" placeholder are scored again."""
import unittest
import uuid
from unittest import mock

from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models  # noqa: F401
from app.models.answer import Answer
from app.models.base import Base
from app.models.feedback import Feedback
from app.models.interview import Interview
from app.models.question import Question
from app.models.score import Score
from app.models.session import InterviewSession
from app.models.user import User
from app.services import background_evaluation as be
from app.services.evaluation_service import FALLBACK_FEEDBACK, fallback_evaluation


class Rescore(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _uuid(connection, _record):
            connection.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        hr = User(id=uuid.uuid4(), name="HR", email="hr@x.com", role="interviewer")
        cand = User(id=uuid.uuid4(), name="C", email="c@x.com", role="candidate")
        iv = Interview(id=uuid.uuid4(), title="T", created_by=hr.id, duration=30, status="active")
        self.s = InterviewSession(id=uuid.uuid4(), interview_id=iv.id, candidate_id=cand.id, status="completed")
        db.add_all([hr, cand, iv, self.s]); db.flush()
        self.answers = []
        for i, fb_text in enumerate([FALLBACK_FEEDBACK, "Good answer.", FALLBACK_FEEDBACK]):
            q = Question(id=uuid.uuid4(), session_id=self.s.id, question=f"Q{i}?", category="general", difficulty="easy", type="main", question_order=i)
            db.add(q); db.flush()
            a = Answer(id=uuid.uuid4(), session_id=self.s.id, question_id=q.id, answer_text=f"answer {i} with enough words here")
            db.add(a); db.flush()
            ev = fallback_evaluation(a.answer_text) if fb_text == FALLBACK_FEEDBACK else {f: 80 for f in be.SCORE_FIELDS}
            db.add(Score(answer_id=a.id, **{f: ev[f] for f in be.SCORE_FIELDS}))
            db.add(Feedback(answer_id=a.id, feedback_text=fb_text))
            self.answers.append(a)
        db.commit(); db.close()

    def test_only_fallback_answers_are_rescored(self):
        db = self.Session()
        self.assertEqual(len(be.fallback_answer_ids(db, self.s.id)), 2)
        good = {"relevance": 75, "accuracy": 70, "technical_knowledge": 72, "completeness": 68,
                "communication": 80, "overall_score": 73, "feedback_text": "Clear and correct.",
                "follow_up_required": False, "follow_up_question": None}
        with mock.patch("app.services.evaluation_service.evaluate_answer", lambda *a, **k: dict(good)), \
                mock.patch("app.services.report_service.generate_interview_report", lambda **k: None):
            res = be.rescore_fallback_answers(self.s.id, db=db)
        self.assertEqual(res, {"retried": 2, "fixed": 2, "still_failed": 0})
        scores = {s.answer_id: float(s.overall_score) for s in db.query(Score).all()}
        self.assertEqual(scores[self.answers[0].id], 73.0)
        self.assertEqual(scores[self.answers[1].id], 80.0)  # untouched
        self.assertEqual(db.query(Feedback).filter(Feedback.answer_id == self.answers[2].id).first().feedback_text, "Clear and correct.")
        db.close()

    def test_still_down_keeps_the_placeholder(self):
        db = self.Session()

        def down(*a, **k):
            raise RuntimeError("openai down")

        with mock.patch("app.services.evaluation_service.evaluate_answer", lambda *a, **k: fallback_evaluation("x", "down")), \
                mock.patch("app.services.report_service.generate_interview_report", lambda **k: None):
            res = be.rescore_fallback_answers(self.s.id, db=db)
        self.assertEqual(res["still_failed"], 2)
        self.assertEqual(db.query(Score).count(), 3)
        db.close()

    def test_schedule_is_throttled(self):
        db = self.Session()
        calls = []
        with mock.patch.object(be, "_report_pool", lambda: mock.Mock(submit=lambda *a: calls.append(a))):
            self.assertEqual(be.schedule_rescore_if_needed(db, self.s.id), 2)
            be._rescore_running.discard(str(self.s.id)); be._rescore_last[str(self.s.id)] = be.time.monotonic()
            be.schedule_rescore_if_needed(db, self.s.id)  # too soon
            be.schedule_rescore_if_needed(db, self.s.id, force=True)  # button
        self.assertEqual(len(calls), 2)
        db.close()


if __name__ == "__main__":
    unittest.main()
