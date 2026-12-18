"""v112: coding assessment (CodePad + OnlineCompiler.io), OnlineCompiler mocked."""
import json
import os
import unittest
import uuid
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth.auth import get_current_user
from app.coding import api as coding_api
from app.coding import compiler_service as cs
from app.coding.models import CodingQuestion, CodingRound, CodingSubmission
from app.database import get_db
from app.models.base import Base
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.session import InterviewSession
from app.models.user import User

GOOD = "print(sum(map(int, input().split())))  # CORRECT"
HALF = "print('x')  # HALF"


class FakeCompiler:
    def __init__(self):
        self.calls = []
        self.status = 200

    def __call__(self, request: httpx.Request):
        body = json.loads(request.content)
        self.calls.append((request.url.path, request.headers.get("Authorization"), body))
        if self.status != 200:
            return httpx.Response(self.status, headers={"Retry-After": "7"}, json={})
        if request.url.path == "/api/run-code-sync/":
            return httpx.Response(200, json={"output": "echo:" + body.get("input", ""), "error": "", "status": "success",
                                             "exit_code": 0, "time": "0.01", "memory": "8000"})
        tests = []
        passed = 0
        for i, t in enumerate(body["tests"]):
            ok = "CORRECT" in body["code"] or ("HALF" in body["code"] and i % 2 == 0)
            passed += ok
            row = {"verdict": "accepted" if ok else "wrong_answer", "hidden": t["hidden"]}
            if not t["hidden"]:
                row.update(output=t["expected_output"] if ok else "x", error="", time="0.01", memory="9000")
            tests.append(row)
        total = len(tests)
        verdict = "accepted" if passed == total else "wrong_answer"
        return httpx.Response(200, json={"verdict": verdict, "score": round(100 * passed / total, 2),
                                         "passed": passed, "total": total, "compile_error": None, "tests": tests})


