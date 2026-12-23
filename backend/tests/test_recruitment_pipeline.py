"""v125: full recruitment pipeline (Phases 4-10) end to end on one candidate.

apply -> AI screening suggestion -> approve -> AI interview (existing engine, mocked invite)
-> result sync -> technical interview scheduled + feedback -> offer (approval) -> sent
-> reply recorded -> onboarding -> documents added -> Hired -> reports.
"""
import base64
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from unittest import mock

import unittest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api import applications, candidates, companies, jobs, pipeline, recruit_import, recruit_ops
from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.base import Base
from app.models.user import User
from app.services import resume_parsing


class Pipeline(unittest.TestCase):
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
        self.hr2 = User(id=uuid.uuid4(), name="Anil", email="anil@x.com", role="interviewer")
        self.outsider = User(id=uuid.uuid4(), name="Out", email="out@x.com", role="interviewer")
        self.cu = User(id=uuid.uuid4(), name="Arun", email="arun@example.com", role="candidate")
        db.add_all([self.hr, self.hr2, self.outsider, self.cu])
        db.commit()
        db.close()
        app = FastAPI()
        for r in (companies.router, jobs.router, candidates.router, applications.router, pipeline.router,
                  pipeline.ai_router, recruit_ops.schedules_router, recruit_ops.notifications_router,
                  recruit_ops.offers_router, recruit_ops.onboarding_router, recruit_ops.reports_router,
                  recruit_import.router):
            app.include_router(r)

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
        p = mock.patch.object(resume_parsing, "parse_ai", lambda text: None)
        p.start()
        self.addCleanup(p.stop)
        p = mock.patch("app.services.email_service.send_email",
                       lambda to, subject, body, **kw: (self.mails.append((to, subject, kw.get("attachments"))), (True, "ok"))[1])
        p.start()
        self.addCleanup(p.stop)

    def ok(self, r, code=200):
        self.assertEqual(r.status_code, code, r.text)
        return r.json()

    def as_(self, u):
        self.user = u

    def test_full_flow(self):
        c = self.c
        co = self.ok(c.post("/api/companies", json={"name": "Chromosis", "email": "hr@chromosis.com"}), 201)
        self.ok(c.post(f"/api/companies/{co['id']}/members", json={"email": "anil@x.com", "role": "recruiter"}), 201)
        job = self.ok(c.post("/api/jobs", json={"company_id": co["id"], "title": "AI/ML Engineer", "experience_required": "2-4 Years",
                                                "required_skills": ["Python", "FastAPI"], "status": "open"}), 201)
        cand = self.ok(c.post("/api/candidates", json={"company_id": co["id"], "name": "Arun", "email": "arun@example.com",
                                                       "skills": ["Python", "FastAPI"], "experience_years": 3,
                                                       "job_id": job["id"]}), 201)
        app_id = cand["applications"][0]["id"]

        # Phase 4: default pipeline + board
        st = self.ok(c.get("/api/pipeline/stages", params={"job_id": job["id"]}))
        self.assertEqual([s["key"] for s in st["stages"]][:3], ["applied", "screening", "ai_interview"])
        b = self.ok(c.get("/api/pipeline/board", params={"job_id": job["id"]}))
        self.assertEqual(b["columns"][0]["applications"][0]["id"], app_id)

        # Phase 5: screening suggestion -> approve (human)
        inbox = self.ok(c.get("/api/ai-inbox"))
        s = next(x for x in inbox if x["application_id"] == app_id)
        self.assertEqual(s["kind"], "advance")
        self.ok(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}))
        self.assertEqual(self.ok(c.get(f"/api/applications/{app_id}"))["current_stage"], "screening")
        self.assertTrue(any("Screening" in m[1] for m in self.mails))  # candidate told

        # other company / candidate can't touch the pipeline
        self.as_(self.outsider)
        self.assertEqual(c.get("/api/pipeline/board", params={"job_id": job["id"]}).status_code, 404)
        self.as_(self.cu)
        self.assertEqual(c.get("/api/pipeline/board", params={"job_id": job["id"]}).status_code, 403)
        self.as_(self.hr)

        # AI interview stage: configure the interview, move, approve sending
        db = self.Session()
        from app.models.interview import Interview
        iv = Interview(id=uuid.uuid4(), title="Python screen", created_by=self.hr.id, duration=30, status="active")
        db.add(iv)
        db.commit()
        stages = st["stages"]
        for x in stages:
            if x["key"] == "ai_interview":
                x["automation"]["interview_id"] = str(iv.id)
        self.ok(c.put("/api/pipeline/stages", json={"company_id": co["id"], "stages": stages}))
        self.ok(c.post(f"/api/pipeline/applications/{app_id}/move", json={"to_stage": "ai_interview"}))
        s = next(x for x in self.ok(c.get("/api/ai-inbox")) if x["kind"] == "send_ai_interview")
        with mock.patch("app.api.hiring.invite_candidates", lambda *a, **k: {"link": "https://app/i/CODE1"}):
            r = self.ok(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}))
        self.assertEqual(r["link"], "https://app/i/CODE1")

        # candidate finishes the AI interview in the existing engine -> synced -> suggestion
        from app.models.report import Report
        from app.models.session import InterviewSession
        sess = InterviewSession(id=uuid.uuid4(), interview_id=iv.id, candidate_id=self.cu.id, status="completed",
                                started_at=datetime.now(timezone.utc))
        db.add(sess)
        db.flush()
        db.add(Report(id=uuid.uuid4(), session_id=sess.id, overall_score=Decimal("78")))
        db.commit()
        s = next(x for x in self.ok(c.get("/api/ai-inbox")) if x["source"] == "ai_interview")
        self.assertIn("78%", s["reason"])
        self.ok(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}))
        self.assertEqual(self.ok(c.get(f"/api/applications/{app_id}"))["current_stage"], "technical")

        # Phase 6: schedule technical interview (Zoom link), clash check, feedback
        s = next(x for x in self.ok(c.get("/api/ai-inbox")) if x["kind"] == "schedule_interview")
        self.assertEqual(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}).status_code, 400)
        when = "2030-01-10T10:00:00+05:30"
        r = self.ok(c.post("/api/schedules", json={"application_id": app_id, "kind": "technical", "mode": "zoom",
                                                   "start_at": when, "duration_min": 60, "meeting_link": "https://zoom.us/j/1",
                                                   "interviewers": ["anil@x.com"], "suggestion_id": s["id"]}), 201)
        self.assertTrue(any(m[2] and m[2][0][0] == "interview.ics" for m in self.mails))
        clash = c.post("/api/schedules", json={"application_id": app_id, "kind": "hr", "mode": "phone",
                                               "start_at": "2030-01-10T10:30:00+05:30", "duration_min": 30})
        self.assertEqual(clash.status_code, 409)
        self.assertEqual(c.post("/api/schedules", json={"application_id": app_id, "kind": "hr", "mode": "zoom",
                                                         "start_at": "2030-01-11T10:30:00+05:30"}).status_code, 400)
        self.ok(c.post(f"/api/schedules/{r['id']}/feedback", json={"rating": 5, "recommendation": "strong_yes", "feedback": "Great"}))
        s = next(x for x in self.ok(c.get("/api/ai-inbox")) if x["source"] == "feedback")
        self.ok(c.post(f"/api/ai-inbox/{s['id']}/approve", json={}))
        self.ok(c.post(f"/api/pipeline/applications/{app_id}/move", json={"to_stage": "offer"}))

        # Phase 8: offer needs owner approval
        self.as_(self.hr2)
        o = self.ok(c.post("/api/offers", json={"application_id": app_id, "salary": 1200000,
                                                "joining_date": "2030-02-01T00:00:00+05:30"}), 201)
        self.assertEqual(o["status"], "pending_approval")
        self.assertIn("1,200,000", o["letter"])
        self.assertEqual(c.post(f"/api/offers/{o['id']}/approve").status_code, 403)
        self.assertEqual(c.post(f"/api/offers/{o['id']}/send").status_code, 400)
        self.as_(self.hr)
        self.ok(c.post(f"/api/offers/{o['id']}/approve"))
        # the e-mail is the only way the candidate gets the offer: a failed e-mail must not look sent
        with mock.patch("app.services.email_service.send_email", lambda *a, **k: (False, "mailbox full")):
            r = c.post(f"/api/offers/{o['id']}/send")
        self.assertEqual(r.status_code, 502)
        self.assertIn("mailbox full", r.json()["detail"])
        self.assertEqual(self.ok(c.get("/api/offers"))[0]["status"], "approved")
        self.assertEqual(c.post(f"/api/offers/{o['id']}/reply", json={"decision": "accept"}).status_code, 400)  # not sent yet
        self.assertEqual(self.ok(c.post(f"/api/offers/{o['id']}/send"))["status"], "sent")

        # Phase 9: the candidate replies by e-mail, the hiring team records it
        self.as_(self.cu)
        self.assertEqual(c.post(f"/api/offers/{o['id']}/reply", json={"decision": "accept"}).status_code, 403)
        self.as_(self.outsider)
        self.assertEqual(c.post(f"/api/offers/{o['id']}/reply", json={"decision": "accept"}).status_code, 404)
        self.as_(self.hr)
        self.mails.clear()
        r = self.ok(c.post(f"/api/offers/{o['id']}/reply", json={"decision": "accept", "note": "Joins 1 Feb"}))
        self.assertEqual((r["status"], r["response_note"], r["email_status"]), ("accepted", "Joins 1 Feb", "sent"))
        self.assertEqual(len(self.mails), 1)  # one welcome e-mail with the document list
        self.assertEqual(c.post(f"/api/offers/{o['id']}/reply", json={"decision": "decline"}).status_code, 400)
        self.assertEqual(self.ok(c.get(f"/api/applications/{app_id}"))["current_stage"], "onboarding")  # hired only after the documents
        tasks = self.ok(c.get(f"/api/onboarding/applications/{app_id}/tasks"))
        self.assertEqual((len(tasks), sum(t["status"] == "approved" for t in tasks)), (7, 1))
        pdf = {"filename": "id.pdf", "content_base64": base64.b64encode(b"%PDF-1.4 test").decode()}
        ups = [t for t in tasks if t["kind"] == "upload"]
        url = "/api/onboarding/tasks/{}/collect".format
        self.assertEqual(c.post(url(ups[0]["id"]), json={"filename": "x.exe", "content_base64": "QQ=="}).status_code, 400)
        self.assertEqual(c.post(url(ups[0]["id"]), json={}).status_code, 400)
        self.as_(self.outsider)
        self.assertEqual(c.post(url(ups[0]["id"]), json=pdf).status_code, 404)
        self.as_(self.cu)
        self.assertEqual(c.post(url(ups[0]["id"]), json=pdf).status_code, 403)
        self.as_(self.hr)
        self.ok(c.post(url(ups[0]["id"]), json=pdf))
        self.assertEqual(c.get(f"/api/onboarding/tasks/{ups[0]['id']}/file").content, b"%PDF-1.4 test")
        self.assertEqual(c.post(url(ups[0]["id"]), json=pdf).status_code, 400)  # already done
        rest = [t for t in tasks if t["status"] != "approved" and t["id"] != ups[0]["id"]]
        for i, t in enumerate(rest):
            r = self.ok(c.post(url(t["id"]), json={"response": "Fresher, not needed"} if t["kind"] == "upload" else {"response": "HDFC 1234"}))
            self.assertEqual(r["hired"], i == len(rest) - 1)
        self.assertEqual(self.ok(c.get(f"/api/applications/{app_id}"))["status"], "hired")  # the last item hires

        # history + reports + notifications
        h = self.ok(c.get(f"/api/pipeline/applications/{app_id}/history"))
        self.assertEqual([m["to"] for m in h["moves"]],
                         ["applied", "screening", "ai_interview", "technical", "hr", "offer", "onboarding", "hired"])
        rep = self.ok(c.get("/api/recruit-reports", params={"company_id": co["id"]}))
        self.assertEqual(rep["totals"]["hired"], 1)
        self.assertEqual(rep["totals"]["offer_acceptance"], 100)
        self.assertEqual(rep["totals"]["avg_ai_score"], 78)
        self.assertEqual(rep["funnel"][-2]["reached"], 1)
        csv = c.get("/api/recruit-reports/export.csv", params={"company_id": co["id"]}).text
        self.assertIn("Arun,arun@example.com,AI/ML Engineer,Hired,hired", csv)
        self.assertTrue(self.ok(c.get("/api/recruit-notifications")))

    def test_stage_editor_rules(self):
        c = self.c
        co = self.ok(c.post("/api/companies", json={"name": "Acme"}), 201)
        job = self.ok(c.post("/api/jobs", json={"company_id": co["id"], "title": "Dev", "status": "open"}), 201)
        self.ok(c.post("/api/candidates", json={"company_id": co["id"], "name": "B", "email": "b@x.com", "job_id": job["id"]}), 201)
        st = self.ok(c.get("/api/pipeline/stages", params={"company_id": co["id"]}))["stages"]
        # can't drop the stage that holds a candidate, or remove Hired
        self.assertEqual(c.put("/api/pipeline/stages", json={"company_id": co["id"], "stages": st[1:]}).status_code, 400)
        self.assertEqual(c.put("/api/pipeline/stages", json={"company_id": co["id"],
                                                             "stages": [x for x in st if x["kind"] != "hired"]}).status_code, 400)
        # job's own pipeline: add a Coding round, drop HR
        own = [x for x in st if x["key"] != "hr"]
        own.insert(3, {"name": "Coding Round", "kind": "interview", "automation": {"action": "schedule_interview"}})
        r = self.ok(c.put("/api/pipeline/stages", json={"company_id": co["id"], "job_id": job["id"], "stages": own}))
        self.assertTrue(r["job_own"])
        self.assertIn("coding_round", [x["key"] for x in r["stages"]])
        b = self.ok(c.get("/api/pipeline/board", params={"job_id": job["id"]}))
        self.assertEqual(len(b["columns"]), 9)
        self.assertEqual(len(b["columns"][0]["applications"]), 1)
        # company default is unchanged
        self.assertIn("hr", [x["key"] for x in self.ok(c.get("/api/pipeline/stages", params={"company_id": co["id"]}))["stages"]])
        self.ok(c.delete("/api/pipeline/stages", params={"job_id": job["id"]}))
        # low match -> reject suggestion that only a human can approve
        app_id = self.ok(c.get("/api/applications", params={"job_id": job["id"]}))[0]["id"]
        sug = self.ok(c.get("/api/ai-inbox"))
        self.assertTrue(all(s["status"] == "pending" for s in sug))
        self.assertEqual(self.ok(c.get(f"/api/applications/{app_id}"))["status"], "active")

    def test_import_existing_data(self):
        from app.models.interview import Interview
        from app.models.interview_configuration import InterviewConfiguration
        from app.models.report import Report
        from app.models.session import InterviewSession
        from app.talentflow.api import TalentflowRecord
        db = self.Session()
        iv = Interview(id=uuid.uuid4(), title="Python screen", created_by=self.hr.id, duration=30, status="active")
        hidden = Interview(id=uuid.uuid4(), title="Coding only", created_by=self.hr.id, duration=30, status="active")
        db.add_all([iv, hidden])
        db.flush()
        db.add(InterviewConfiguration(id=uuid.uuid4(), interview_id=iv.id, extra_config={
            "job": {"role": "Backend Engineer", "company": "Chromosis", "skills": ["Python", "FastAPI"], "experience": "2-4 Years",
                    "employment_type": "full time", "location": "Chennai"},
            "invitations": {"arun@example.com": {"name": "Arun", "code": "C1"}, "priya@x.com": {"name": "Priya"}}}))
        db.add(InterviewConfiguration(id=uuid.uuid4(), interview_id=hidden.id, extra_config={"coding_only": True,
                                      "invitations": {"z@x.com": {"name": "Z"}}}))
        sess = InterviewSession(id=uuid.uuid4(), interview_id=iv.id, candidate_id=self.cu.id, status="completed",
                                started_at=datetime.now(timezone.utc))
        db.add(sess)
        db.flush()
        db.add(Report(id=uuid.uuid4(), session_id=sess.id, overall_score=Decimal("71")))
        TalentflowRecord.__table__.create(bind=self.engine, checkfirst=True)
        db.add(TalentflowRecord(owner_id=self.hr.id, kind="client", rec_id="acme", data={"id": "acme", "name": "Acme Fintech", "industry": "Fintech"}))
        db.add(TalentflowRecord(owner_id=self.hr.id, kind="candidate", rec_id="k1", data={"id": "k1", "name": "Kavya", "email": "kavya@x.com",
                                "clientId": "acme", "role": "Data Analyst", "stageId": "acme-tech", "skills": ["SQL"]}))
        db.add(TalentflowRecord(owner_id=self.hr.id, kind="candidate", rec_id="s1", data={"id": "s1", "name": "Sample", "email": "s@x.com",
                                "clientId": "acme", "role": "X", "sample": True}))
        db.commit()
        pv = self.ok(self.c.get("/api/recruit-import/preview"))
        self.assertEqual(pv["totals"], {"companies": 2, "jobs": 2, "candidates": 3, "new_companies": 2})
        r = self.ok(self.c.post("/api/recruit-import"))
        self.assertEqual((r["companies"], r["jobs"], r["candidates"], r["applications"]), (2, 2, 3, 3))
        again = self.ok(self.c.post("/api/recruit-import"))
        self.assertEqual((again["companies"], again["jobs"], again["candidates"], again["applications"]), (0, 0, 0, 0))
        cos = {c["name"]: c for c in self.ok(self.c.get("/api/companies"))}
        self.assertEqual(set(cos), {"Chromosis", "Acme Fintech"})
        job = next(j for j in self.ok(self.c.get("/api/jobs")) if j["title"] == "Backend Engineer")
        self.assertEqual((job["status"], job["employment_type"], job["experience_min"]), ("open", "Full Time", 2))
        b = self.ok(self.c.get("/api/pipeline/board", params={"job_id": job["id"]}))
        col = next(x for x in b["columns"] if x["key"] == "ai_interview")
        arun = next(x for x in col["applications"] if x["email"] == "arun@example.com")
        self.assertEqual(arun["ai_interview"]["score"], 71)  # finished interview synced
        self.assertTrue(any(s["source"] == "ai_interview" for s in self.ok(self.c.get("/api/ai-inbox"))))
        da = next(j for j in self.ok(self.c.get("/api/jobs")) if j["title"] == "Data Analyst")
        b = self.ok(self.c.get("/api/pipeline/board", params={"job_id": da["id"]}))
        self.assertEqual(next(x for x in b["columns"] if x["key"] == "technical")["applications"][0]["name"], "Kavya")
        self.assertFalse(self.mails)  # import never e-mails anyone


if __name__ == "__main__":
    unittest.main()
