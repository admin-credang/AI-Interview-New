"""v127: TalentFlow walkthrough features added to the pipeline.

Autopilot, take-home assignment, per-candidate round, structured feedback from hints,
reminders, company settings (e-mail off, careers page), portal apply / prep kit / e-sign,
messages. Runs through the REAL app (main.py, incl. the /api prefix middleware).
"""
import base64
import io
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from unittest import mock

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.base import Base
from app.models.user import User
from app.services import resume_parsing


def pdf_bytes(text):
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    y = 800
    for line in text.splitlines():
        c.drawString(40, y, line)
        y -= 16
    c.save()
    return buf.getvalue()


class Extras(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _u(c, _r):
            c.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        import app.models  # noqa
        import app.models.interview_configuration  # noqa
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.hr = User(id=uuid.uuid4(), name="Riya", email="riya@x.com", role="interviewer")
        self.cu = User(id=uuid.uuid4(), name="Arun Kumar", email="arun@example.com", role="candidate")
        self.cu2 = User(id=uuid.uuid4(), name="Divya R", email="divya@example.com", role="candidate")
        db.add_all([self.hr, self.cu, self.cu2])
        db.commit()
        db.close()
        from app.main import app

        def _db():
            d = self.Session()
            try:
                yield d
            finally:
                d.close()
        self._old = dict(app.dependency_overrides)
        app.dependency_overrides[get_db] = _db
        self.user = self.hr
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.addCleanup(lambda: (app.dependency_overrides.clear(), app.dependency_overrides.update(self._old)))
        self.c = TestClient(app)
        self.mails = []
        for target, attr, val in ((resume_parsing, "parse_ai", lambda text: None),):
            p = mock.patch.object(target, attr, val)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch("app.services.email_service.send_email",
                       lambda to, subject, body, **kw: (self.mails.append((to, subject)), (True, "ok"))[1])
        p.start()
        self.addCleanup(p.stop)

    def ok(self, r, code=200):
        self.assertEqual(r.status_code, code, r.text)
        return r.json()

    def base(self, skills=("Python", "FastAPI")):
        co = self.ok(self.c.post("/api/companies", json={"name": "Chromosis"}), 201)
        job = self.ok(self.c.post("/api/jobs", json={"company_id": co["id"], "title": "Backend Engineer", "status": "open",
                                                     "required_skills": list(skills), "description": "Build APIs\nOwn the database"}), 201)
        return co, job

    def add(self, co, job, name="Arun Kumar", email="arun@example.com", skills=("Python", "FastAPI")):
        cand = self.ok(self.c.post("/api/candidates", json={"company_id": co["id"], "name": name, "email": email,
                                                           "skills": list(skills), "experience_years": 3, "job_id": job["id"]}), 201)
        return cand, cand["applications"][0]["id"]

    def test_settings_autopilot_and_ai_interview(self):
        c = self.c
        co, job = self.base()
        s = self.ok(c.get(f"/api/recruit-settings/{co['id']}"))
        self.assertFalse(s["autopilot"])
        self.assertEqual(c.put(f"/api/recruit-settings/{co['id']}", json={"autopilot": "yes"}).status_code, 400)
        self.ok(c.put(f"/api/recruit-settings/{co['id']}", json={"autopilot": True}))
        # autopilot: a strong resume match moves to Screening by itself (no suggestion)
        cand, aid = self.add(co, job)
        self.assertEqual(self.ok(c.get(f"/api/applications/{aid}"))["current_stage"], "screening")
        # AI interview stage with autopilot: sent without approval; a pass moves on automatically
        db = self.Session()
        from app.models.interview import Interview
        iv = Interview(id=uuid.uuid4(), title="Python screen", created_by=self.hr.id, duration=30, status="active")
        db.add(iv)
        db.commit()
        st = self.ok(c.get("/api/pipeline/stages", params={"company_id": co["id"]}))["stages"]
        for x in st:
            if x["key"] == "ai_interview":
                x["automation"]["interview_id"] = str(iv.id)
        self.ok(c.put("/api/pipeline/stages", json={"company_id": co["id"], "stages": st}))
        with mock.patch("app.api.hiring.invite_candidates", lambda *a, **k: {"link": "https://app/i/X"}):
            self.ok(c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "ai_interview"}))
        self.assertFalse([x for x in self.ok(c.get("/api/ai-inbox")) if x["kind"] == "send_ai_interview"])
        from app.models.report import Report
        from app.models.session import InterviewSession
        sess = InterviewSession(id=uuid.uuid4(), interview_id=iv.id, candidate_id=self.cu.id, status="completed")
        db.add(sess)
        db.flush()
        db.add(Report(id=uuid.uuid4(), session_id=sess.id, overall_score=Decimal("75")))
        db.commit()
        r = self.ok(c.post("/api/recruit-settings/run-cycle"))
        self.assertEqual(r["ai_results"], 1)
        self.assertEqual(self.ok(c.get(f"/api/applications/{aid}"))["current_stage"], "technical")
        h = self.ok(c.get(f"/api/pipeline/applications/{aid}/history"))["moves"]
        self.assertEqual([m["actor_kind"] for m in h][-1], "ai")
        # autopilot never rejects: a weak candidate only gets a suggestion
        _, aid2 = self.add(co, job, "Divya R", "divya@example.com", skills=("Excel",))
        self.assertEqual(self.ok(c.get(f"/api/applications/{aid2}"))["current_stage"], "applied")
        self.assertTrue(any(x["kind"] == "reject" for x in self.ok(c.get("/api/ai-inbox"))))

    def test_assignment_round_extra_round_and_feedback(self):
        c = self.c
        co, job = self.base()
        st = self.ok(c.get("/api/pipeline/stages", params={"company_id": co["id"]}))["stages"]
        st.insert(3, {"name": "Take-home task", "kind": "assignment",
                      "automation": {"action": "send_assignment", "require_approval": True, "due_days": 2, "pass_score": 70,
                                     "brief": "Build a small FastAPI service with tests."}})
        st = self.ok(c.put("/api/pipeline/stages", json={"company_id": co["id"], "stages": st}))["stages"]
        cand, aid = self.add(co, job)
        self.ok(c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "take_home_task"}))
        s = next(x for x in self.ok(c.get("/api/ai-inbox")) if x["kind"] == "send_assignment")
        self.ok(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}))
        t = self.ok(c.get("/api/assignments", params={"application_id": aid}))[0]
        self.assertEqual((t["status"], t["brief"]), ("sent", "Build a small FastAPI service with tests."))
        self.assertTrue(any("assignment" in m[1].lower() for m in self.mails))
        self.assertEqual(c.post(f"/api/assignments/{t['id']}/review", json={"score": 80}).status_code, 400)  # not submitted
        # candidate submits in the portal
        self.user = self.cu
        ov = self.ok(c.get("/api/portal/overview"))
        self.assertEqual(ov["applications"][0]["assignments"][0]["title"], t["title"])
        self.assertEqual(ov["applications"][0]["prep"][0]["round"], "Take-home task")
        self.assertIn("Read the assignment brief fully", [x["label"] for x in ov["applications"][0]["prep"][0]["checklist"]])
        self.assertEqual(c.post(f"/api/portal/assignments/{t['id']}/submit", json={"link": "http://x"}).status_code, 400)
        self.ok(c.post(f"/api/portal/assignments/{t['id']}/submit",
                       json={"link": "https://github.com/arun/task", "filename": "notes.md", "content_base64": base64.b64encode(b"# notes").decode()}))
        self.user = self.hr
        self.assertEqual(c.get(f"/api/assignments/{t['id']}/file").content, b"# notes")
        self.ok(c.post(f"/api/assignments/{t['id']}/review", json={"score": 82, "note": "Clean code",
                                                                   "hints": ["Strong API design", "Weak testing of edge cases"]}))
        s = next(x for x in self.ok(c.get("/api/ai-inbox")) if x["source"] == "assignment")
        self.assertEqual(s["kind"], "advance")
        fb = self.ok(c.get("/api/round-feedback", params={"application_id": aid}))[0]
        self.assertEqual(fb["feedback"]["strengths"][0]["point"], "APIs and HTTP")
        self.assertEqual(fb["feedback"]["weaknesses"][0]["point"], "Testing")
        self.assertTrue(fb["feedback"]["study_topics"])
        # per-candidate round: added after the current stage, only for this candidate
        r = self.ok(c.post(f"/api/pipeline/applications/{aid}/rounds", json={"name": "Founder chat", "kind": "interview"}), 201)
        keys = [x["key"] for x in r["stages"]]
        self.assertEqual(keys[keys.index("take_home_task") + 1], "x_founder_chat")
        self.assertEqual(c.post(f"/api/pipeline/applications/{aid}/rounds", json={"name": "founder chat"}).status_code, 409)
        self.ok(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}))
        self.assertEqual(self.ok(c.get(f"/api/applications/{aid}"))["current_stage"], "x_founder_chat")
        b = self.ok(c.get("/api/pipeline/board", params={"job_id": job["id"]}))
        self.assertIn("x_founder_chat", [x["key"] for x in b["columns"]])
        _, aid2 = self.add(co, job, "Divya R", "divya@example.com")
        self.assertNotIn("x_founder_chat", [x["key"] for x in self.ok(c.get(f"/api/pipeline/applications/{aid2}/stages"))["stages"]])
        # structured feedback from an interviewer's hints, shared with the candidate
        sch = self.ok(c.post("/api/schedules", json={"application_id": aid, "kind": "managerial", "mode": "zoom",
                                                     "start_at": "2030-01-10T10:00:00+05:30", "meeting_link": "https://zoom.us/j/9"}), 201)
        self.assertEqual(c.post("/api/round-feedback", json={"application_id": aid, "hints": []}).status_code, 400)
        f = self.ok(c.post("/api/round-feedback", json={"application_id": aid, "schedule_id": sch["id"],
                                                         "hints": ["Good communication", "Needs improvement in system design"]}), 201)
        self.assertEqual(f["round_name"], sch["title"])
        self.assertEqual(f["feedback"]["improvements"][0]["area"], "System design")
        self.ok(c.post(f"/api/round-feedback/{f['id']}/share"))
        self.user = self.cu
        ov = self.ok(c.get("/api/portal/overview"))
        self.assertEqual(ov["applications"][0]["feedback"][0]["round_name"], sch["title"])
        self.assertNotIn("basis", ov["applications"][0]["feedback"][0]["feedback"])

    def test_reminders_settings_portal_apply_esign_message(self):
        c = self.c
        co, job = self.base()
        cand, aid = self.add(co, job)
        # reminders: Applied -> "review" for the recruiter, due 24 h after applying (pretend 2 days ago)
        rem = self.ok(c.get("/api/reminders"))
        self.assertFalse(next(x for x in rem if x["application_id"] == aid)["send_now"])
        from app.models.recruit_flow import StageMove
        db = self.Session()
        db.query(StageMove).update({"created_at": datetime.now(timezone.utc) - timedelta(days=2)})
        db.commit()
        rem = self.ok(c.get("/api/reminders"))
        r = next(x for x in rem if x["application_id"] == aid)
        self.assertEqual((r["type"], r["audience"], r["send_now"]), ("review", "recruiter", True))
        self.ok(c.post("/api/reminders/send", json={"key": r["key"]}))
        r2 = next(x for x in self.ok(c.get("/api/reminders")) if x["key"] == r["key"])
        self.assertEqual((r2["count"], r2["send_now"]), (1, False))
        # interview tomorrow -> candidate reminder; last one 1 h before the start
        self.ok(c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "technical"}))
        start = (datetime.now(timezone.utc) + timedelta(hours=20)).isoformat()
        self.ok(c.post("/api/schedules", json={"application_id": aid, "kind": "technical", "mode": "zoom", "start_at": start,
                                               "meeting_link": "https://zoom.us/j/1"}), 201)
        r = next(x for x in self.ok(c.get("/api/reminders")) if x["application_id"] == aid)
        self.assertEqual((r["type"], r["audience"], r["send_now"]), ("interview", "candidate", True))
        self.mails.clear()
        self.ok(c.post("/api/recruit-settings/run-cycle"))
        self.assertTrue(any(m[0] == "arun@example.com" and m[1].startswith("Reminder:") for m in self.mails))
        # company e-mail switch off -> portal only
        self.ok(c.put(f"/api/recruit-settings/{co['id']}", json={"notify_email": False}))
        self.mails.clear()
        r = self.ok(c.post(f"/api/candidates/{cand['id']}/message", json={"subject": "Hello", "body": "Please call me."}))
        self.assertIn("off", r["email_status"])
        self.assertFalse(self.mails)
        self.ok(c.put(f"/api/recruit-settings/{co['id']}", json={"notify_email": True}))
        r = self.ok(c.post(f"/api/candidates/{cand['id']}/message", json={"subject": "Hello", "body": "Please call me."}))
        self.assertEqual(r["email_status"], "sent")
        # careers page off -> no jobs; on -> candidate applies with a resume
        self.user = self.cu2
        self.assertEqual(self.ok(c.get("/api/portal/jobs")), [])
        self.user = self.hr
        self.ok(c.put(f"/api/recruit-settings/{co['id']}", json={"careers_page": True, "prep": {
            "about": "We build hiring tools.", "share_interviewers": True,
            "interviewers": [{"name": "Anil", "email": "anil@x.com", "designation": "Tech lead"}],
            "jobs": {job["id"]: {"qualifications": ["3+ years Python"], "info": "Hybrid in Chennai"}}}}))
        self.user = self.cu2
        jobs = self.ok(c.get("/api/portal/jobs"))
        self.assertEqual(jobs[0]["title"], "Backend Engineer")
        self.assertEqual(c.post("/api/portal/apply", json={"job_id": job["id"], "filename": "a.exe", "content_base64": base64.b64encode(b"MZ12345678").decode()}).status_code, 400)
        pdf = pdf_bytes("Divya R\ndivya@example.com\nPython developer, 2 years. Skills: Python, FastAPI, SQL")
        self.ok(c.post("/api/portal/apply", json={"job_id": job["id"], "phone": "9876543210", "filename": "divya.pdf",
                                                  "content_base64": base64.b64encode(pdf).decode()}), 201)
        ov = self.ok(c.get("/api/portal/overview"))
        a = ov["applications"][0]
        self.assertEqual(a["job_title"], "Backend Engineer")
        kit = a["prep"][0]
        self.assertEqual(kit["company"]["about"], "We build hiring tools.")
        self.assertEqual(kit["company"]["qualifications"], ["3+ years Python"])
        self.assertEqual(kit["company"]["responsibilities"], ["Build APIs", "Own the database"])
        self.assertEqual(c.post("/api/portal/apply", json={"job_id": job["id"], "filename": "divya.pdf",
                                                           "content_base64": base64.b64encode(pdf).decode()}).status_code, 409)
        # recruiter sees the new applicant, resume parsed
        self.user = self.hr
        apps = self.ok(c.get("/api/applications", params={"job_id": job["id"]}))
        divya = next(x for x in apps if x["candidate_email"] == "divya@example.com")
        self.assertIsNotNone(divya["match_score"])
        # e-sign: accepting needs the exact full name
        self.ok(c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "offer"}))
        o = self.ok(c.post("/api/offers", json={"application_id": aid, "salary": 900000}), 201)
        self.ok(c.post(f"/api/offers/{o['id']}/approve"))
        self.ok(c.post(f"/api/offers/{o['id']}/send"))
        self.user = self.cu
        self.assertEqual(c.post(f"/api/portal/offers/{o['id']}/respond", json={"decision": "accept"}).status_code, 400)
        self.ok(c.post(f"/api/portal/offers/{o['id']}/respond", json={"decision": "accept", "signature": "  arun   kumar "}))
        ov = self.ok(c.get("/api/portal/overview"))
        self.assertIn("Day 1", ov["applications"][0]["welcome"]["welcome_kit"])
        self.assertEqual(ov["offers"][0]["status"], "accepted")
        self.user = self.hr
        self.assertIn("E-signed by arun kumar", self.ok(c.get("/api/offers"))[0]["response_note"])
        # candidates can't touch recruiter settings
        self.user = self.cu
        self.assertEqual(c.get(f"/api/recruit-settings/{co['id']}").status_code, 403)


if __name__ == "__main__":
    unittest.main()
