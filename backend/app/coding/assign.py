"""
v115: AI chooses the coding problems for EACH candidate from what the
candidate said in the AI interview.

Modes (HR -> Interview Controls -> Coding -> "How problems are chosen"):

  fixed        the first N problems of the HR problem bank (same for everyone)
  ai_pick      AI reads the candidate's answers (skills, level, examples) and
               picks the N best problems FROM THE HR BANK, with a reason
  ai_generate  AI writes N new problems for this candidate from the answers.
               The expected outputs are NOT guessed by AI: AI also writes a
               reference solution and we RUN it on OnlineCompiler.io for every
               test input; only tests that ran cleanly are kept.

Nothing here runs candidate code, and the reference solution / hidden tests
never go to the browser.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

from app.coding import compiler_service as cs
from app.coding.models import CodingAssignment, CodingQuestion

MODES = ("fixed", "ai_pick", "ai_generate")
LAST_DROP_REASON = {"text": ""}
AI_MODEL = os.getenv("CODING_AI_MODEL", "gpt-4.1-mini")
PREPARE_STALE_S = 150
MAX_ANSWER_CHARS = 700
MAX_TRANSCRIPT_CHARS = 7000

_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="coding-prepare")
_running: set[str] = set()
_running_lock = threading.Lock()

# tests replace these
session_factory = None          # callable -> new DB session (default app.database.SessionLocal)
run_inline = False              # True -> prepare in the request (tests)


def _now():
    return datetime.now(timezone.utc)


def _aware(value):
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


# =========================================================
# what the candidate said
# =========================================================

def candidate_context(db, session) -> dict:
    from app.models.answer import Answer
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration
    from app.models.question import Question

    rows = (
        db.query(Question.question, Answer.answer_text, Question.question_order)
        .join(Answer, Answer.question_id == Question.id)
        .filter(Question.session_id == session.id)
        .order_by(Question.question_order, Answer.answered_at)
        .all()
    )
    parts, used = [], 0
    for question, answer, _order in rows:
        answer = " ".join(str(answer or "").split())
        if not answer:
            continue
        piece = f"Q: {' '.join(str(question).split())[:300]}\nA: {answer[:MAX_ANSWER_CHARS]}"
        if used + len(piece) > MAX_TRANSCRIPT_CHARS:
            break
        parts.append(piece)
        used += len(piece)

    interview = db.query(Interview).filter(Interview.id == session.interview_id).first()
    configuration = (
        db.query(InterviewConfiguration)
        .filter(InterviewConfiguration.interview_id == session.interview_id)
        .first()
    )
    extra = (configuration.extra_config or {}) if configuration else {}
    job = extra.get("job") or {}
    # v120: coding test sent from Live Interview Guard - what was said in the live meeting
    if not parts and extra.get("live_guard_transcript"):
        parts = [str(extra["live_guard_transcript"])[-MAX_TRANSCRIPT_CHARS:]]
    return {
        "title": interview.title if interview else "",
        "role": job.get("role") or (interview.title if interview else ""),
        "skills": [str(s) for s in (job.get("skills") or [])][:20],
        "experience": job.get("experience") or "",
        "difficulty": getattr(configuration, "difficulty", "") or "",
        "transcript": "\n\n".join(parts),
        "answers": len(parts),
    }


# =========================================================
# AI call (tests replace ask_ai)
# =========================================================

def _parse_json(text: str) -> dict:
    text = (text or "").strip()
    try:
        return json.loads(text)
    except ValueError:
        match = re.search(r"\{.*\}", text, re.S)
        if not match:
            raise ValueError("AI did not return JSON")
        return json.loads(match.group(0))


def ask_ai(prompt: str) -> dict:
    if not (os.getenv("OPENAI_API_KEY") or "").strip():
        raise RuntimeError("OPENAI_API_KEY is not set")
    from openai import OpenAI

    client = OpenAI(api_key=os.getenv("OPENAI_API_KEY"))
    response = client.with_options(max_retries=1, timeout=60).responses.create(
        model=AI_MODEL,
        input=prompt,
        text={"format": {"type": "json_object"}},
    )
    return _parse_json(response.output_text)


def _job_lines(ctx: dict, languages: list[str]) -> str:
    return (
        f"Job role: {ctx['role'] or 'software developer'}\n"
        f"Skills the job needs: {', '.join(ctx['skills']) or 'not given'}\n"
        f"Experience asked: {ctx['experience'] or 'not given'}\n"
        f"Interview difficulty set by HR: {ctx['difficulty'] or 'not given'}\n"
        f"Languages the candidate may code in: {', '.join(cs.language_label(l) for l in languages)}\n"
    )


def _profile(data: dict) -> dict:
    level = str(data.get("level") or "").lower()
    if level not in ("beginner", "intermediate", "advanced"):
        level = "intermediate"
    skills = [str(s)[:40] for s in (data.get("skills") or []) if str(s).strip()][:10]
    return {"level": level, "skills": skills, "summary": str(data.get("summary") or "")[:400]}


# =========================================================
# ai_pick
# =========================================================

def pick_from_bank(ctx: dict, bank: list[CodingQuestion], count: int, languages: list[str]) -> tuple[list, dict, dict]:
    listing = "\n".join(
        f"{i + 1}. [{q.difficulty}] {q.title} - {' '.join((q.description or '').split())[:260]}"
        for i, q in enumerate(bank)
    )
    prompt = f"""You choose coding problems for a candidate's coding round, right after their spoken AI interview.
