"""Aptitude test: set-up rules, the extra round, the candidate's link, timing, marking. Through the REAL app."""
import json
import uuid
from datetime import timedelta
from types import SimpleNamespace
from unittest import mock

from tests.test_recruitment_extras import Extras as _Base

from app.models.aptitude import AptitudeAttempt
from app.services import aptitude as engine


def q(n, **kw):
    return {"id": f"q{n}", "category": "Maths", "text": f"{n} + 1 = ?", "options": [str(n + 1), str(n + 5), str(n + 7), str(n + 9)], "answer": 0, **kw}


class Aptitude(_Base):
    # only this file's tests: the parent's own tests run in their file
    def on(self, job, **kw):
        body = {"enabled": True, "duration_min": 10, "pass_mark": 50, "link_days": 3, "questions": [q(i) for i in range(1, 5)], **kw}
        return self.c.put(f"/api/aptitude/jobs/{job['id']}", json=body)

    def ready(self, **kw):
        co, job = self.base()
        self.ok(self.on(job, **kw))
        _, aid = self.add(co, job)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "_aptitude"}))
        return co, job, aid

    def send(self, aid, **kw):
        t = self.ok(self.c.post(f"/api/aptitude/applications/{aid}/send", json=kw))
        return t, "/api/aptitude-test/" + t["link"].rsplit("/", 1)[1]

    def right(self, page, n):
        """n correct answers, the rest wrong: works out the option from the text, like a person."""
        out = {}
        for i, x in enumerate(page["questions"]):
            good = x["options"].index(str(int(x["text"].split(" ")[0]) + 1))
            out[x["id"]] = good if i < n else (good + 1) % 4
        return out

    def change(self, tid, **kw):
        db = self.Session()
        t = db.get(AptitudeAttempt, uuid.UUID(tid))
        for k, v in kw.items():
            setattr(t, k, v)
        db.commit()
        db.close()

    def board(self, job):
        b = self.ok(self.c.get("/api/pipeline/board", params={"job_id": job["id"]}))
        return {c["key"]: c["applications"] for c in b["columns"]}, [c["name"] for c in b["columns"]]

    def test_setup_rules_and_round_only_for_that_job(self):
        co, job = self.base()
        other = self.ok(self.c.post("/api/jobs", json={"company_id": co["id"], "title": "Designer", "status": "open"}), 201)
        for bad in ({"questions": []}, {"questions": [q(1, options=["a"])]}, {"questions": [q(1, options=["a", "A "])]},
                    {"questions": [q(1, options=["a", "b"], answer=3)]}, {"questions": [q(1, source="ai", checked=False)]}):
            self.assertEqual(self.on(job, **bad).status_code, 400, bad)
        self.assertNotIn("Aptitude Test", self.board(job)[1])
        self.ok(self.on(job, enabled=False, questions=[q(1, source="ai", checked=False)]))  # a draft may be unchecked
        self.ok(self.on(job))
        self.assertEqual(self.board(job)[1][:4], ["Applied", "Resume Screening", "Aptitude Test", "AI Video Interview"])
        self.assertNotIn("Aptitude Test", self.board(other)[1])
        saved = self.ok(self.c.get("/api/pipeline/stages", params={"job_id": job["id"]}))["stages"]
        self.assertNotIn("aptitude", [s["kind"] for s in saved])  # never written into the company's rounds
        self.user = self.cu
        self.assertEqual(self.on(job).status_code, 403)

    def test_pass_flow_without_sign_in(self):
        _, job, aid = self.ready()
        idea = [s for s in self.ok(self.c.get("/api/ai-inbox")) if s["kind"] == "send_aptitude_test"]
        self.assertEqual(len(idea), 1)
        self.mails.clear()
        self.ok(self.c.post(f"/api/ai-inbox/{idea[0]['id']}/approve", json={}))
        self.assertIn("/test/", self.mails[0][2])
        t, url = self.send(aid)  # same link again, no second attempt
        self.assertIn(t["link"], self.mails[0][2])
        self.assertEqual(len(self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"]), 1)

        from app.api.auth.auth import get_current_user
        from app.main import app
        signed_in = app.dependency_overrides.pop(get_current_user)  # the candidate has no session
        page = self.ok(self.c.get(url))
        self.assertEqual(page["status"], "sent")
        self.assertNotIn("questions", page)  # nothing to read before the timer starts
        page = self.ok(self.c.post(url + "/start"))
        self.assertEqual(len(page["questions"]), 4)
        for x in page["questions"]:
            self.assertEqual(set(x), {"id", "category", "text", "options"})  # no answer key
        self.assertLessEqual(page["remaining"], 600)
        ans = self.right(page, 3)
        first = dict(list(ans.items())[:1])
        self.ok(self.c.post(url + "/save", json={"answers": {**first, "nope": 1}}))
        self.assertEqual(self.ok(self.c.post(url + "/start"))["answers"], first)  # reload: same test, answers kept
        self.assertEqual(self.ok(self.c.post(url + "/submit", json={"answers": ans})), {"status": "submitted"})  # no score shown
        self.ok(self.c.post(url + "/submit", json={"answers": self.right(page, 4)}))  # too late to change
        self.ok(self.c.post(url + "/save", json={"answers": self.right(page, 4)}))
        self.assertEqual(self.c.get(url[:-1] + ("0" if url[-1] != "0" else "1")).status_code, 404)  # forged signature
        self.assertEqual(self.c.get("/api/aptitude-test/abc").status_code, 404)
        self.assertEqual(self.c.get(f"/api/aptitude/applications/{aid}").status_code, 401)
        app.dependency_overrides[get_current_user] = signed_in

        r = self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"][0]
        self.assertEqual((r["score"], r["correct"], r["passed"], r["link"]), (75, 3, True, None))
        card = self.board(job)[0]["_aptitude"][0]
        self.assertEqual(card["aptitude"], {"status": "submitted", "score": 75, "passed": True})
        go = [s for s in self.ok(self.c.get("/api/ai-inbox")) if s["kind"] == "advance"][0]
        self.ok(self.c.post(f"/api/ai-inbox/{go['id']}/approve", json={}))
        self.assertEqual(self.ok(self.c.get(f"/api/applications/{aid}"))["current_stage"], "ai_interview")

    def test_below_pass_mark_never_rejects_and_retry(self):
        _, _, aid = self.ready()
        _, url = self.send(aid)
        page = self.ok(self.c.post(url + "/start"))
        self.assertEqual(self.c.post(f"/api/aptitude/applications/{aid}/send", json={}).status_code, 400)  # taking it now
        self.ok(self.c.post(url + "/submit", json={"answers": self.right(page, 1)}))
        a = self.ok(self.c.get(f"/api/applications/{aid}"))
        self.assertEqual((a["current_stage"], a["status"]), ("_aptitude", "active"))
        self.assertEqual([s["kind"] for s in self.ok(self.c.get("/api/ai-inbox"))], ["review"])
        self.assertEqual(self.c.post(f"/api/aptitude/applications/{aid}/send", json={}).status_code, 400)
        _, url2 = self.send(aid, again=True)
        self.assertNotEqual(url, url2)
        self.assertEqual(self.ok(self.c.get(url))["status"], "submitted")

    def test_time_over_counts_saved_answers(self):
        _, job, aid = self.ready()
        t, url = self.send(aid)
        page = self.ok(self.c.post(url + "/start"))
        self.ok(self.c.post(url + "/save", json={"answers": self.right(page, 2)}))
        self.change(t["id"], deadline_at=engine.flow.now() - timedelta(minutes=1))
        self.assertEqual(self.board(job)[0]["_aptitude"][0]["aptitude"]["score"], 50)  # closed browser: marked from the board
        self.ok(self.c.post(url + "/submit", json={"answers": self.right(page, 4)}))
        r = self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"][0]
        self.assertEqual((r["score"], r["timed_out"]), (50, True))

    def test_unused_link_expires_and_cancelled_link_stops(self):
        _, _, aid = self.ready()
        t, url = self.send(aid)
        self.change(t["id"], expires_at=engine.flow.now() - timedelta(minutes=1))
        self.assertEqual(self.ok(self.c.post(url + "/start"))["status"], "expired")
        t, url = self.send(aid, again=True)
        self.ok(self.c.post(f"/api/aptitude/attempts/{t['id']}/cancel"))
        self.assertEqual(self.ok(self.c.post(url + "/start"))["status"], "cancelled")
        self.assertEqual(self.c.post(url + "/submit", json={"answers": {}}).status_code, 400)

    def test_failed_mail_is_not_sent(self):
        _, _, aid = self.ready()
        with mock.patch("app.services.email_service.send_email", lambda *a, **k: (False, "mailbox full")):
            r = self.c.post(f"/api/aptitude/applications/{aid}/send", json={})
        self.assertEqual(r.status_code, 502)
        self.assertEqual(self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"], [])

    def test_autopilot_sends_and_moves_on(self):
        co, job = self.base()
        self.ok(self.on(job))
        self.ok(self.c.put(f"/api/recruit-settings/{co['id']}", json={"autopilot": True}))
        _, aid = self.add(co, job)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "_aptitude"}))
        t = self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"][0]
        url = "/api/aptitude-test/" + t["link"].rsplit("/", 1)[1]
        page = self.ok(self.c.post(url + "/start"))
        with mock.patch.object(engine.flow, "autopilot_advance", side_effect=RuntimeError("x")):  # the test must survive
            self.ok(self.c.post(url + "/submit", json={"answers": self.right(page, 4)}))
        self.assertEqual(self.ok(self.c.get(f"/api/aptitude/applications/{aid}"))["attempts"][0]["score"], 100)
        self.ok(self.c.post("/api/recruit-settings/run-cycle"))
        self.assertEqual(self.ok(self.c.get(f"/api/applications/{aid}"))["current_stage"], "ai_interview")

    def test_switching_on_and_off(self):
        co, job = self.base()
        _, aid = self.add(co, job)
        self.ok(self.c.post(f"/api/pipeline/applications/{aid}/move", json={"to_stage": "screening"}))
        db = self.Session()
        from app.models.application import Application
        engine.flow.suggest(db, db.get(Application, uuid.UUID(aid)), "advance", title="Move Arun → AI Video Interview", reason="r", payload={"to_stage": "ai_interview"})
        db.commit()
        db.close()
        self.ok(self.on(job))
        go = [s for s in self.ok(self.c.get("/api/ai-inbox")) if s["kind"] == "advance"][0]
        self.assertEqual((go["payload"]["to_stage"], go["title"]), ("_aptitude", "Move Arun → Aptitude Test"))
        self.ok(self.c.post(f"/api/ai-inbox/{go['id']}/approve", json={}))
        self.assertEqual(self.on(job, enabled=False).status_code, 400)  # someone is in the round
        stages = self.ok(self.c.get("/api/pipeline/stages", params={"job_id": job["id"]}))["stages"]
        self.ok(self.c.put("/api/pipeline/stages", json={"company_id": co["id"], "job_id": job["id"], "stages": stages}))  # rounds still editable

    def test_shuffle_keeps_the_right_answer(self):
        src = [q(1), q(2, options=["3", "8", "9", "None of the above"])]
        for _ in range(40):
            out = {x["id"]: x for x in engine.shuffled(src)}
            self.assertEqual([out[k]["options"][out[k]["answer"]] for k in ("q1", "q2")], ["2", "3"])
            self.assertEqual(out["q2"]["options"][-1], "None of the above")

    def test_ai_draft_is_unchecked_and_bad_rows_are_dropped(self):
        _, job = self.base()
        rows = [{"category": "Maths", "text": "2+2?", "options": ["3", "4", "5", "6"], "explanation": "2+2=4", "answer": "4"},
                {"category": "Maths", "text": "bad", "options": ["1", "2", "3", "4"], "explanation": "", "answer": "9"}]
        client = SimpleNamespace(responses=SimpleNamespace(create=lambda **k: SimpleNamespace(output_text=json.dumps({"questions": rows}))))
        with mock.patch.object(engine.settings, "openai_api_key", "k"), mock.patch("openai.OpenAI", lambda **k: client):
            got = self.ok(self.c.post(f"/api/aptitude/jobs/{job['id']}/draft", json={"count": 5}))["questions"]
        self.assertEqual([(x["answer"], x["checked"], x["source"]) for x in got], [(1, False, "ai")])


for _name in [n for n in dir(_Base) if n.startswith("test_")]:
    setattr(Aptitude, _name, None)
del _Base
