"""v115: AI chooses / creates each candidate's coding problems from their interview answers."""
import json
import os
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone

import httpx

import tests.test_coding_assessment as base
from tests.test_coding_assessment import GOOD
from app.coding import assign
from app.coding import compiler_service as cs
from app.coding.models import CodingAssignment, CodingQuestion, CodingRound, CodingSubmission
from app.models.answer import Answer
from app.models.question import Question


class AiChoice(base.CodingApi):
    def setUp(self):
        super().setUp()
        self.prompts = []
        db = self.Session()
        q = Question(id=uuid.uuid4(), session_id=self.session.id, question="Tell me about your Python work",
                     category="technical", difficulty="medium", type="technical", question_order=1)
        db.add(q)
        db.add(Answer(id=uuid.uuid4(), session_id=self.session.id, question_id=q.id,
                      answer_text="I built Django REST APIs and used dictionaries and sorting a lot"))
        db.commit()
        db.close()
        self._ask = assign.ask_ai

    def tearDown(self):
        assign.ask_ai = self._ask
        super().tearDown()

    def fake_ai(self, reply):
        def _ask(prompt):
            self.prompts.append(prompt)
            if isinstance(reply, Exception):
                raise reply
            return reply
        assign.ask_ai = _ask

    def enable_mode(self, mode, count=1, **extra):
        self.user = self.hr
        r = self.c.put(f"/coding/interviews/{self.iid}/settings",
                       json={"enabled": True, "languages": ["python", "java"], "questions_count": count,
                             "question_mode": mode, **extra})
        self.assertEqual(r.status_code, 200, r.text)
        return r

    # ---------------- ai_pick ----------------
    def test_ai_picks_from_bank_using_answers(self):
        self.add_question("Easy sum")
        second = self.add_question("Sort records by key")
        self.add_question("Graph shortest path")
        self.enable_mode("ai_pick")
        self.fake_ai({"level": "intermediate", "skills": ["python", "sorting"],
                      "picks": [{"number": 2, "reason": "They said they sort data a lot."}]})
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertEqual([q["id"] for q in view["questions"]], [second])
        self.assertTrue(view["ai_chosen"])
        self.assertIn("Django REST APIs", self.prompts[0])        # the answers went to AI
        self.assertIn("Sort records by key", self.prompts[0])
        self.assertNotIn("SECRET-99", self.prompts[0])             # hidden outputs are not sent to AI
        self.assertNotIn("sort data a lot", json.dumps(view))     # the reason is for HR only
        # same choice again (one assignment per session, AI not asked again)
        self.c.get(f"/coding/sessions/{self.sid}")
        self.assertEqual(len(self.prompts), 1)
        self.start()
        self.user = self.hr
        rep = self.c.get(f"/coding/sessions/{self.sid}/report").json()["coding"]
        self.assertEqual(rep["mode"], "ai_pick")
        self.assertEqual(rep["questions"][0]["why"], "They said they sort data a lot.")
        self.assertEqual(rep["profile"]["level"], "intermediate")

    def test_ai_failure_falls_back_to_hr_list(self):
        first = self.add_question("Alpha")
        self.add_question("Beta")
        self.enable_mode("ai_pick")
        self.fake_ai(RuntimeError("no key"))
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertEqual([q["id"] for q in view["questions"]], [first])
        self.user = self.hr
        self.assertIn("AI was not available", self.c.get(f"/coding/sessions/{self.sid}/report").json()["coding"]["note"])

    def test_bad_pick_numbers_are_filled(self):
        a = self.add_question("Alpha")
        b = self.add_question("Beta")
        self.add_question("Gamma")
        self.enable_mode("ai_pick", count=2)
        self.fake_ai({"picks": [{"number": 99}, {"number": 2, "reason": "ok"}]})
        self.user = self.cand
        ids = [q["id"] for q in self.c.get(f"/coding/sessions/{self.sid}").json()["questions"]]
        self.assertEqual(ids, [b, a])

    def test_no_ai_choice_while_interview_runs(self):
        self.add_question("Alpha")
        self.add_question("Beta")
        self.enable_mode("ai_pick")
        self.fake_ai({"picks": [{"number": 2}]})
        db = self.Session()
        db.query(type(self.session)).filter_by(id=self.session.id).update({"status": "in_progress"})
        db.commit()
        db.close()
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertTrue(view["enabled"])            # the page knows a coding round comes
        self.assertTrue(view["waiting_for_interview"])
        self.assertEqual(view["questions"], [])
        self.assertEqual(self.prompts, [])           # AI was NOT asked yet
        self.assertEqual(self.c.post(f"/coding/sessions/{self.sid}/start").status_code, 409)
        self.assertIsNone(self.Session().query(CodingAssignment).first())
        # last answer saved -> completed -> now AI chooses
        db = self.Session()
        db.query(type(self.session)).filter_by(id=self.session.id).update({"status": "completed"})
        db.commit()
        db.close()
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertEqual(len(self.prompts), 1)
        self.assertEqual(view["questions"][0]["title"], "Beta")

    # ---------------- ai_generate ----------------
    def test_ai_creates_problems_and_real_outputs(self):
        self.enable_mode("ai_generate", count=1)   # allowed with an EMPTY bank
        self.fake_ai({"level": "advanced", "skills": ["django"], "problems": [{
            "title": "API rate counter", "difficulty": "hard",
            "description": "Read N request lines and print how many came from each user, sorted by user name.",
            "reason": "They build REST APIs.", "inputs": ["1", "2", "3", "4", "5"],
            "solution_python": "print('real-'+input())"}]})
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertTrue(view["enabled"])
        q = view["questions"][0]
        self.assertEqual(q["title"], "API rate counter")
        self.assertEqual(len(q["samples"]), 2)
        self.assertEqual(q["hidden_count"], 3)
        # expected outputs came from RUNNING the reference solution, not from AI
        self.assertEqual(q["samples"][0]["expected_output"], "echo:1")
        text = json.dumps(view)
        self.assertNotIn("_reference_python", text)
        self.assertNotIn("print('real-'", text)
        runs = [c for c in self.fake.calls if c[0] == "/api/run-code-sync/"]
        self.assertEqual(len(runs), 5)
        # not in the HR bank
        self.user = self.hr
        self.assertEqual(self.c.get(f"/coding/interviews/{self.iid}/settings").json()["questions"], [])
        rep = self.c.get(f"/coding/sessions/{self.sid}/report").json()["coding"]
        self.assertTrue(rep["questions"][0]["made_by_ai"])
        self.assertEqual(rep["questions"][0]["why"], "They build REST APIs.")

    def test_broken_ai_problem_uses_bank(self):
        bank_q = self.add_question("Bank problem")
        self.enable_mode("ai_generate", count=1)
        self.fake_ai({"problems": [{"title": "x", "description": "too short", "inputs": ["1"], "solution_python": ""}]})
        self.user = self.cand
        self.assertEqual([q["id"] for q in self.c.get(f"/coding/sessions/{self.sid}").json()["questions"]], [bank_q])

    def test_ai_generate_nothing_and_empty_bank_skips_round(self):
        self.enable_mode("ai_generate", count=1)
        self.fake_ai({"problems": []})
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertFalse(view["enabled"])

    # ---------------- background prepare ----------------
    def test_background_prepare(self):
        self.add_question("Alpha")
        b = self.add_question("Beta")
        self.enable_mode("ai_pick")
        self.fake_ai({"picks": [{"number": 2, "reason": "r"}]})
        slow = assign.ask_ai
        assign.ask_ai = lambda prompt: (time.sleep(0.4), slow(prompt))[1]
        assign.run_inline = False
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertTrue(view["preparing"])
        self.assertTrue(view["enabled"])
        self.assertEqual(self.c.post(f"/coding/sessions/{self.sid}/start").status_code, 409)
        for _ in range(50):
            time.sleep(0.05)
            view = self.c.get(f"/coding/sessions/{self.sid}").json()
            if not view["preparing"]:
                break
        self.assertEqual([q["id"] for q in view["questions"]], [b])

    # ---------------- pending / autosave / expiry ----------------
    def test_pending_round_and_server_autosave(self):
        self.add_question("Alpha")
        self.enable_mode("fixed")
        db = self.Session()
        db.query(type(self.session)).filter_by(id=self.session.id).update({"status": "completed"})
        db.commit()
        db.close()
        self.user = self.cand
        p = self.c.get(f"/coding/pending?interview_id={self.iid}").json()
        self.assertTrue(p["pending"])
        self.assertEqual(p["session_id"], self.sid)
        self.assertFalse(p["started"])
        view = self.start()
        qid = view["questions"][0]["id"]
        r = self.c.put(f"/coding/sessions/{self.sid}/draft", json={"question_id": qid, "language": "java", "code": "class Main{}//mine"})
        self.assertEqual(r.status_code, 200, r.text)
        # "another device": the draft comes back
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertEqual(view["questions"][0]["last_code"], "class Main{}//mine")
        self.assertEqual(view["questions"][0]["last_language"], "java")
        # starting again does not restart the clock
        first_deadline = self.Session().query(CodingRound).first().deadline_at
        self.c.post(f"/coding/sessions/{self.sid}/start")
        self.assertEqual(self.Session().query(CodingRound).first().deadline_at, first_deadline)
        self.c.post(f"/coding/sessions/{self.sid}/finish", json={})
        self.assertFalse(self.c.get(f"/coding/pending?interview_id={self.iid}").json()["pending"])

    def test_expired_round_judges_last_draft(self):
        self.add_question("Alpha")
        self.enable_mode("fixed")
        view = self.start()
        qid = view["questions"][0]["id"]
        self.c.put(f"/coding/sessions/{self.sid}/draft", json={"question_id": qid, "language": "python", "code": GOOD})
        db = self.Session()
        db.query(CodingRound).update({"deadline_at": datetime.now(timezone.utc) - timedelta(minutes=10)})
        db.commit()
        db.close()
        # candidate never came back; HR opens the report
        self.user = self.hr
        rep = self.c.get(f"/coding/sessions/{self.sid}/report").json()["coding"]
        self.assertEqual(rep["status"], "completed")
        self.assertEqual(rep["finish_reason"], "time_up")
        self.assertEqual(rep["questions"][0]["status"], "accepted")
        self.assertTrue(rep["questions"][0]["auto_submitted"])
        self.assertEqual(rep["score"], 100.0)

    def test_report_pending_status(self):
        self.add_question("Alpha")
        self.enable_mode("fixed")
        db = self.Session()
        db.query(type(self.session)).filter_by(id=self.session.id).update({"status": "completed"})
        db.commit()
        db.close()
        self.user = self.hr
        self.assertEqual(self.c.get(f"/coding/sessions/{self.sid}/report").json()["coding"]["status"], "pending")


if __name__ == "__main__":
    unittest.main()


class FailReason(AiChoice):
    def test_runner_down_reason_is_shown(self):
        self.enable_mode("ai_generate", count=1)
        self.fake_ai({"problems": [{"title": "Counter", "difficulty": "easy",
                                    "description": "Read N numbers and print how many are even, one integer.",
                                    "inputs": ["1", "2", "3"], "solution_python": "print(1)"}]})
        self.fake.status = 503
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertFalse(view["enabled"])
        self.assertIn("code runner", view["off_reason"])
        self.assertIn("Add at least one problem", view["off_reason"])

    def test_ai_down_reason_is_shown(self):
        self.enable_mode("ai_generate", count=1)
        self.fake_ai(RuntimeError("OPENAI_API_KEY is not set"))
        self.user = self.cand
        view = self.c.get(f"/coding/sessions/{self.sid}").json()
        self.assertIn("OPENAI_API_KEY is not set", view["off_reason"])
