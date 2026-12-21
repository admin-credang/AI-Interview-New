"""v120: coding test sent from Live Interview Guard (coding-only interview)."""
import json
import os
import secrets
import unittest
import uuid

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth.auth import get_current_user
from app.coding import api as coding_api
from app.coding import assign
from app.coding import compiler_service as cs
from app.database import get_db
from app.live_guard import coding_link
from app.live_guard.models import LiveGuardInterview
from app.models.base import Base
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.session import InterviewSession
from app.models.user import User
from tests.test_coding_assessment import FakeCompiler, GOOD


class LiveGuardCoding(unittest.TestCase):
    def setUp(self):
        os.environ["ONLINECOMPILER_API_KEY"] = "k"
        os.environ["CODING_REMOTE_CATALOG"] = "0"
        self.fake = FakeCompiler()
        cs.set_transport(httpx.MockTransport(self.fake))
        coding_api.MIN_GAP_S = 0
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _u(c, _r):
            c.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        import app.coding.models  # noqa
        import app.live_guard.models  # noqa
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.hr = User(id=uuid.uuid4(), name="HR", email="hr@x.com", role="interviewer")
        self.cand = User(id=uuid.uuid4(), name="Kiruba", email="kiruba@x.com", role="candidate")
        self.bank_iv = Interview(id=uuid.uuid4(), title="Python dev", created_by=self.hr.id, duration=30, status="active")
        db.add_all([self.hr, self.cand, self.bank_iv,
                    InterviewConfiguration(id=uuid.uuid4(), interview_id=self.bank_iv.id, construct_from_answers=True,
                                           difficulty="easy", knowledge_expectation="basic", extra_config={})])
        self.lg = LiveGuardInterview(id=uuid.uuid4(), created_by=self.hr.id, candidate_name="Kiruba",
                                     candidate_email="Kiruba@x.com", role="Python developer", platform="meet",
                                     meeting_url="https://meet.google.com/abc-defg-hij", duration_min=45,
                                     candidate_token=secrets.token_urlsafe(24))
        db.add(self.lg)
        db.commit()
        db.close()
        app = FastAPI()
        app.include_router(coding_link.router)
        app.include_router(coding_api.router)

        def _db():
            s = self.Session()
            try:
                yield s
            finally:
                s.close()
        self.user = self.hr
        app.dependency_overrides[get_db] = _db
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.c = TestClient(app)
        assign.session_factory = self.Session
        assign.run_inline = True
        self._ask = assign.ask_ai

    def tearDown(self):
        assign.ask_ai = self._ask
        assign.session_factory = None
        assign.run_inline = False
        cs.set_transport(None)
        coding_api.MIN_GAP_S = 2.0
        self.engine.dispose()

    def add_bank_problem(self, title="Sum"):
        self.user = self.hr
        r = self.c.post(f"/coding/interviews/{self.bank_iv.id}/questions", json={
            "title": title, "description": "Add two numbers",
            "tests": [{"input": "1 2", "expected_output": "3"}, {"input": "4 4", "expected_output": "8", "hidden": True}]})
        self.assertEqual(r.status_code, 200, r.text)

    def send(self, **body):
        self.user = self.hr
        return self.c.post(f"/live-guard/interviews/{self.lg.id}/coding-test",
                           json={"send_email": False, "duration_min": 20, "languages": ["python"], **body})

    def candidate_session(self, interview_id):
        db = self.Session()
        s = InterviewSession(id=uuid.uuid4(), interview_id=uuid.UUID(interview_id), candidate_id=self.cand.id, status="in_progress")
        db.add(s)
        db.commit()
        db.close()
        return str(s.id)

    def test_sources_and_needs_problems(self):
        self.add_bank_problem()
        src = self.c.get("/live-guard/coding/sources").json()["sources"]
        self.assertEqual([x["title"] for x in src], ["Python dev"])
        self.assertEqual(self.send(question_mode="fixed").status_code, 400)  # no problems chosen

    def test_full_flow(self):
        self.add_bank_problem()
        r = self.send(question_mode="ai_pick", source_interview_id=str(self.bank_iv.id),
                      transcript="Interviewer: tell me about Python. Candidate: I use pandas and Django")
        self.assertEqual(r.status_code, 200, r.text)
        data = r.json()
        self.assertIn("/invite/", data["link"])
        self.assertEqual(data["mode"], "fixed")       # only 1 problem -> nothing for AI to choose
        iid = data["interview_id"]
        # sources do not list the hidden coding-only interview
        self.assertEqual(len(self.c.get("/live-guard/coding/sources").json()["sources"]), 1)
        st = self.c.get(f"/live-guard/interviews/{self.lg.id}/coding-test").json()
        self.assertEqual(st["state"], "invited")
        # candidate: session in progress -> coding round at once (no AI questions)
        sid = self.candidate_session(iid)
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{sid}").json()
        self.assertTrue(view["enabled"])
        self.assertTrue(view["coding_only"])
        self.assertTrue(view["ai_done"])
        self.assertEqual(view["questions"][0]["title"], "Sum")
        q = self.c.post(f"/coding/sessions/{sid}/start").json()["questions"][0]
        self.c.put(f"/coding/sessions/{sid}/draft", json={"question_id": q["id"], "language": "python", "code": "print(3)  # typing"})
        # HR sees the code live
        self.user = self.hr
        st = self.c.get(f"/live-guard/interviews/{self.lg.id}/coding-test").json()
        self.assertEqual(st["state"], "coding")
        self.assertIn("typing", st["problems"][0]["code"])
        self.assertGreater(st["remaining_s"], 1000)
        # candidate submits + finishes -> the session is completed
        self.user = self.cand
        self.c.post(f"/coding/sessions/{sid}/submit", json={"question_id": q["id"], "language": "python", "code": GOOD})
        self.c.post(f"/coding/sessions/{sid}/finish", json={})
        db = self.Session()
        self.assertEqual(db.query(InterviewSession).filter_by(id=uuid.UUID(sid)).first().status, "completed")
        db.close()
        self.user = self.hr
        st = self.c.get(f"/live-guard/interviews/{self.lg.id}/coding-test").json()
        self.assertEqual(st["state"], "finished")
        self.assertEqual(st["coding"]["score"], 100.0)
        self.assertEqual(st["problems"][0]["passed"], 2)
        self.assertIn("/dashboard/candidates/", st["report_url"])

    def test_ai_generate_uses_meeting_transcript(self):
        prompts = []

        def fake_ai(prompt):
            prompts.append(prompt)
            return {"problems": [{"title": "Pandas row counter", "difficulty": "easy",
                                  "description": "Read N lines and print how many are not empty, as one integer.",
                                  "inputs": ["a", "b", "c"], "solution_python": "print(1)"}]}
        assign.ask_ai = fake_ai
        r = self.send(question_mode="ai_generate", transcript="Candidate: I mostly clean data with pandas")
        self.assertEqual(r.status_code, 200, r.text)
        sid = self.candidate_session(r.json()["interview_id"])
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{sid}").json()
        self.assertEqual(view["questions"][0]["title"], "Pandas row counter")
        self.assertIn("clean data with pandas", prompts[0])

    def test_other_interviewer_blocked(self):
        other = User(id=uuid.uuid4(), name="O", email="o@x.com", role="interviewer")
        db = self.Session()
        db.add(other)
        db.commit()
        db.close()
        self.user = other
        r = self.c.post(f"/live-guard/interviews/{self.lg.id}/coding-test", json={"send_email": False})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(self.c.get(f"/live-guard/interviews/{self.lg.id}/coding-test").status_code, 404)


