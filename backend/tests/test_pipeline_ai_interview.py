"""Pipeline <-> AI interview: the resume goes in, the score comes back by itself. Through the REAL app."""
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from types import SimpleNamespace
from unittest import mock

from tests.test_recruitment_extras import Extras as _Base

from app.models.candidate import Candidate
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.report import Report
from app.models.session import InterviewSession
from app.services import recruit_flow as flow
from app.services.resume_service import resume_text_for

EMAIL = "arun@example.com"


class PipelineInterview(_Base):
    def setUp(self):
        super().setUp()
        for target in ("app.api.hiring.SessionLocal", "app.database.SessionLocal"):
            p = mock.patch(target, self.Session)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch("app.api.hiring.send_email", lambda to, subject, body, **kw: (self.mails.append((to, subject, body)), (True, "ok"))[1])
        p.start()
        self.addCleanup(p.stop)

    def interview(self, **extra):
        db = self.Session()
        iv = Interview(id=uuid.uuid4(), title="Python screen", created_by=self.hr.id, duration=30, status="active")
        db.add(iv)
        db.flush()
        db.add(InterviewConfiguration(id=uuid.uuid4(), interview_id=iv.id, difficulty="medium", extra_config={"question_count": 2, **extra}))
        db.commit()
        db.close()
        return iv.id

    def config(self, iv):
        db = self.Session()
        cfg = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == iv).one()
        db.close()
        return cfg

    def candidate(self, resume="Built a billing service in FastAPI"):
        co, job = self.base()
        cand, aid = self.add(co, job)
        self.resume(cand["id"], resume)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "ai_interview"}))
        return co, job, cand["id"], aid

    def resume(self, cid, text):
        db = self.Session()
        c = db.get(Candidate, uuid.UUID(cid))
        c.resume_text, c.resume_filename = text, "arun.pdf"
        flow.refresh_resume(db, c)
        db.commit()
        db.close()

    def send(self, aid, iv):
        return self.ok(self.c.post("/api/schedules/ai-interview", json={"application_id": aid, "interview_id": str(iv)}), 201)

    def session(self, iv, score=None, when=None, status="completed"):
        db = self.Session()
        s = InterviewSession(id=uuid.uuid4(), interview_id=iv, candidate_id=self.cu.id, status=status, started_at=when or datetime.now(timezone.utc))
        db.add(s)
        db.flush()
        if score is not None:
            db.add(Report(id=uuid.uuid4(), session_id=s.id, overall_score=Decimal(score)))
        db.commit()
        db.close()
        return s.id

    def seen_by_engine(self, iv):
        return resume_text_for(self.config(iv), SimpleNamespace(email=EMAIL))

    def app_(self, aid):
        return self.ok(self.c.get(f"/api/applications/{aid}"))

    def test_resume_reaches_the_interview_engine(self):
        iv = self.interview()
        _, _, cid, aid = self.candidate()
        self.send(aid, iv)
        self.assertEqual(self.seen_by_engine(iv), "Built a billing service in FastAPI")
        self.resume(cid, "Newer resume")  # uploaded after sending, before the interview starts
        self.assertEqual(self.seen_by_engine(iv), "Newer resume")
        code = self.config(iv).extra_config["invitations"][EMAIL]["code"]
        self.send(aid, iv)
        self.assertEqual(self.seen_by_engine(iv), "Newer resume")
        self.assertNotEqual(self.config(iv).extra_config["invitations"][EMAIL]["code"], code)
        rows = self.ok(self.c.get("/api/schedules", params={"application_id": aid}))
        self.assertEqual(sorted(r["status"] for r in rows), ["cancelled", "invited"])  # the replaced link doesn't wait forever

    def test_no_resume_and_switched_off(self):
        _, _, _, aid = self.candidate(resume="")
        iv = self.interview()
        self.send(aid, iv)
        self.assertEqual(self.seen_by_engine(iv), "")
        off = self.interview(resume_questions_enabled=False)
        self.resume(self.app_(aid)["candidate_id"], "Text")
        self.send(aid, off)
        self.assertEqual(self.seen_by_engine(off), "")

    def test_score_arrives_without_opening_the_board(self):
        iv = self.interview()
        _, _, _, aid = self.candidate()
        old = datetime.now(timezone.utc) - timedelta(days=3)
        self.session(iv, "95", when=old)  # an earlier attempt, before this invitation
        self.send(aid, iv)
        flow.sync_session(self.session(iv, "80"))
        db = self.Session()
        r = db.query(flow.InterviewSchedule).filter_by(status="completed").one()
        self.assertEqual(r.ai_score, 80)
        # AI was unavailable, the answers were marked again later: the pipeline follows
        db.query(Report).filter(Report.session_id == r.session_id).update({"overall_score": Decimal("40")})
        db.commit()
        db.close()
        ideas = [(s["kind"], "40%" in s["reason"]) for s in self.ok(self.c.get("/api/ai-inbox")) if s["source"] == "ai_interview"]
        self.assertEqual(ideas, [("review", True)])
        self.assertEqual((self.app_(aid)["current_stage"], self.app_(aid)["status"]), ("ai_interview", "active"))

    def test_old_attempt_alone_is_not_a_result(self):
        iv = self.interview()
        _, _, _, aid = self.candidate()
        self.session(iv, "95", when=datetime.now(timezone.utc) - timedelta(days=3))
        self.send(aid, iv)
        self.assertEqual(self.ok(self.c.get("/api/schedules", params={"application_id": aid}))[0]["status"], "invited")

    def test_autopilot_really_mails_the_interview_after_the_aptitude_test(self):
        iv = self.interview()
        co, job = self.base()
        st = self.ok(self.c.get("/api/pipeline/stages", params={"company_id": co["id"]}))["stages"]
        next(x for x in st if x["key"] == "ai_interview")["automation"]["interview_id"] = str(iv)
        self.ok(self.c.put("/api/pipeline/stages", json={"company_id": co["id"], "stages": st}))
        self.ok(self.c.put(f"/api/aptitude/jobs/{job['id']}", json={"enabled": True, "questions": [{"id": "a", "text": "1+1", "options": ["2", "3"], "answer": 0}]}))
        self.ok(self.c.put(f"/api/recruit-settings/{co['id']}", json={"autopilot": True}))
        _, aid = self.add(co, job)
        t = self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"][0]
        url = "/api/aptitude-test/" + t["link"].rsplit("/", 1)[1]
        page = self.ok(self.c.post(url + "/start"))
        self.mails.clear()
        self.ok(self.c.post(url + "/submit", json={"answers": {"a": page["questions"][0]["options"].index("2")}}))
        self.assertEqual(self.app_(aid)["current_stage"], "ai_interview")
        self.assertTrue([m for m in self.mails if m[0] == EMAIL and "/invite/" in m[2]], self.mails)
        self.assertEqual(self.config(iv).extra_config["invitations"][EMAIL]["mail_status"], "sent")

    def test_screening_offers_the_next_step(self):
        co, job = self.base()
        _, aid = self.add(co, job)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "screening"}))
        self.assertEqual([s["title"] for s in self.ok(self.c.get("/api/ai-inbox"))], ["Move Arun Kumar → AI Video Interview"])


def test_backup_questions_follow_the_resume():
    from app.services.question_service import fallback_questions

    kinds = [q["category"] == "resume" for q in fallback_questions("Dev", "medium", "My resume", {"question_count": 2})]
    assert kinds == [False, False, True, True]
    assert not any(q["category"] == "resume" for q in fallback_questions("Dev", "medium", "", {"question_count": 9}))


for _name in [n for n in dir(_Base) if n.startswith("test_")]:
    setattr(PipelineInterview, _name, None)
del _Base