Pick the {count} problem(s) from the list that best fit THIS candidate: the skills, tools and
experience level they showed in their answers, and the job. A candidate who answered at a beginner
level gets easier problems; strong, detailed answers get harder ones. Prefer problems that test what
the job needs and what the candidate claimed to know.

{_job_lines(ctx, languages)}
Candidate's interview answers:
{ctx['transcript'] or '(no answers were recorded)'}

Problem list:
{listing}

Reply with JSON only:
{{"level": "beginner|intermediate|advanced",
  "skills": ["skills the candidate showed"],
  "summary": "one sentence about the candidate's level",
  "picks": [{{"number": 1, "reason": "one short sentence: why this problem fits this candidate"}}]}}
Pick exactly {count} different numbers from the list."""
    data = ask_ai(prompt)
    chosen, reasons = [], {}
    for item in data.get("picks") or []:
        try:
            index = int(item.get("number")) - 1
        except (TypeError, ValueError):
            continue
        if 0 <= index < len(bank) and bank[index] not in chosen:
            chosen.append(bank[index])
            reasons[str(bank[index].id)] = str(item.get("reason") or "")[:300]
        if len(chosen) >= count:
            break
    for q in bank:  # AI gave too few -> fill in order
        if len(chosen) >= count:
            break
        if q not in chosen:
            chosen.append(q)
            reasons[str(q.id)] = "Added to complete the number of problems."
    return chosen, reasons, _profile(data)


# =========================================================
# ai_generate
# =========================================================

def generate_problems(ctx: dict, count: int, languages: list[str]) -> tuple[list[dict], dict]:
    prompt = f"""Write {count} coding problem(s) for a candidate's coding round, right after their spoken AI interview.
Fit them to THIS candidate: the skills and level they showed in their answers, and the job.
Beginner-level answers -> easy problems; strong, detailed answers -> medium or hard problems.
Use a real-world story from the job or from what the candidate talked about.

Rules for every problem:
- The program reads from standard input and prints to standard output.
- Exactly ONE correct output for each input (no randomness, no "any order", no floating point; integers and text only).
- Say the exact input format, output format and limits in the description, with one worked example.
- Give 7 test inputs: 2 simple examples first, then edge cases (empty / smallest / largest / tricky).
  Inputs only - NOT the outputs.
