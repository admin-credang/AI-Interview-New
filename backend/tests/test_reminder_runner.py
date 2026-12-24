"""Automatic reminders: they go out without anybody using the app, once, by day, and stop when the work is done."""
import os
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

from tests.test_recruitment_extras import Extras as _Base

from app.models.recruit_extra import ReminderLog
from app.models.recruit_flow import RecruitNotification, StageMove
from app.services import reminder_runner, reminders_engine

NOON = datetime(2026, 12, 24, 6, 30, tzinfo=timezone.utc)  # 12:00 in India


class Runner(_Base):
    def setUp(self):
        super().setUp()
        self.clock(True)
        p = mock.patch("app.database.SessionLocal", self.Session)
        p.start()
        self.addCleanup(p.stop)

    def clock(self, day):
        if hasattr(self, "_p"):
            self._p.stop()
        self._p = mock.patch.object(reminders_engine, "good_time", lambda it, now=None: day)
        self._p.start()
        self.addCleanup(mock.patch.stopall)

    def interview(self, hours=5):
        co, job = self.base()
        cand, aid = self.add(co, job)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "technical"}))
        s = self.ok(self.c.post("/api/schedules", json={"application_id": aid, "mode": "zoom", "meeting_link": "https://zoom.us/j/1",
                                                        "start_at": (datetime.now(timezone.utc) + timedelta(hours=hours)).isoformat()}), 201)
        self.mails.clear()
        return co, cand, aid, s

    def test_goes_out_by_itself_and_only_once(self):
        self.interview()
        self.assertEqual(reminder_runner.run_once()["sent"], 1)
        self.assertEqual([m[0] for m in self.mails], ["arun@example.com"])
        self.assertTrue(self.mails[0][1].startswith("Reminder:"))
        self.assertEqual(reminder_runner.run_once()["sent"], 0)
        self.assertEqual(len(self.mails), 1)

    def test_two_servers_at_the_same_moment_send_one(self):
        co, *_ = self.interview()
        a, b = self.Session(), self.Session()
        it_a = [x for x in reminders_engine.compute(a, [uuid.UUID(co["id"])]) if x["send_now"]][0]
        it_b = [x for x in reminders_engine.compute(b, [uuid.UUID(co["id"])]) if x["send_now"]][0]
        self.assertTrue(reminders_engine.send(a, it_a))
        self.assertFalse(reminders_engine.send(b, it_b))
        self.assertEqual(len(self.mails), 1)
        a.close()
        b.close()

    def test_stops_when_cancelled(self):
        _, _, _, s = self.interview()
        self.ok(self.c.post(f"/api/schedules/{s['id']}/cancel", json={}))
        self.mails.clear()
        reminder_runner.run_once()
        self.assertEqual([m for m in self.mails if m[0] == "arun@example.com"], [])

    def test_mail_switched_off_is_not_counted_as_sent(self):
        co, *_ = self.interview()
        self.ok(self.c.put(f"/api/recruit-settings/{co['id']}", json={"notify_email": False}))
        self.assertEqual(reminder_runner.run_once()["sent"], 0)
        db = self.Session()
        self.assertEqual(db.query(ReminderLog).count(), 0)
        db.close()

    def test_not_at_night_unless_the_interview_is_close(self):
        self._p.stop()
        try:
            night, day = NOON.replace(hour=20), NOON  # 01:30 and 12:00 in India
            offer = {"type": "offer", "due_at": night}
            self.assertTrue(reminders_engine.good_time(offer, day))
            self.assertFalse(reminders_engine.good_time(offer, night))
            self.assertTrue(reminders_engine.good_time({"type": "interview", "due_at": night + timedelta(hours=1)}, night))
            self.assertFalse(reminders_engine.good_time({"type": "interview", "due_at": night + timedelta(hours=20)}, night))
        finally:
            self._p.start()

    def test_team_reminder_and_no_past_date_in_the_text(self):
        co, job = self.base()
        self.add(co, job)
        db = self.Session()
        db.query(StageMove).update({"created_at": datetime.now(timezone.utc) - timedelta(days=3)})
        db.commit()
        self.assertEqual(reminder_runner.run_once()["sent"], 1)
        n = db.query(RecruitNotification).filter(RecruitNotification.kind == "reminder", RecruitNotification.user_id == self.hr.id).one()
        self.assertIn("as soon as you can", n.body)
        db.close()

    def test_one_broken_company_does_not_stop_the_others(self):
        co, *_ = self.interview()
        bad = self.ok(self.c.post("/api/companies", json={"name": "Broken"}), 201)["id"]
        real = reminders_engine.send_due

        def sometimes(db, ids, *a, **k):
            if str(ids[0]) == bad:
                raise RuntimeError("x")
            return real(db, ids, *a, **k)

        with mock.patch.object(reminders_engine, "send_due", sometimes):
            r = reminder_runner.run_once()
        self.assertEqual((r["sent"], r["ok"]), (1, False))

    def test_cron_address_needs_the_secret(self):
        self.interview()
        with mock.patch.dict(os.environ, {"CRON_SECRET": ""}):
            self.assertEqual(self.c.get("/api/cron/hiring").status_code, 404)
        with mock.patch.dict(os.environ, {"CRON_SECRET": "s3cret"}):
            self.assertEqual(self.c.get("/api/cron/hiring").status_code, 401)
            self.assertEqual(self.c.get("/api/cron/hiring", headers={"Authorization": "Bearer nope"}).status_code, 401)
            self.assertEqual(self.mails, [])
            self.assertEqual(self.ok(self.c.get("/api/cron/hiring", headers={"Authorization": "Bearer s3cret"}))["reminders_sent"], 1)

    def test_switch_and_status(self):
        with mock.patch.dict(os.environ, {"HIRING_AUTOMATION": "0"}):
            reminder_runner.start()
        self.assertFalse(reminder_runner.running())
        with mock.patch.dict(os.environ, {"VERCEL": "", "CRON_SECRET": ""}):
            reminder_runner.start()
            try:
                self.assertTrue(self.ok(self.c.get("/api/reminders/status"))["automatic"])
            finally:
                reminder_runner.stop()
                reminder_runner._thread.join(5)
            self.assertFalse(self.ok(self.c.get("/api/reminders/status"))["automatic"])


for _name in [n for n in dir(_Base) if n.startswith("test_")]:
    setattr(Runner, _name, None)
del _Base