class CodingApi(unittest.TestCase):
    def setUp(self):
        os.environ["ONLINECOMPILER_API_KEY"] = "test-key-123"
        os.environ["CODING_REMOTE_CATALOG"] = "0"
        self.fake = FakeCompiler()
        cs.set_transport(httpx.MockTransport(self.fake))
        coding_api._last_run.clear()
        coding_api.MIN_GAP_S = 0
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(self.engine, "connect")
        def _uuid(connection, _record):
            connection.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, expire_on_commit=False)
        db = self.Session()
        self.hr = User(id=uuid.uuid4(), name="HR", email="hr@x.com", role="interviewer")
        self.other = User(id=uuid.uuid4(), name="O", email="o@x.com", role="interviewer")
        self.cand = User(id=uuid.uuid4(), name="C", email="c@x.com", role="candidate")
        self.cand2 = User(id=uuid.uuid4(), name="C2", email="c2@x.com", role="candidate")
        self.interview = Interview(id=uuid.uuid4(), title="Dev", created_by=self.hr.id, duration=30, status="active")
        self.config = InterviewConfiguration(id=uuid.uuid4(), interview_id=self.interview.id, construct_from_answers=True,
                                             difficulty="easy", knowledge_expectation="basic", extra_config={})
        self.session = InterviewSession(id=uuid.uuid4(), interview_id=self.interview.id,
                                        candidate_id=self.cand.id, status="completed")
        db.add_all([self.hr, self.other, self.cand, self.cand2, self.interview, self.config, self.session])
        db.commit()
        db.close()
        app = FastAPI()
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
        from app.coding import assign
        assign.session_factory = self.Session
        assign.run_inline = True
        self.iid = str(self.interview.id)
        self.sid = str(self.session.id)

    def tearDown(self):
        from app.coding import assign
        assign.session_factory = None
        assign.run_inline = False
        cs.set_transport(None)
        os.environ.pop("ONLINECOMPILER_API_KEY", None)
        coding_api.MIN_GAP_S = 2.0
        self.engine.dispose()

    def add_question(self, title="Sum", hidden_expected="SECRET-99"):
        self.user = self.hr
        r = self.c.post(f"/coding/interviews/{self.iid}/questions", json={
            "title": title, "description": "Add two numbers", "difficulty": "easy",
            "tests": [
                {"input": "1 2", "expected_output": "3"},
                {"input": "5 5", "expected_output": "10"},
                {"input": "100 1", "expected_output": hidden_expected, "hidden": True},
                {"input": "7 8", "expected_output": "15", "hidden": True},
            ]})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def enable(self, **extra):
        self.user = self.hr
        r = self.c.put(f"/coding/interviews/{self.iid}/settings",
                       json={"enabled": True, "languages": ["python", "java"], "duration_min": 20, **extra})
        self.assertEqual(r.status_code, 200, r.text)

    def start(self):
        self.user = self.cand
        r = self.c.post(f"/coding/sessions/{self.sid}/start")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    # ---------------- HR ----------------
    def test_cannot_enable_without_questions(self):
        r = self.c.put(f"/coding/interviews/{self.iid}/settings", json={"enabled": True})
        self.assertEqual(r.status_code, 400)

    def test_other_interviewer_and_candidate_blocked(self):
        qid = self.add_question()
        self.user = self.other
        self.assertEqual(self.c.get(f"/coding/interviews/{self.iid}/settings").status_code, 403)
        self.assertEqual(self.c.delete(f"/coding/questions/{qid}").status_code, 403)
        self.user = self.cand
        self.assertEqual(self.c.get(f"/coding/interviews/{self.iid}/settings").status_code, 403)
        self.assertEqual(self.c.get(f"/coding/sessions/{self.sid}/report").status_code, 403)
        self.user = self.cand2
        self.assertEqual(self.c.get(f"/coding/sessions/{self.sid}").status_code, 403)

    def test_many_languages_saved(self):
        self.add_question()
        langs = [i["key"] for i in cs.languages_catalog()]
        r = self.c.put(f"/coding/interviews/{self.iid}/settings", json={"enabled": True, "languages": langs + ["nope"]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(len(r.json()["settings"]["languages"]), 48)
        view = self.start()
        self.assertEqual(len(view["questions"][0]["starter_code"]), 48)
        q = view["questions"][0]
        r = self.c.post(f"/coding/sessions/{self.sid}/run", json={"question_id": q["id"], "language": "rust", "code": "fn main(){}", "mode": "custom"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.fake.calls[-1][2]["compiler"], "rust-1.93")

    def test_hr_settings_saved_and_shown(self):
        self.add_question()
        self.enable(questions_count=1, hidden_tests=True)
        data = self.c.get(f"/coding/interviews/{self.iid}/settings").json()
        self.assertTrue(data["settings"]["enabled"])
        self.assertEqual(data["settings"]["languages"], ["python", "java"])
        self.assertEqual(len(data["questions"][0]["tests"]), 4)  # HR sees all tests
        self.assertTrue(data["configured"])

    def test_reference_check_runs_every_test(self):
        qid = self.add_question()
        r = self.c.post(f"/coding/questions/{qid}/check", json={"language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["passed"], 4)
        self.assertEqual(r.json()["verdict"], "accepted")

    # ---------------- candidate ----------------
    def test_off_means_no_round(self):
        self.add_question()
        self.user = self.cand
        self.assertFalse(self.c.get(f"/coding/sessions/{self.sid}").json()["enabled"])
        self.assertEqual(self.c.post(f"/coding/sessions/{self.sid}/start").status_code, 409)

    def test_hidden_tests_never_reach_candidate(self):
        self.add_question()
        self.enable()
        view = self.start()
        text = json.dumps(view)
        self.assertNotIn("SECRET-99", text)
        q = view["questions"][0]
        self.assertEqual(len(q["samples"]), 2)
        self.assertEqual(q["hidden_count"], 2)
        self.assertIn("python", q["starter_code"])
        self.assertNotIn("cpp", q["starter_code"])
        self.assertEqual(view["remaining_s"] > 1100, True)

        r = self.c.post(f"/coding/sessions/{self.sid}/submit",
                        json={"question_id": q["id"], "language": "python", "code": HALF})
        self.assertNotIn("SECRET-99", r.text)
        hidden_rows = [t for t in r.json()["tests"] if t["hidden"]]
        self.assertEqual(set(hidden_rows[0]), {"n", "hidden", "verdict"})

    def test_run_samples_uses_db_tests_and_key_header(self):
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        r = self.c.post(f"/coding/sessions/{self.sid}/run",
                        json={"question_id": q["id"], "language": "python", "code": GOOD, "mode": "samples"})
        self.assertEqual(r.status_code, 200, r.text)
        path, auth, body = self.fake.calls[-1]
        self.assertEqual(path, "/api/run-tests/")
        self.assertEqual(auth, "test-key-123")
        self.assertEqual(body["compiler"], "python-3.14")
        self.assertEqual(len(body["tests"]), 2)              # samples only
        self.assertTrue(all(not t["hidden"] for t in body["tests"]))
        self.assertEqual(r.json()["passed"], 2)
        self.assertNotIn("test-key-123", r.text)

    def test_custom_input_run(self):
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        r = self.c.post(f"/coding/sessions/{self.sid}/run",
                        json={"question_id": q["id"], "language": "java", "code": "class Main{}", "mode": "custom", "input": "hi"})
        self.assertEqual(r.json()["output"], "echo:hi")
        self.assertEqual(self.fake.calls[-1][2]["compiler"], "openjdk-25")

    def test_language_not_allowed(self):
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        r = self.c.post(f"/coding/sessions/{self.sid}/run",
                        json={"question_id": q["id"], "language": "cpp", "code": "int main(){}"})
        self.assertEqual(r.status_code, 400)

    def test_run_before_start_and_after_time(self):
        self.add_question()
        self.enable()
        self.user = self.cand
        qid = self.c.get(f"/coding/sessions/{self.sid}").json()["questions"][0]["id"]
        r = self.c.post(f"/coding/sessions/{self.sid}/run", json={"question_id": qid, "language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 409)
        self.start()
        db = self.Session()
        row = db.query(CodingRound).first()
        row.deadline_at = datetime.now(timezone.utc) - timedelta(seconds=30)
        db.commit()
        db.close()
        self.user = self.cand
        r = self.c.post(f"/coding/sessions/{self.sid}/run", json={"question_id": qid, "language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 409)
        # auto-submit inside the grace time is still accepted
        r = self.c.post(f"/coding/sessions/{self.sid}/submit",
                        json={"question_id": qid, "language": "python", "code": GOOD, "auto": True})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.c.post(f"/coding/sessions/{self.sid}/finish", json={"reason": "candidate"})
        self.assertEqual(r.json()["reason"], "time_up")

    def test_submit_full_score_report(self):
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        self.c.post(f"/coding/sessions/{self.sid}/submit", json={"question_id": q["id"], "language": "python", "code": HALF,
                                                                 "pastes": 1, "paste_chars": 300, "seconds_spent": 50})
        r = self.c.post(f"/coding/sessions/{self.sid}/submit",
                        json={"question_id": q["id"], "language": "python", "code": GOOD, "seconds_spent": 120})
        self.assertEqual(r.json()["submission"]["verdict"], "accepted")
        self.assertEqual(len(self.fake.calls[-1][2]["tests"]), 4)  # hidden tests judged too
        self.c.post(f"/coding/sessions/{self.sid}/finish", json={})
        # submit after finish is refused
        r = self.c.post(f"/coding/sessions/{self.sid}/submit", json={"question_id": q["id"], "language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 409)

        self.user = self.hr
        rep = self.c.get(f"/coding/sessions/{self.sid}/report").json()["coding"]
        self.assertEqual(rep["status"], "completed")
        self.assertEqual(rep["score"], 100.0)
        item = rep["questions"][0]
        self.assertEqual(item["attempts"], 2)
        self.assertEqual(item["passed"], 4)
        self.assertEqual(item["language"], "python")
        self.assertEqual(item["pastes"], 1)
        self.assertIn("CORRECT", item["best"]["code"])
        # question with submissions cannot be deleted
        self.assertEqual(self.c.delete(f"/coding/questions/{q['id']}").status_code, 409)

    def test_hidden_tests_switch_off(self):
        self.add_question()
        self.enable(hidden_tests=False)
        q = self.start()["questions"][0]
        self.assertEqual(q["hidden_count"], 0)
        self.c.post(f"/coding/sessions/{self.sid}/submit", json={"question_id": q["id"], "language": "python", "code": GOOD})
        self.assertEqual(len(self.fake.calls[-1][2]["tests"]), 2)

    def test_runner_busy_keeps_code(self):
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        self.fake.status = 503
        r = self.c.post(f"/coding/sessions/{self.sid}/run", json={"question_id": q["id"], "language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.headers.get("retry-after"), "7")
        r = self.c.post(f"/coding/sessions/{self.sid}/submit", json={"question_id": q["id"], "language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 200)
        self.assertFalse(r.json()["judged"])
        db = self.Session()
        self.assertEqual(db.query(CodingSubmission).first().verdict, "not_judged")
        db.close()

    def test_no_api_key(self):
        os.environ.pop("ONLINECOMPILER_API_KEY")
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        r = self.c.post(f"/coding/sessions/{self.sid}/run", json={"question_id": q["id"], "language": "python", "code": GOOD})
        self.assertEqual(r.status_code, 503)
        self.assertIn("ONLINECOMPILER_API_KEY", r.json()["detail"])
        self.assertEqual(self.fake.calls, [])

    def test_code_size_limit(self):
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        r = self.c.post(f"/coding/sessions/{self.sid}/run",
                        json={"question_id": q["id"], "language": "python", "code": "x" * (70 * 1024)})
        self.assertEqual(r.status_code, 422)

    def test_rate_gap(self):
        coding_api.MIN_GAP_S = 5
        self.add_question()
        self.enable()
        q = self.start()["questions"][0]
        body = {"question_id": q["id"], "language": "python", "code": GOOD}
        self.assertEqual(self.c.post(f"/coding/sessions/{self.sid}/run", json=body).status_code, 200)
        self.assertEqual(self.c.post(f"/coding/sessions/{self.sid}/run", json=body).status_code, 429)


if __name__ == "__main__":
    unittest.main()


class CodingPdf(unittest.TestCase):
    def test_section_renders(self):
        from io import BytesIO
        from reportlab.platypus import SimpleDocTemplate
        from app.services import pdf_compact_report as pcr
        from app.services.pdf_report_service import _styles
        coding = {"enabled": True, "score": 75.0, "status": "completed", "time_used_s": 610, "duration_min": 30,
                  "finish_reason": "time_up", "runs": 4,
                  "questions": [{"title": "Sum <two>", "difficulty": "easy", "language": "python", "passed": 3, "total": 4,
                                 "score": 75.0, "status": "wrong_answer", "submitted_at": "2026-12-16T10:00:00+00:00",
                                 "auto_submitted": True, "paste_chars": 450}]}
        coding["mode"] = "ai_pick"
        coding["profile"] = {"level": "intermediate"}
        coding["questions"][0]["why"] = "Fits their <sorting> answers"
        flow = pcr._coding_short(coding, pcr._ig_styles(), _styles())
        self.assertGreater(len(flow), 3)
        buf = BytesIO()
        SimpleDocTemplate(buf).build(flow)
        self.assertTrue(buf.getvalue().startswith(b"%PDF"))
        self.assertEqual(pcr._coding_short(None, pcr._ig_styles(), _styles()), [])
        pending = pcr._coding_short({"enabled": True, "status": "pending", "questions": []}, pcr._ig_styles(), _styles())
        self.assertEqual(len(pending), 2)


class AllLanguages(unittest.TestCase):
    def setUp(self):
        os.environ["CODING_REMOTE_CATALOG"] = "0"

    def tearDown(self):
        os.environ.pop("CODING_REMOTE_CATALOG", None)

    def test_all_46_onlinecompiler_languages(self):
        docs_ids = """python-3.14 gcc-15 g++-15 openjdk-25 dotnet-csharp-10 dotnet-fsharp-10 go-1.26 rust-1.93 php-8.5
        ruby-4.0 haskell-9.12 typescript-deno nodejs-24 sqlite-3 duckdb-1.5 bash-5.2 gfortran-15 dotnet-vbnet-10 kotlin-2.4
        r-4.6 swift-6.4 gnucobol-3.2 perl-5.44 julia-1.13 fpc-3.2 octave-11 nasm-3 lua-5.5 ocaml-5.4 sbcl-2.6 erlang-29
        elixir-1.20 swipl-10 ldc-1.43 fbc-1.10 dart-3.13 clojure-1.12 groovy-6.0 scala-3.10 zig-0.17 nim-2.2 crystal-1.22
        gnat-15 powershell-7.6 racket-9.3 clang-objc-21""".split()
        self.assertEqual(len(docs_ids), 46)
        ours = {item["compiler"] for item in cs.languages_catalog()}
        self.assertTrue(set(docs_ids) <= ours, set(docs_ids) - ours)
        self.assertEqual(len(cs.languages_catalog()), 48)
        for item in cs.languages_catalog():
            self.assertTrue(cs.starter_for(item["key"]).strip())
            self.assertEqual(cs.compiler_id(item["key"]), item["compiler"])

    def test_new_remote_compiler_is_offered(self):
        os.environ["CODING_REMOTE_CATALOG"] = "1"
        cs._remote.update(at=0.0, items={})
        cs.set_transport(httpx.MockTransport(lambda r: httpx.Response(200, json={"compilers": [
            {"id": "python-3.14", "name": "Python"}, {"id": "gleam-1.9", "name": "Gleam 1.9"},
            {"id": "python-3.14-tests", "name": "x"}]})))
        try:
            keys = {i["key"]: i for i in cs.languages_catalog()}
            self.assertIn("gleam-1.9", keys)
            self.assertNotIn("python-3.14-tests", keys)
            self.assertEqual(cs.compiler_id("gleam-1.9"), "gleam-1.9")
            self.assertEqual(cs.language_label("gleam-1.9"), "Gleam 1.9")
        finally:
            cs.set_transport(None)
            cs._remote.update(at=0.0, items={})
