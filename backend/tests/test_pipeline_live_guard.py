"""Pipeline live rounds <-> Live Interview Guard. Through the REAL app."""
import json
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

from tests.test_recruitment_extras import Extras as _Base

from app.live_guard.models import LiveGuardInterview, LiveGuardRecording
from app.models.user import User

PDF = b"%PDF-1.4 report"


class PipelineGuard(_Base):
    def setUp(self):
        super().setUp()
        for target in ("app.api.hiring.SessionLocal", "app.database.SessionLocal"):
            p = mock.patch(target, self.Session)
            p.start()
            self.addCleanup(p.stop)
        for target in ("app.live_guard.api._tables_ready",):
            p = mock.patch(target, True)
            p.start()
            self.addCleanup(p.stop)
        p = mock.patch("app.api.hiring.send_email", lambda to, subject, body, **kw: (self.mails.append((to, subject, body)), (True, "ok"))[1])
        p.start()
        self.addCleanup(p.stop)

    def round(self, **kw):
        co, job = self.base()
        cand, aid = self.add(co, job)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "technical"}))
        self.mails.clear()
        body = {"application_id": aid, "kind": "technical", "mode": "zoom", "start_at": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat(),
                "duration_min": 60, "meeting_link": "https://zoom.us/j/1", "live_guard": True, "api_base": "https://api.example.com", **kw}
        return co, aid, self.ok(self.c.post("/api/schedules", json=body), 201)

    def guard(self, lg):
        db = self.Session()
        row = db.get(LiveGuardInterview, uuid.UUID(lg))
        db.close()
        return row

    def test_round_makes_the_guard_interview_and_tells_the_candidate(self):
        _, _, s = self.round()
        self.assertEqual([x for x in self.ok(self.c.get("/api/ai-inbox")) if x["kind"] == "schedule_interview"], [])
        g = self.guard(s["live_guard_id"])
        self.assertEqual((g.platform, g.meeting_url, g.duration_min, g.candidate_email, g.role), ("zoom", "https://zoom.us/j/1", 60, s["candidate_email"], s["job_title"]))
        self.assertEqual(len(self.mails), 1)  # one invitation, not two
        text = self.mails[0][2]
        self.assertIn(g.candidate_token, text)
        self.assertIn("api.example.com", text)
        self.assertIn("AI tool looks at the camera", text)
        self.assertEqual(self.ok(self.c.get(f"/live-guard/public/{g.candidate_token}"))["meeting_url"], "https://zoom.us/j/1")
        later = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
        self.ok(self.c.patch(f"/api/schedules/{s['id']}", json={"start_at": later, "meeting_link": "https://zoom.us/j/2"}))
        g2 = self.guard(s["live_guard_id"])
        self.assertEqual(g2.meeting_url, "https://zoom.us/j/2")
        self.assertNotEqual(g2.starts_at, g.starts_at)
        self.ok(self.c.post(f"/api/schedules/{s['id']}/cancel", json={}))
        self.assertIsNone(self.guard(s["live_guard_id"]))
        self.assertEqual(self.c.get(f"/live-guard/public/{g.candidate_token}").status_code, 404)

    def test_without_guard_and_adding_it_later(self):
        _, _, s = self.round(live_guard=False, kind="hr")
        self.assertIsNone(s["live_guard_id"])
        self.assertNotIn("check page", self.mails[0][2])
        self.assertEqual(self.c.get(f"/api/schedules/{s['id']}/live-guard").status_code, 404)
        s = self.ok(self.c.post(f"/api/schedules/{s['id']}/live-guard", json={"api_base": "https://api.example.com"}))
        self.assertTrue(s["live_guard_id"])
        self.assertIn("check page", self.mails[-1][2])
        self.assertEqual(self.c.post(f"/api/schedules/{s['id']}/live-guard", json={}).status_code, 400)

    def test_phone_round_cannot_be_guarded(self):
        co, job = self.base()
        _, aid = self.add(co, job)
        r = self.c.post("/api/schedules", json={"application_id": aid, "mode": "phone", "live_guard": True,
                                                "start_at": (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()})
        self.assertEqual(r.status_code, 400)

    def test_report_and_coding_test_come_back_to_the_card(self):
        _, aid, s = self.round()
        lg, url = s["live_guard_id"], f"/api/schedules/{s['id']}/live-guard"
        r = self.ok(self.c.get(url))
        self.assertEqual((r["report"], r["coding"], r["recordings"], r["candidate_opened"]), (None, None, [], False))
        self.mails.clear()
        sent = self.ok(self.c.post(f"/live-guard/interviews/{lg}/coding-test", json={"question_mode": "ai_generate", "duration_min": 20}))
        self.assertTrue(sent["email_sent"])
        self.assertEqual(self.mails[0][0], s["candidate_email"])
        self.assertEqual(self.ok(self.c.get(url))["coding"]["state"], "invited")
        self.ok(self.c.post(f"/live-guard/interviews/{lg}/report", files={"pdf": ("r.pdf", PDF, "application/pdf")},
                            data={"report": json.dumps({"finalStatus": {"level": "REVIEW"}, "reasons": ["Looked away 4 times"]})}))
        r = self.ok(self.c.get(url))["report"]
        self.assertEqual((r["status"], r["reasons"]), ("REVIEW", ["Looked away 4 times"]))
        self.assertEqual(self.c.get(f"/live-guard/interviews/{lg}/report.pdf").content, PDF)
        acts = self.ok(self.c.get(f"/api/candidates/{s['candidate_id']}/activity"))
        self.assertIn("Live Guard report saved", json.dumps(acts))
        done = {"exists": True, "state": "finished", "coding": {"score": 80}, "problems": []}
        with mock.patch("app.live_guard.coding_link.coding_test_status", lambda *a: done):
            self.ok(self.c.post(f"/api/schedules/{s['id']}/feedback", json={"rating": 4, "recommendation": "yes"}))
        why = [x for x in self.ok(self.c.get("/api/ai-inbox")) if x["source"] == "feedback"][0]["reason"]
        self.assertIn("Live Guard: REVIEW. Coding test: 80%.", why)

    def test_team_can_run_it_others_cannot(self):
        co, _, s = self.round()
        lg = s["live_guard_id"]
        db = self.Session()
        mate = User(id=uuid.uuid4(), name="Mate", email="mate@x.com", role="interviewer")
        viewer = User(id=uuid.uuid4(), name="Viewer", email="viewer@x.com", role="interviewer")
        rec = LiveGuardRecording(id=uuid.uuid4(), created_by=self.hr.id, interview_id=uuid.UUID(lg), chunks=[0])
        db.add_all([mate, viewer, rec])
        db.commit()
        from app.models.company import CompanyMember
        db.add_all([CompanyMember(company_id=uuid.UUID(co["id"]), user_id=mate.id, role="recruiter"),
                    CompanyMember(company_id=uuid.UUID(co["id"]), user_id=viewer.id, role="viewer")])
        db.commit()
        rid = rec.id
        paths = (f"/live-guard/interviews/{lg}/coding-test", f"/live-guard/recordings/{rid}", f"/api/schedules/{s['id']}/live-guard")
        self.user = mate
        self.assertEqual([x["id"] for x in self.ok(self.c.get("/live-guard/interviews"))["interviews"]], [lg])
        for p in paths:
            self.assertEqual(self.c.get(p).status_code, 200, p)
        self.ok(self.c.post(f"/live-guard/interviews/{lg}/command", json={"type": "calibrate"}))
        for who, codes in ((viewer, (404, 404, 403)), (self.outsider if hasattr(self, "outsider") else User(id=uuid.uuid4(), name="O", email="o@x.com", role="interviewer"), (404, 404, 404))):
            self.user = who
            self.assertEqual(self.ok(self.c.get("/live-guard/interviews"))["interviews"], [])
            self.assertEqual(tuple(self.c.get(p).status_code for p in paths), codes)
            self.assertEqual(self.c.post(f"/live-guard/interviews/{lg}/report", files={"pdf": ("r.pdf", PDF, "application/pdf")}).status_code, 404)


for _name in [n for n in dir(_Base) if n.startswith("test_")]:
    setattr(PipelineGuard, _name, None)
del _Base
