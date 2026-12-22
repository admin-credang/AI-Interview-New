"""v124: recruitment platform Phase 1-3 (companies, jobs, candidates / ATS, applications)."""
import base64
import io
import unittest
import uuid
from unittest import mock

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api import applications, candidates, companies, jobs
from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.base import Base
from app.models.user import User
from app.services import resume_parsing


def pdf_bytes(text: str) -> bytes:
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    y = 800
    for line in text.splitlines():
        c.drawString(40, y, line)
        y -= 16
    c.save()
    return buf.getvalue()


RESUME = """Arun Kumar
arun.kumar@example.com | +91 98765 43210 | linkedin.com/in/arun-kumar
AI/ML Engineer with 3 years of experience building Python and FastAPI services.
Skills: Python, FastAPI, Machine Learning, PyTorch, Docker, SQL
B.Tech Computer Science, Anna University, 2021
Built recommendation models used by many customers and deployed them on AWS."""


class Recruitment(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _u(c, _r):
            c.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        import app.models  # noqa
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.hr = User(id=uuid.uuid4(), name="Riya", email="riya@x.com", role="interviewer")
        self.hr2 = User(id=uuid.uuid4(), name="Anil", email="anil@x.com", role="interviewer")
        self.cand_user = User(id=uuid.uuid4(), name="Arun", email="arun.kumar@example.com", role="candidate")
        db.add_all([self.hr, self.hr2, self.cand_user])
        db.commit()
        db.close()
        app = FastAPI()
        for r in (companies.router, jobs.router, candidates.router, applications.router):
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
        p = mock.patch.object(resume_parsing, "parse_ai", lambda text: None)  # no OpenAI in tests
        p.start()
        self.addCleanup(p.stop)

    # ---------------------------------------------------------- helpers
    def company(self, name="Chromosis", **kw):
        r = self.c.post("/api/companies", json={"name": name, "industry": "IT", "website": "chromosis.com", **kw})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()

    def job(self, company_id, **kw):
        body = {"company_id": company_id, "title": "AI/ML Engineer", "department": "Engineering",
                "experience_required": "2-4 Years", "employment_type": "Full Time", "location": "Chennai",
                "required_skills": "Python, Machine Learning, FastAPI, Kubernetes", "open_positions": 5,
                "salary_min": 600000, "salary_max": 1200000, "status": "open", **kw}
        r = self.c.post("/api/jobs", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()

    # ---------------------------------------------------------- Phase 1
    def test_company_crud_and_isolation(self):
        co = self.company(email="HR@Chromosis.com")
        self.assertEqual(co["my_role"], "owner")
        self.assertEqual(co["website"], "https://chromosis.com")
        self.assertEqual(co["email"], "hr@chromosis.com")
        self.assertEqual(co["recruiter_name"], "Riya")
        self.assertEqual(self.c.post("/api/companies", json={"name": "chromosis"}).status_code, 409)
        r = self.c.put(f"/api/companies/{co['id']}", json={"location": "Chennai"})
        self.assertEqual(r.json()["location"], "Chennai")
        self.assertEqual(len(self.c.get("/api/companies").json()), 1)
        # another recruiter can't see it (404, not 403: ids can't be probed)
        self.user = self.hr2
        self.assertEqual(self.c.get("/api/companies").json(), [])
        self.assertEqual(self.c.get(f"/api/companies/{co['id']}").status_code, 404)
        # candidates can't use the recruiter API
        self.user = self.cand_user
        self.assertEqual(self.c.get("/api/companies").status_code, 403)

    def test_members_roles_and_archive(self):
        co = self.company()
        self.assertEqual(self.c.post(f"/api/companies/{co['id']}/members", json={"email": "nobody@x.com"}).status_code, 404)
        self.assertEqual(self.c.post(f"/api/companies/{co['id']}/members", json={"email": "arun.kumar@example.com"}).status_code, 400)
        r = self.c.post(f"/api/companies/{co['id']}/members", json={"email": "anil@x.com", "role": "viewer"})
        self.assertEqual(r.status_code, 201)
        self.assertEqual({m["role"] for m in self.c.get(f"/api/companies/{co['id']}/members").json()}, {"owner", "viewer"})
        self.user = self.hr2  # viewer: read yes, write no
        self.assertEqual(self.c.get(f"/api/companies/{co['id']}").json()["my_role"], "viewer")
        self.assertEqual(self.c.put(f"/api/companies/{co['id']}", json={"location": "X"}).status_code, 403)
        self.assertEqual(self.c.post("/api/jobs", json={"company_id": co["id"], "title": "T"}).status_code, 403)
        self.assertEqual(self.c.delete(f"/api/companies/{co['id']}").status_code, 403)
        self.user = self.hr
        self.c.post(f"/api/companies/{co['id']}/members", json={"email": "anil@x.com", "role": "recruiter"})
        self.user = self.hr2
        self.assertEqual(self.c.put(f"/api/companies/{co['id']}", json={"location": "X"}).status_code, 200)
        self.user = self.hr
        self.assertTrue(self.c.delete(f"/api/companies/{co['id']}").json()["archived"])
        self.assertEqual(self.c.get("/api/companies").json(), [])
        self.assertEqual(len(self.c.get("/api/companies?archived=true").json()), 1)
        self.c.post(f"/api/companies/{co['id']}/restore")
        self.assertEqual(len(self.c.get("/api/companies").json()), 1)

    # ---------------------------------------------------------- Phase 2
    def test_jobs(self):
        co = self.company()
        j = self.job(co["id"])
        self.assertEqual((j["experience_min"], j["experience_max"]), (2, 4))
        self.assertEqual(j["required_skills"], ["Python", "Machine Learning", "FastAPI", "Kubernetes"])
        self.assertEqual(j["company_name"], "Chromosis")
        bad = self.c.post("/api/jobs", json={"company_id": co["id"], "title": "X", "salary_min": 9, "salary_max": 1})
        self.assertEqual(bad.status_code, 422)
        self.assertEqual(self.c.post("/api/jobs", json={"company_id": co["id"], "title": "X", "employment_type": "Weird"}).status_code, 422)
        self.job(co["id"], title="Data Analyst", status="draft")
        self.assertEqual(len(self.c.get("/api/jobs").json()), 2)
        self.assertEqual(len(self.c.get("/api/jobs?status=open").json()), 1)
        r = self.c.put(f"/api/jobs/{j['id']}", json={"experience_required": "3+ years"})
        self.assertEqual((r.json()["experience_min"], r.json()["experience_max"]), (3, None))
        self.assertEqual(self.c.patch(f"/api/jobs/{j['id']}/status", json={"status": "closed"}).json()["status"], "closed")
        self.c.delete(f"/api/jobs/{j['id']}")
        self.assertEqual(len(self.c.get("/api/jobs").json()), 1)  # archived hidden
        self.user = self.hr2
        self.assertEqual(self.c.get(f"/api/jobs/{j['id']}").status_code, 404)
        self.assertEqual(self.c.get("/api/jobs").json(), [])

    # ---------------------------------------------------------- Phase 3
    def test_candidate_resume_matching_and_activity(self):
        co = self.company()
        j = self.job(co["id"])
        r = self.c.post("/api/candidates", json={"company_id": co["id"], "name": "Arun Kumar", "email": "Arun.Kumar@example.com",
                                                  "job_id": j["id"], "source": "LinkedIn"})
        self.assertEqual(r.status_code, 201, r.text)
        cand = r.json()
        self.assertEqual(cand["user_id"], str(self.cand_user.id))  # linked to the login
        self.assertEqual(cand["applications"][0]["match_score"], 10)  # no skills yet, experience unknown = half of 20
        self.assertEqual(self.c.post("/api/candidates", json={"company_id": co["id"], "name": "A", "email": "arun.kumar@example.com"}).status_code, 409)

        up = self.c.post(f"/api/candidates/{cand['id']}/resume", json={
            "filename": "arun resume.pdf", "content_base64": base64.b64encode(pdf_bytes(RESUME)).decode()})
        self.assertEqual(up.status_code, 200, up.text)
        cand = up.json()
        self.assertEqual(cand["resume_parsed_by"], "rules")
        self.assertEqual(cand["experience_years"], 3.0)
        for s in ("Python", "FastAPI", "Machine Learning", "PyTorch", "Docker", "SQL"):
            self.assertIn(s, cand["skills"])
        self.assertEqual(cand["phone"], "+91 98765 43210")
        self.assertTrue(cand["education"])
        m = cand["applications"][0]
        self.assertEqual(sorted(m["match_details"]["matched"]), ["FastAPI", "Machine Learning", "Python"])
        self.assertEqual(m["match_details"]["missing"], ["Kubernetes"])
        self.assertEqual(m["match_score"], 80)  # 3/4 skills * 80 + experience fits * 20

        dl = self.c.get(f"/api/candidates/{cand['id']}/resume")
        self.assertTrue(dl.content.startswith(b"%PDF-"))
        self.assertIn("attachment", dl.headers["content-disposition"])
        bad = self.c.post(f"/api/candidates/{cand['id']}/resume", json={"filename": "x.txt", "content_base64": base64.b64encode(b"hello").decode()})
        self.assertEqual(bad.status_code, 422)

        self.assertEqual(len(self.c.get(f"/api/candidates?skill=pytorch").json()), 1)
        self.assertEqual(len(self.c.get(f"/api/candidates?q=arun").json()), 1)
        acts = [a["action"] for a in self.c.get(f"/api/candidates/{cand['id']}/activity").json()]
        self.assertEqual(acts[0], "resume_uploaded")
        self.assertIn("applied", acts)
        self.assertIn("created", acts)

        # another company's recruiter: no access to the profile or the resume
        self.user = self.hr2
        self.assertEqual(self.c.get(f"/api/candidates/{cand['id']}").status_code, 404)
        self.assertEqual(self.c.get(f"/api/candidates/{cand['id']}/resume").status_code, 404)

    def test_applications(self):
        co = self.company()
        other = self.company("Other Co")
        j = self.job(co["id"])
        j2 = self.job(co["id"], title="Backend Engineer", required_skills=["Python", "SQL"], experience_required="1-3 years")
        jo = self.job(other["id"], title="Other job")
        cand = self.c.post("/api/candidates", json={"company_id": co["id"], "name": "Meera", "email": "meera@x.com",
                                                     "skills": ["python", "SQL"], "experience_years": 2}).json()
        a = self.c.post("/api/applications", json={"candidate_id": cand["id"], "job_id": j2["id"]})
        self.assertEqual(a.status_code, 201)
        self.assertEqual(a.json()["match_score"], 100)
        self.assertEqual(self.c.post("/api/applications", json={"candidate_id": cand["id"], "job_id": j2["id"]}).status_code, 409)
        self.assertEqual(self.c.post("/api/applications", json={"candidate_id": cand["id"], "job_id": jo["id"]}).status_code, 400)
        self.c.post("/api/applications", json={"candidate_id": cand["id"], "job_id": j["id"]})  # one candidate, many jobs
        apps = self.c.get(f"/api/applications?candidate_id={cand['id']}").json()
        self.assertEqual(len(apps), 2)
        self.assertEqual(apps[0]["match_score"], 100)  # best match first
        aid = a.json()["id"]
        r = self.c.patch(f"/api/applications/{aid}", json={"status": "on_hold", "note": "waiting for budget"})
        self.assertEqual(r.json()["status"], "on_hold")
        r = self.c.patch(f"/api/applications/{aid}", json={"final_decision": "rejected"})
        self.assertEqual((r.json()["status"], r.json()["final_decision"]), ("rejected", "rejected"))
        self.assertEqual(self.c.patch(f"/api/applications/{aid}", json={"status": "weird"}).status_code, 422)
        msgs = [x["message"] for x in self.c.get(f"/api/candidates/{cand['id']}/activity").json()]
        self.assertTrue(any("waiting for budget" in m for m in msgs))
        self.c.patch(f"/api/jobs/{j['id']}/status", json={"status": "closed"})
        c2 = self.c.post("/api/candidates", json={"company_id": co["id"], "name": "Late", "email": "late@x.com"}).json()
        self.assertEqual(self.c.post("/api/applications", json={"candidate_id": c2["id"], "job_id": j["id"]}).status_code, 400)

    def test_match_rules(self):
        class J:  # noqa
            required_skills = ["ML", "Node.js", "postgres"]
            experience_min, experience_max = 5, 8

        class C:  # noqa
            skills = ["Machine Learning", "nodejs"]
            experience_years = 2.5

        score, d = resume_parsing.match(J, C, "worked with PostgreSQL")
        self.assertEqual(d["matched"], ["ML", "Node.js", "postgres"])
        self.assertIn("below", d["experience"])
        self.assertEqual(score, 90)  # 100% skills * 80 + (2.5/5) * 20


if __name__ == "__main__":
    unittest.main()