- Give a correct, simple reference solution in Python 3 that reads stdin and prints the answer, and runs in under 1 second for every input.
- Must be solvable in {max(10, 60 // max(count, 1))} minutes.

{_job_lines(ctx, languages)}
Candidate's interview answers:
{ctx['transcript'] or '(no answers were recorded)'}

Reply with JSON only:
{{"level": "beginner|intermediate|advanced",
  "skills": ["skills the candidate showed"],
  "summary": "one sentence about the candidate's level",
  "problems": [{{"title": "...", "difficulty": "easy|medium|hard",
                "description": "full statement with input/output format, limits and an example",
                "reason": "one short sentence: why this problem fits this candidate",
                "inputs": ["first test input", "..."],
                "solution_python": "python code"}}]}}"""
    data = ask_ai(prompt)
    made = []
    LAST_DROP_REASON["text"] = "" if (data.get("problems") or []) else "AI returned no problems"
    for item in (data.get("problems") or [])[:count]:
        try:
            problem = _verify_problem(item)
        except cs.CompilerError as exc:  # the code runner itself failed (key, limit, network)
            LAST_DROP_REASON["text"] = f"code runner: {exc.message}"
            print(f"[coding] AI problem dropped - {LAST_DROP_REASON['text']}")
            problem = None
        except Exception as exc:  # one bad problem does not stop the others
            LAST_DROP_REASON["text"] = f"{type(exc).__name__}: {exc}"
            print(f"[coding] AI problem dropped: {LAST_DROP_REASON['text']}")
            problem = None
        if problem:
            made.append(problem)
        elif not LAST_DROP_REASON["text"]:
            LAST_DROP_REASON["text"] = "the AI's reference solution did not run cleanly on 3 or more test inputs"
    return made, _profile(data)


def _verify_problem(item: dict) -> dict | None:
    """Run the AI's reference solution for every input -> real expected outputs."""

    title = " ".join(str(item.get("title") or "").split())[:200]
    description = str(item.get("description") or "").strip()[:8000]
    solution = str(item.get("solution_python") or "").strip()
    inputs = [str(x) for x in (item.get("inputs") or []) if isinstance(x, (str, int, float))][:8]
    if not title or len(description) < 40 or not solution or len(inputs) < 3:
        return None
    tests = []
    for stdin in inputs:
        if len(stdin.encode()) > cs.MAX_INPUT_BYTES:
            continue
        stdin = stdin if stdin.endswith("\n") else stdin + "\n"
        result = cs.run_code("python", solution, stdin)
        output = (result.get("output") or "").rstrip()
        if result.get("exit_code") not in (0, None) or (result.get("error") or "").strip() or not output:
            continue
        if result.get("truncated") or len(output) > 4000:
            continue
        tests.append({"input": stdin, "expected_output": output, "hidden": len(tests) >= 2, "weight": 1})
    if len(tests) < 3:
        return None
    difficulty = str(item.get("difficulty") or "medium").lower()
    return {
        "title": title,
        "description": description,
        "difficulty": difficulty if difficulty in ("easy", "medium", "hard") else "medium",
        "reason": str(item.get("reason") or "")[:300],
        "tests": tests,
        "solution": solution,
    }


# =========================================================
# prepare (one assignment per session)
# =========================================================

def bank(db, interview_id) -> list[CodingQuestion]:
    rows = (
        db.query(CodingQuestion)
        .filter(CodingQuestion.interview_id == interview_id)
        .order_by(CodingQuestion.position, CodingQuestion.created_at)
        .all()
    )
    return [q for q in rows if (q.source or "hr") == "hr" and q.session_id is None and q.tests]


def _fallback(db, assignment, interview_id, count, note):
    chosen = bank(db, interview_id)[:count]
    assignment.question_ids = [str(q.id) for q in chosen]
    assignment.reasons = {str(q.id): "Chosen from the interviewer's list." for q in chosen}
    assignment.status = "ready" if chosen else "failed"
    assignment.note = note[:500]


def prepare(db, session, settings: dict) -> CodingAssignment:
    """Create (once) and fill the assignment. Safe to call again."""

    from sqlalchemy.exc import IntegrityError

    assignment = db.query(CodingAssignment).filter(CodingAssignment.session_id == session.id).first()
    if assignment is None:
        assignment = CodingAssignment(
            session_id=session.id, mode=settings.get("question_mode") or "fixed",
            status="preparing", question_ids=[], reasons={}, profile={}, drafts={},
        )
        db.add(assignment)
        try:
            db.commit()
        except IntegrityError:  # another request created it at the same moment
            db.rollback()
            assignment = db.query(CodingAssignment).filter(CodingAssignment.session_id == session.id).first()
            return assignment
    if assignment.status != "preparing":
        return assignment

    count = max(1, int(settings.get("questions_count") or 1))
    languages = list(settings.get("languages") or cs.DEFAULT_LANGUAGES)
    mode = assignment.mode
    try:
        if mode == "fixed":
            _fallback(db, assignment, session.interview_id, count, "")
        elif mode == "ai_pick":
            problems = bank(db, session.interview_id)
            if len(problems) <= 1:
                _fallback(db, assignment, session.interview_id, count, "")
            else:
                ctx = candidate_context(db, session)
                chosen, reasons, profile = pick_from_bank(ctx, problems, count, languages)
                assignment.question_ids = [str(q.id) for q in chosen]
                assignment.reasons = reasons
                assignment.profile = {**profile, "answers": ctx["answers"]}
                assignment.status = "ready" if chosen else "failed"
        elif mode == "ai_generate":
            ctx = candidate_context(db, session)
            made, profile = generate_problems(ctx, count, languages)
            ids, reasons = [], {}
            for n, problem in enumerate(made):
                q = CodingQuestion(
                    id=uuid.uuid4(),
                    interview_id=session.interview_id,
                    session_id=session.id,
                    source="ai",
                    position=1000 + n,
                    title=problem["title"],
                    description=problem["description"],
                    difficulty=problem["difficulty"],
                    starter_code={"_reference_python": problem["solution"]},
                    tests=problem["tests"],
                    checker="tokens",
                    time_limit=2,
                )
                db.add(q)
                ids.append(str(q.id))
                reasons[str(q.id)] = problem["reason"] or "Written by AI for this candidate."
            # too few good problems -> top up from the HR bank
            if len(ids) < count:
                for q in bank(db, session.interview_id):
                    if len(ids) >= count:
                        break
                    ids.append(str(q.id))
                    reasons[str(q.id)] = "Chosen from the interviewer's list."
            assignment.question_ids = ids
            assignment.reasons = reasons
            assignment.profile = {**profile, "answers": ctx["answers"]}
            assignment.status = "ready" if ids else "failed"
            if not ids:
                assignment.note = (
                    "AI could not make a working problem"
                    + (f" ({LAST_DROP_REASON['text']})" if LAST_DROP_REASON["text"] else "")
                    + " and the interviewer's problem list is empty. Add at least one problem as a backup."
                )
                print(f"[coding] {assignment.note}")
        else:
            _fallback(db, assignment, session.interview_id, count, f"unknown mode {mode}")
    except Exception as exc:
        db.rollback()
        assignment = db.query(CodingAssignment).filter(CodingAssignment.session_id == session.id).first()
        print(f"[coding] AI choice failed ({mode}): {type(exc).__name__}: {exc} - using the interviewer's list")
        _fallback(db, assignment, session.interview_id, count, f"AI was not available ({type(exc).__name__}: "
                                                               f"{str(exc)[:160]}); the interviewer's problems were used.")
        if assignment.status == "failed":
            assignment.note = (f"AI was not available ({type(exc).__name__}: {str(exc)[:160]}) and the "
                               "interviewer's problem list is empty. Add at least one problem as a backup.")
    db.commit()
    return assignment


def _prepare_job(session_id, settings):
    from app.models.session import InterviewSession

    factory = session_factory
    if factory is None:
        from app.database import SessionLocal as factory  # noqa: N813
    db = factory()
    try:
        session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
        if session is not None:
            prepare(db, session, settings)
    except Exception as exc:
        print(f"[coding] prepare job failed: {type(exc).__name__}: {exc}")
    finally:
        db.close()
        with _running_lock:
            _running.discard(str(session_id))


def ensure(db, session, settings: dict) -> CodingAssignment:
    """Called by the candidate page: starts preparing in the background (once)."""

    if run_inline:
        return prepare(db, session, settings)
    assignment = db.query(CodingAssignment).filter(CodingAssignment.session_id == session.id).first()
    mode = settings.get("question_mode") or "fixed"
    count = max(1, int(settings.get("questions_count") or 1))
    # nothing for AI to choose (fixed, or the bank has no more problems than needed) -> at once
    no_choice = mode == "fixed" or (mode == "ai_pick" and len(bank(db, session.interview_id)) <= count)
    if assignment is None and no_choice:
        settings = {**settings, "question_mode": "fixed"}
        return prepare(db, session, settings)
    if assignment is None:
        from sqlalchemy.exc import IntegrityError

        assignment = CodingAssignment(
            session_id=session.id, mode=mode, status="preparing",
            question_ids=[], reasons={}, profile={}, drafts={},
        )
        db.add(assignment)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            assignment = db.query(CodingAssignment).filter(CodingAssignment.session_id == session.id).first()
    if assignment.status == "preparing":
        stale = _aware(assignment.created_at) and (_now() - _aware(assignment.created_at)).total_seconds() > PREPARE_STALE_S
        key = str(session.id)
        with _running_lock:
            busy = key in _running
            if not busy:
                _running.add(key)
        if not busy:
            if stale:  # the server restarted while preparing -> use the HR list now
                with _running_lock:
                    _running.discard(key)
                _fallback(db, assignment, session.interview_id, max(1, int(settings.get("questions_count") or 1)),
                          "Preparing took too long; the interviewer's problems were used.")
                db.commit()
            else:
                _pool.submit(_prepare_job, session.id, dict(settings))
    return assignment
