"""v123: TalentFlow AI backend (candidate lifecycle)."""
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.base import Base
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.report import Report
from app.models.session import InterviewSession
from app.models.user import User
from app.talentflow import api as tf

ROUNDS = [{"id": "acme-screen", "label": "Resume screening", "kind": "ai", "passMark": 65, "remind": False},
          {"id": "acme-video", "label": "AI video interview", "kind": "aiVideo", "passMark": 65},
          {"id": "acme-hr", "label": "HR round", "kind": "human"}]


class TalentFlow(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _u(c, _r):
            c.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        import app.live_guard.models  # noqa
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.hr = User(id=uuid.uuid4(), name="Riya", email="riya@x.com", role="interviewer")
        self.other = User(id=uuid.uuid4(), name="Other", email="o@x.com", role="interviewer")
        self.cand_user = User(id=uuid.uuid4(), name="Priya", email="priya@real.com", role="candidate")
        self.iv = Interview(id=uuid.uuid4(), title="Frontend AI interview", created_by=self.hr.id, duration=30, status="active")
        db.add_all([self.hr, self.other, self.cand_user, self.iv,
                    InterviewConfiguration(id=uuid.uuid4(), interview_id=self.iv.id, construct_from_answers=True,
                                           difficulty="easy", knowledge_expectation="basic", extra_config={})])
        db.commit()
        db.close()
        app = FastAPI()
        app.include_router(tf.router)

        def _db():
            d = self.Session()
            try:
                yield d
            finally:
                d.close()
        app.dependency_overrides[get_db] = _db
        self.user = self.hr
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.c = TestClient(app)
        self.mails = []
        p = mock.patch("app.services.email_service.send_email",
                       lambda to, subject, body, **k: (self.mails.append((to, subject)) or True, "ok"))
        p.start()
        self.addCleanup(p.stop)

    def seed(self):
        sample = {"id": "s1", "name": "Sample Person", "email": "sample.person@mail.com", "role": "Frontend Engineer",
                  "clientId": "acme", "stageId": "applied", "status": "active", "history": []}
        r = self.c.post("/talentflow/seed", json={"clients": [{"id": "acme", "name": "Acme", "rounds": ROUNDS}], "candidates": [sample]})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def real(self, cid="c1", email="priya@real.com"):
        r = self.c.post("/talentflow/candidates", json={"id": cid, "name": "Priya Raman", "email": email, "phone": "+91 9876543210",
                                                     "role": "Frontend Engineer", "clientId": "acme", "stageId": "applied",
                                                     "status": "active", "history": [], "sample": True})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_bootstrap_seed_once_and_owner_only(self):
        self.assertEqual(self.c.get("/talentflow/bootstrap").json()["clients"], [])
        self.assertTrue(self.seed()["seeded"])
        self.assertFalse(self.seed()["seeded"])  # only when empty
        b = self.c.get("/talentflow/bootstrap").json()
        self.assertEqual(len(b["clients"]), 1)
        self.assertTrue(b["candidates"][0]["sample"])
        self.user = self.other  # another recruiter sees nothing of it
        self.assertEqual(self.c.get("/talentflow/bootstrap").json()["candidates"], [])
        self.assertEqual(self.c.put("/talentflow/clients/acme/rounds", json={"rounds": []}).status_code, 404)

    def test_candidates_role_required(self):
        self.user = self.cand_user
        self.assertEqual(self.c.get("/talentflow/bootstrap").status_code, 403)

    def test_rounds_validation(self):
        self.seed()
        bad = [{"id": "x", "label": "Offer", "kind": "human"}]
        self.assertEqual(self.c.put("/talentflow/clients/acme/rounds", json={"rounds": bad}).status_code, 400)
        dup = [{"id": "a", "label": "Tech", "kind": "human"}, {"id": "b", "label": "tech", "kind": "human"}]
        self.assertEqual(self.c.put("/talentflow/clients/acme/rounds", json={"rounds": dup}).status_code, 400)
        nomark = [{"id": "a", "label": "Test", "kind": "ai"}]
        self.assertEqual(self.c.put("/talentflow/clients/acme/rounds", json={"rounds": nomark}).status_code, 400)
        ok = self.c.put("/talentflow/clients/acme/rounds", json={"rounds": ROUNDS[:2]})
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(len(self.c.get("/talentflow/bootstrap").json()["clients"][0]["rounds"]), 2)

    def test_real_candidate_gets_real_email_sample_never(self):
        self.seed()
        cand = self.real()
        self.assertFalse(cand["sample"])  # the screen can't fake the flag
        r = self.c.post("/talentflow/candidates/c1/messages", json={"channels": ["email", "whatsapp"], "title": "Hello", "body": "Hi Priya"}).json()
        self.assertEqual(r["delivery"]["email"], "sent")
        self.assertEqual(r["delivery"]["whatsapp"], "not connected")
        self.assertEqual(self.mails, [("priya@real.com", "Hello")])
        r = self.c.post("/talentflow/candidates/s1/messages", json={"channels": ["email"], "title": "Hello", "body": "Hi"}).json()
        self.assertIn("sample", r["delivery"]["email"])
        self.assertEqual(len(self.mails), 1)
        # automatic round update
        n = self.c.post("/talentflow/notifications", json={"candidateId": "c1", "title": "Next step", "body": "You moved",
                                                          "channels": ["email"], "round": "acme-screen"}).json()
        self.assertEqual(n["delivery"]["email"], "sent")
        comm = self.c.get("/talentflow/candidates/c1/communications?round=acme-screen").json()["messages"]
        self.assertEqual(len(comm), 1)
        self.assertEqual(comm[0]["type"], "automatic")
        self.assertEqual(comm[0]["email"]["to"], "priya@real.com")
        b = self.c.get("/talentflow/bootstrap").json()
        self.assertEqual(len(b["notifications"]), 3)

    def test_sync_keeps_sample_flag_and_ai_link(self):
        self.seed()
        r = self.c.put("/talentflow/candidates/s1", json={"id": "s1", "name": "Sample Person", "email": "sample.person@mail.com",
                                                          "stageId": "acme-screen", "status": "active", "sample": False})
        self.assertTrue(r.json()["sample"])
        self.assertEqual(self.c.delete("/talentflow/sample").json()["removed"], 1)
        self.assertEqual(self.c.get("/talentflow/bootstrap").json()["candidates"], [])

    def test_meeting_needs_google_or_link(self):
        self.seed()
        self.real()
        day = (datetime.now(timezone.utc) + timedelta(days=2)).strftime("%Y-%m-%d")
        m = {"platform": "gmeet", "date": day, "time": "11:00", "duration": 45, "interviewers": ["anil@acme.com"]}
        r = self.c.post("/talentflow/candidates/c1/meeting", json=m)
        self.assertEqual(r.status_code, 400)
        self.assertIn("Connect your Google account", r.json()["detail"])
        r = self.c.post("/talentflow/candidates/c1/meeting", json={**m, "link": "https://meet.google.com/abc-defg-hij"}).json()
        self.assertEqual(r["link"], "https://meet.google.com/abc-defg-hij")
        r = self.c.post("/talentflow/candidates/s1/meeting", json=m).json()
        self.assertIn("demo", r["created"])
        past = {**m, "date": "2020-01-01"}
        self.assertEqual(self.c.post("/talentflow/candidates/c1/meeting", json={**past, "link": "https://x.y"}).status_code, 400)

    def test_real_ai_interview_invite_and_score(self):
        self.seed()
        self.real()
        lst = self.c.get("/talentflow/ai/interviews").json()["interviews"]
        self.assertEqual([i["title"] for i in lst], ["Frontend AI interview"])
        self.assertEqual(self.c.post("/talentflow/candidates/s1/ai-interview", json={"interview_id": str(self.iv.id)}).status_code, 400)
        r = self.c.post("/talentflow/candidates/c1/ai-interview", json={"interview_id": str(self.iv.id), "send_email": False})
        self.assertEqual(r.status_code, 200, r.text)
        info = r.json()
        self.assertTrue(info["code"] and info["link"])
        self.assertEqual(self.c.get("/talentflow/candidates/c1/ai-interview").json()["state"], "invited")
        # the candidate finishes the interview
        db = self.Session()
        s = InterviewSession(id=uuid.uuid4(), interview_id=self.iv.id, candidate_id=self.cand_user.id, status="completed",
                             started_at=datetime.now(timezone.utc))
        db.add(s)
        db.add(Report(id=uuid.uuid4(), session_id=s.id, overall_score=78.4))
        db.commit()
        db.close()
        st = self.c.get("/talentflow/candidates/c1/ai-interview").json()
        self.assertEqual((st["state"], st["score"]), ("completed", 78))
        self.assertTrue(st["report_url"].endswith(str(s.id)))
        # another recruiter can't use my interview
        self.user = self.other
        self.assertEqual(self.c.get("/talentflow/candidates/c1/ai-interview").status_code, 404)

    def test_reminder_settings_and_log(self):
        self.assertEqual(self.c.put("/talentflow/reminders/settings", json={"enabled": "yes"}).status_code, 400)
        self.c.put("/talentflow/reminders/settings", json={"enabled": True, "types": {}})
        self.c.post("/talentflow/reminders/log", json={"key": "a", "sentAt": "2026-12-01T00:00:00Z"})
        b = self.c.get("/talentflow/bootstrap").json()
        self.assertTrue(b["reminderSettings"]["enabled"])
        self.assertEqual(b["reminderLog"][0]["key"], "a")


if __name__ == "__main__":
    unittest.main()