class LiveGuardCodingRealStart(LiveGuardCoding):
    """v120: the candidate opens the invitation and starts -> a session WITHOUT AI questions."""

    def test_start_session_skips_question_generation(self):
        from app.api import interviews as interviews_api
        import app.api.interviews as iv_mod
        calls = []
        for name in dir(iv_mod):
            if name.startswith("generate") and callable(getattr(iv_mod, name)):
                orig = getattr(iv_mod, name)
                setattr(self, "_orig_" + name, orig)
                setattr(iv_mod, name, (lambda n: (lambda *a, **k: calls.append(n) or (_ for _ in ()).throw(RuntimeError("AI questions must not be made"))))(name))
        try:
            self.add_bank_problem()
            data = self.send(question_mode="fixed", source_interview_id=str(self.bank_iv.id)).json()
            app = self.c.app
            app.include_router(interviews_api.router)
            from app.api.auth.dependencies import get_current_user as gcu2
            app.dependency_overrides[gcu2] = lambda: self.user
            self.user = self.cand
            r = self.c.post(f"/interviews/{data['interview_id']}/sessions",
                            json={"interview_id": data["interview_id"], "candidate_id": str(self.cand.id),
                                  "invitation_code": data["invite_code"]})
            self.assertEqual(r.status_code, 201, r.text)
            self.assertEqual(calls, [])
            sid = r.json()["id"]
            view = self.c.get(f"/coding/sessions/{sid}").json()
            self.assertTrue(view["coding_only"] and view["ai_done"])
            pend = self.c.get(f"/coding/pending?interview_id={data['interview_id']}").json()
            if pend.get("pending"):
                self.assertTrue(pend["coding_only"])
        finally:
            for name in dir(self):
                if name.startswith("_orig_"):
                    setattr(iv_mod, name[6:], getattr(self, name))


class LiveGuardCodingQuick(LiveGuardCoding):
    """v121: the console on the dashboard page (no ?pi) - record found / made from the e-mail."""

    def test_quick_record_then_coding_test(self):
        self.user = self.hr
        self.assertEqual(self.c.post("/live-guard/coding/quick", json={"candidate_email": "nope"}).status_code, 400)
        # an existing record for this e-mail (made just now) is reused
        a = self.c.post("/live-guard/coding/quick", json={"candidate_name": "Kiruba", "candidate_email": "KIRUBA@x.com"}).json()
        self.assertEqual(a["id"], str(self.lg.id))
        # a new e-mail -> a new record, usable for the coding test
        b = self.c.post("/live-guard/coding/quick", json={"candidate_name": "Ravi", "candidate_email": "ravi@x.com", "role": "Dev"}).json()
        self.assertNotEqual(b["id"], str(self.lg.id))
        again = self.c.post("/live-guard/coding/quick", json={"candidate_email": "ravi@x.com"}).json()
        self.assertEqual(again["id"], b["id"])
        self.add_bank_problem()
        r = self.c.post(f"/live-guard/interviews/{b['id']}/coding-test",
                        json={"send_email": False, "duration_min": 20, "languages": ["python"],
                              "question_mode": "fixed", "source_interview_id": str(self.bank_iv.id)})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.c.get(f"/live-guard/interviews/{b['id']}/coding-test").json()["state"], "invited")
        # another interviewer cannot see it
        self.user = User(id=uuid.uuid4(), name="O", email="o2@x.com", role="interviewer")
        self.assertEqual(self.c.get(f"/live-guard/interviews/{b['id']}/coding-test").status_code, 404)
