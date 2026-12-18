"""
v112: CODING ASSESSMENT API  (prefix /coding)

HR (interviewer, owner of the interview):
  GET  /coding/status                                   runner configured? usage today
  GET  /coding/interviews/{id}/settings                 settings + questions (with ALL tests)
  PUT  /coding/interviews/{id}/settings
  POST /coding/interviews/{id}/questions                add a question
  PUT  /coding/questions/{qid}                          edit
  DELETE /coding/questions/{qid}
  POST /coding/questions/{qid}/check                    run a reference solution on every test
  GET  /coding/sessions/{sid}/report                    candidate's coding result + code

Candidate (own session only):
  GET  /coding/sessions/{sid}                           questions WITHOUT hidden tests
  POST /coding/sessions/{sid}/start                     the server starts the clock
  POST /coding/sessions/{sid}/run                       sample tests or own input
  POST /coding/sessions/{sid}/submit                    all tests (hidden ones too)
  POST /coding/sessions/{sid}/finish

Rules kept here:
  * hidden test cases never leave the backend
  * test cases always come from the database, never from the browser
  * time limit is checked on the server (2 min grace for the last auto-submit)
  * run / submit limits per session, and a short gap between runs
"""

from __future__ import annotations

import threading
import time
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.api.auth.auth import get_current_user
from app.coding import assign
from app.coding import compiler_service as cs
from app.coding.models import CodingAssignment, CodingQuestion, CodingRound, CodingSubmission
from app.database import get_db
from app.models.interview import Interview
from app.models.interview_configuration import InterviewConfiguration
from app.models.session import InterviewSession
from app.models.user import User

router = APIRouter(prefix="/coding", tags=["Coding assessment"])

MAX_QUESTIONS = 10
MAX_TESTS = 30
MAX_RUNS_PER_SESSION = 80
MAX_SUBMITS_PER_QUESTION = 15
MIN_GAP_S = 2.0
GRACE_S = 120
RECRUITER_ROLES = {"interviewer", "admin"}

DEFAULT_SETTINGS = {
    "enabled": False,
    "languages": list(cs.DEFAULT_LANGUAGES),
    "duration_min": 30,
    "questions_count": 1,
    "auto_evaluate": True,
    "hidden_tests": True,
    "custom_input": True,
    # v115: how each candidate's problems are chosen (see app/coding/assign.py)
    "question_mode": "ai_pick",
    # v119: anti-cheating in the coding round
    "block_paste": True,          # pasting code copied OUTSIDE the editor is blocked
    "block_copy_question": True,  # the problem text cannot be copied (to search it online)
    "require_fullscreen": True,   # the test runs in full screen
    "max_tab_leaves": 3,          # leaving the test this many times submits it (0 = never)
}

STARTER = cs.STARTER

_gap_lock = threading.Lock()
_last_run: dict[str, float] = {}


# =========================================================
# helpers
# =========================================================

def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _raise(exc: cs.CompilerError):
    headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
    raise HTTPException(exc.status_code, exc.message, headers=headers)


def _config(db: Session, interview_id) -> InterviewConfiguration | None:
    return (
        db.query(InterviewConfiguration)
        .filter(InterviewConfiguration.interview_id == interview_id)
        .first()
    )


def settings_for(db: Session, interview_id) -> dict:
    configuration = _config(db, interview_id)
    saved = ((configuration.extra_config or {}) if configuration else {}).get("coding") or {}
    merged = {**DEFAULT_SETTINGS, **{k: v for k, v in saved.items() if k in DEFAULT_SETTINGS}}
    merged["languages"] = [l for l in (merged.get("languages") or []) if cs.known_language(l)] or list(cs.DEFAULT_LANGUAGES)
    if merged.get("question_mode") not in assign.MODES:
        merged["question_mode"] = "fixed"
    return merged


def _questions(db: Session, interview_id) -> list[CodingQuestion]:
    """The interviewer's problem bank (problems AI made for one candidate are not in it)."""
    rows = (
        db.query(CodingQuestion)
        .filter(CodingQuestion.interview_id == interview_id)
        .order_by(CodingQuestion.position, CodingQuestion.created_at)
        .all()
    )
    return [q for q in rows if (q.source or "hr") == "hr" and q.session_id is None]


def _is_recruiter(user: User) -> bool:
    return (user.role or "").lower() in RECRUITER_ROLES


def _owned_interview(db: Session, user: User, interview_id) -> Interview:
    if not _is_recruiter(user):
        raise HTTPException(403, "Only interviewers can change coding questions")
    interview = db.query(Interview).filter(Interview.id == interview_id).first()
    if interview is None:
        raise HTTPException(404, "Interview not found")
    if user.role != "admin" and interview.created_by != user.id:
        raise HTTPException(403, "You can only change your own interviews")
    return interview


def _owned_question(db: Session, user: User, question_id) -> CodingQuestion:
    question = db.query(CodingQuestion).filter(CodingQuestion.id == question_id).first()
    if question is None:
        raise HTTPException(404, "Coding question not found")
    _owned_interview(db, user, question.interview_id)
    return question


def _candidate_session(db: Session, user: User, session_id) -> InterviewSession:
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if session is None:
        raise HTTPException(404, "Interview session not found")
    if user.role != "candidate" or session.candidate_id != user.id:
        raise HTTPException(403, "You can only access your own interview")
    return session


def _recruiter_session(db: Session, user: User, session_id) -> tuple[InterviewSession, Interview]:
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if session is None:
        raise HTTPException(404, "Interview session not found")
    interview = _owned_interview(db, user, session.interview_id)
    return session, interview


def _clean_tests(raw) -> list[dict]:
    tests = []
    for item in (raw or [])[:MAX_TESTS]:
        if not isinstance(item, dict):
            continue
        expected = str(item.get("expected_output") or "")
        if not expected.strip():
            continue
        try:
            weight = float(item.get("weight") or 1)
        except (TypeError, ValueError):
            weight = 1.0
        tests.append({
            "input": str(item.get("input") or "")[:cs.MAX_INPUT_BYTES],
            "expected_output": expected[:cs.MAX_INPUT_BYTES],
            "hidden": bool(item.get("hidden")),
            "weight": min(max(weight, 0.1), 100.0),
        })
    return tests


def _question_for_hr(q: CodingQuestion) -> dict:
    return {
        "id": str(q.id),
        "position": q.position,
        "title": q.title,
        "description": q.description,
        "difficulty": q.difficulty,
        "starter_code": q.starter_code or {},
        "tests": q.tests or [],
        "checker": q.checker,
        "time_limit": q.time_limit,
    }


def _round(db: Session, session_id, create=False) -> CodingRound | None:
    row = db.query(CodingRound).filter(CodingRound.session_id == session_id).first()
    if row is None and create:
        row = CodingRound(session_id=session_id, runs=0)
        db.add(row)
        db.flush()
    return row


def _remaining(row: CodingRound | None) -> int | None:
    if row is None or row.deadline_at is None:
        return None
    return max(0, int((_aware(row.deadline_at) - _now()).total_seconds()))


def _active_questions(db: Session, interview_id, settings: dict) -> list[CodingQuestion]:
    """Fixed mode: the first N problems of the bank."""
    count = max(1, int(settings.get("questions_count") or 1))
    return [q for q in _questions(db, interview_id) if q.tests][:count]


def _assignment(db: Session, session_id) -> CodingAssignment | None:
    return db.query(CodingAssignment).filter(CodingAssignment.session_id == session_id).first()


def _by_ids(db: Session, ids: list) -> list[CodingQuestion]:
    wanted = []
    for raw in ids or []:
        try:
            wanted.append(UUID(str(raw)))
        except ValueError:
            continue
    if not wanted:
        return []
    found = {q.id: q for q in db.query(CodingQuestion).filter(CodingQuestion.id.in_(wanted)).all()}
    return [found[i] for i in wanted if i in found]


def _round_questions(db: Session, session: InterviewSession, settings: dict, prepare: bool = False):
    """(questions, assignment) of THIS candidate's coding round."""

    assignment = _assignment(db, session.id)
    if assignment is None:
        row = _round(db, session.id)
        if row is not None and row.started_at is not None:
            # a round started before v115: keep the problems it started with
            chosen = _active_questions(db, session.interview_id, settings)
            assignment = CodingAssignment(
                session_id=session.id, mode="fixed", status="ready",
                question_ids=[str(q.id) for q in chosen], reasons={}, profile={}, drafts={},
            )
            db.add(assignment)
            db.commit()
        elif prepare:
            assignment = assign.ensure(db, session, settings)
        else:
            return [], None
    if assignment.status != "ready":
        return [], assignment
    return _by_ids(db, assignment.question_ids), assignment


def _tests_for_submit(q: CodingQuestion, settings: dict) -> list[dict]:
    tests = list(q.tests or [])
    if not settings.get("hidden_tests", True):
        tests = [t for t in tests if not t.get("hidden")]
    return tests


def _gap(session_id) -> None:
    key = str(session_id)
    with _gap_lock:
        now = time.monotonic()
        last = _last_run.get(key, 0.0)
        if now - last < MIN_GAP_S:
            raise HTTPException(429, "Please wait a moment before running again.", headers={"Retry-After": "2"})
        _last_run[key] = now


def _check_open(row: CodingRound | None, grace: bool = False) -> None:
    if row is None or row.started_at is None:
        raise HTTPException(409, "The coding round has not started yet")
    if row.finished_at is not None:
        raise HTTPException(409, "The coding round is already finished")
    deadline = _aware(row.deadline_at)
    if deadline is not None:
        limit = deadline + timedelta(seconds=GRACE_S if grace else 5)
        if _now() > limit:
            raise HTTPException(409, "Time is up for the coding round")


def _session_usable(session: InterviewSession) -> None:
    if (session.status or "") in ("terminated", "cancelled", "expired"):
        raise HTTPException(409, "This interview has ended")


def _last_submission(db: Session, session_id, question_id) -> CodingSubmission | None:
    return (
        db.query(CodingSubmission)
        .filter(CodingSubmission.session_id == session_id, CodingSubmission.question_id == question_id)
        .order_by(CodingSubmission.submitted_at.desc())
        .first()
    )


def _sub_dict(sub: CodingSubmission | None, with_code: bool = False) -> dict | None:
    if sub is None:
        return None
    data = {
        "id": str(sub.id),
        "language": sub.language,
        "verdict": sub.verdict,
        "score": float(sub.score or 0),
        "passed": sub.passed,
        "total": sub.total,
        "auto": bool(sub.auto),
        "submitted_at": sub.submitted_at.isoformat() if sub.submitted_at else None,
    }
    if with_code:
        data.update(
            code=sub.code,
            result=sub.result or {},
            pastes=sub.pastes,
            paste_chars=sub.paste_chars,
            seconds_spent=sub.seconds_spent,
        )
    return data


# =========================================================
# HR: status, settings, questions
# =========================================================

@router.get("/status")
def coding_status(current_user: User = Depends(get_current_user)):
    if not _is_recruiter(current_user):
        raise HTTPException(403, "Only interviewers can see this")
    return {
        "configured": cs.configured(),
        "languages": cs.languages_catalog(),
        "usage": cs.usage(),
        "message": None if cs.configured() else
        "Add ONLINECOMPILER_API_KEY=... to backend .env and restart the backend.",
    }


class CodingSettingsBody(BaseModel):
    enabled: bool = False
    languages: list[str] = Field(default_factory=lambda: list(cs.DEFAULT_LANGUAGES), max_length=80)
    duration_min: int = Field(30, ge=5, le=180)
    questions_count: int = Field(1, ge=1, le=MAX_QUESTIONS)
    auto_evaluate: bool = True
    hidden_tests: bool = True
    custom_input: bool = True
    question_mode: str = Field("ai_pick", pattern="^(fixed|ai_pick|ai_generate)$")
    block_paste: bool = True
    block_copy_question: bool = True
    require_fullscreen: bool = True
    max_tab_leaves: int = Field(3, ge=0, le=20)


@router.get("/interviews/{interview_id}/settings")
def get_settings(interview_id: UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    _owned_interview(db, current_user, interview_id)
    return {
        "settings": settings_for(db, interview_id),
        "questions": [_question_for_hr(q) for q in _questions(db, interview_id)],
        "languages": cs.languages_catalog(),
        "starter": STARTER,
        "configured": cs.configured(),
    }


@router.put("/interviews/{interview_id}/settings")
def put_settings(
    interview_id: UUID,
    body: CodingSettingsBody,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _owned_interview(db, current_user, interview_id)
    configuration = _config(db, interview_id)
    if configuration is None:
        raise HTTPException(409, "Save the interview configuration first")
    values = body.model_dump()
    values["languages"] = list(dict.fromkeys(l.lower() for l in values["languages"] if cs.known_language(l))) or list(cs.DEFAULT_LANGUAGES)
    if values["enabled"] and values["question_mode"] != "ai_generate" and not any(q.tests for q in _questions(db, interview_id)):
        raise HTTPException(
            400,
            "Add at least one coding problem with test cases before turning coding ON "
            "(or choose 'AI creates problems from the answers').",
        )
    extra = dict(configuration.extra_config or {})
    extra["coding"] = values
    configuration.extra_config = extra
    flag_modified(configuration, "extra_config")
    db.commit()
    return {"settings": settings_for(db, interview_id)}


class QuestionBody(BaseModel):
    title: str = Field(..., min_length=2, max_length=200)
    description: str = Field("", max_length=20000)
    difficulty: str = Field("medium", pattern="^(easy|medium|hard)$")
    starter_code: dict[str, str] = Field(default_factory=dict)
    tests: list[dict] = Field(default_factory=list, max_length=MAX_TESTS)
    checker: str = Field("trim", max_length=20)
    time_limit: int = Field(2, ge=1, le=10)
    position: int | None = Field(None, ge=0, le=1000)


def _apply(q: CodingQuestion, body: QuestionBody) -> None:
    q.title = body.title.strip()
    q.description = body.description
    q.difficulty = body.difficulty
    q.starter_code = {
        k: str(v)[: cs.MAX_CODE_BYTES]
        for k, v in (body.starter_code or {}).items()
        if cs.known_language(k) and str(v).strip()
    }
    q.tests = _clean_tests(body.tests)
    q.checker = body.checker if body.checker in cs.CHECKERS else "trim"
    q.time_limit = body.time_limit
    if body.position is not None:
        q.position = body.position


@router.post("/interviews/{interview_id}/questions")
def add_question(
    interview_id: UUID,
    body: QuestionBody,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _owned_interview(db, current_user, interview_id)
    existing = _questions(db, interview_id)
    if len(existing) >= MAX_QUESTIONS:
        raise HTTPException(400, f"At most {MAX_QUESTIONS} coding questions per interview")
    q = CodingQuestion(interview_id=interview_id, position=len(existing))
    _apply(q, body)
    db.add(q)
    db.commit()
    db.refresh(q)
    return _question_for_hr(q)


@router.put("/questions/{question_id}")
def edit_question(
    question_id: UUID,
    body: QuestionBody,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    q = _owned_question(db, current_user, question_id)
    _apply(q, body)
    db.commit()
    db.refresh(q)
    return _question_for_hr(q)


@router.delete("/questions/{question_id}")
def delete_question(question_id: UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    q = _owned_question(db, current_user, question_id)
    used = db.query(CodingSubmission).filter(CodingSubmission.question_id == q.id).count()
    if used:
        raise HTTPException(409, "Candidates already answered this question; it is kept for their reports")
    db.delete(q)
    db.commit()
    return {"deleted": True}


class CheckBody(BaseModel):
    language: str = Field(..., max_length=20)
    code: str = Field(..., max_length=cs.MAX_CODE_BYTES)


@router.post("/questions/{question_id}/check")
def check_reference(
    question_id: UUID,
    body: CheckBody,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """HR runs a correct solution on every test (hidden too) to prove the tests are right."""

    q = _owned_question(db, current_user, question_id)
    # HR sees every test: mark them visible in the answer
    tests = [{**t, "hidden": False} for t in (q.tests or [])]
    try:
        return cs.run_tests(body.language, body.code, tests, time_limit=q.time_limit, checker=q.checker)
    except cs.CompilerError as exc:
        _raise(exc)


# =========================================================
# CANDIDATE
# =========================================================

def _policy(db: Session, interview_id) -> dict:
    try:
        from app import features

        policy = features.monitoring_policy(_config(db, interview_id))
        return {"recording": bool(policy.get("recording")), "recording_audio": bool(policy.get("recording_audio")),
                "screen": bool(policy.get("screen"))}
    except Exception:
        return {"recording": False, "recording_audio": False, "screen": False}


def coding_only(db: Session, interview_id) -> bool:
    """v120: an interview that is ONLY a coding test (sent from Live Interview Guard)."""
    configuration = _config(db, interview_id)
    return bool(((configuration.extra_config or {}) if configuration else {}).get("coding_only"))


def _ai_done(db: Session, session: InterviewSession) -> bool:
    """The AI questions are finished - or there are none (coding-only test)."""
    if (session.status or "") == "completed":
        return True
    return (session.status or "") == "in_progress" and coding_only(db, session.interview_id)


def _round_possible(db: Session, interview_id, settings: dict) -> bool:
    """A coding round will come (AI can create problems, or there are problems to use)."""
    return settings.get("question_mode") == "ai_generate" or bool(_active_questions(db, interview_id, settings))


def candidate_view(db: Session, session: InterviewSession) -> dict:
    settings = settings_for(db, session.interview_id)
    _finalize_if_expired(db, session, settings)
    assignment = None
    questions = []
    ai_done = _ai_done(db, session)
    waiting = False
    if settings["enabled"] or _round(db, session.id) is not None:
        # v116: AI chooses the problems only AFTER the AI interview is finished
        # (it needs the answers). During the interview we only say "there is a round".
        questions, assignment = _round_questions(db, session, settings, prepare=settings["enabled"] and ai_done)
        waiting = settings["enabled"] and assignment is None and not ai_done
    preparing = bool(assignment and assignment.status == "preparing")
    row = _round(db, session.id)
    remaining = _remaining(row)
    finished = bool(row and row.finished_at)
    drafts = (assignment.drafts or {}) if assignment else {}
    out = []
    for q in questions:
        tests = q.tests or []
        samples = [
            {"input": t.get("input", ""), "expected_output": t.get("expected_output", "")}
            for t in tests if not t.get("hidden")
        ]
        starter = {lang: (q.starter_code or {}).get(lang) or cs.starter_for(lang) for lang in settings["languages"]}
        last = _last_submission(db, session.id, q.id)
        draft = drafts.get(str(q.id)) or {}
        if draft.get("code") and draft.get("language") in settings["languages"] and (
            last is None or (draft.get("at") or "") > (last.submitted_at.isoformat() if last.submitted_at else "")
        ):
            last_code, last_language = draft["code"], draft["language"]
        else:
            last_code, last_language = (last.code, last.language) if last else (None, None)
        out.append({
            "id": str(q.id),
            "title": q.title,
            "description": q.description,
            "difficulty": q.difficulty,
            "time_limit": q.time_limit,
            "starter_code": starter,
            "samples": samples,
            "hidden_count": sum(1 for t in tests if t.get("hidden")) if settings["hidden_tests"] else 0,
            "last_submission": _sub_dict(last),
            "last_code": last_code,
            "last_language": last_language,
        })
    return {
        "enabled": bool(
            (settings["enabled"] and (out or preparing or (waiting and _round_possible(db, session.interview_id, settings))))
            or (out and row is not None)
        ),
        "preparing": preparing,
        "waiting_for_interview": waiting,
        # v117: why there is no coding round (shown in the browser console)
        "off_reason": (
            None if (out or preparing or waiting) else
            "Coding assessment is OFF for this interview (Interview Controls -> Coding)" if not settings["enabled"] else
            (assignment.note or "No coding problem could be prepared") if (assignment is not None and assignment.status == "failed") else
            "Coding is ON but this interview has no saved problem with test cases"
        ),
        "ai_chosen": bool(assignment and assignment.mode != "fixed"),
        "ai_done": ai_done,
        "coding_only": coding_only(db, session.interview_id),
        "count": len(out) if out else int(settings["questions_count"]),
        **_policy(db, session.interview_id),
        "configured": cs.configured(),
        "languages": [
            {"key": k, "label": cs.language_label(k),
             "monaco": cs.LANGUAGES[k][2] if k in cs.LANGUAGES else "plaintext"}
            for k in settings["languages"]
        ],
        "duration_min": settings["duration_min"],
        "custom_input": settings["custom_input"],
        "auto_evaluate": settings["auto_evaluate"],
        # v119: anti-cheating rules for the CodePad
        "block_paste": bool(settings["block_paste"]),
        "block_copy_question": bool(settings["block_copy_question"]),
        "require_fullscreen": bool(settings["require_fullscreen"]),
        "max_tab_leaves": int(settings["max_tab_leaves"]),
        "started": bool(row and row.started_at),
        "finished": finished,
        "remaining_s": remaining,
        "questions": out,
    }


@router.get("/sessions/{session_id}")
def candidate_round(session_id: UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    session = _candidate_session(db, current_user, session_id)
    return candidate_view(db, session)


@router.post("/sessions/{session_id}/start")
def start_round(session_id: UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    session = _candidate_session(db, current_user, session_id)
    _session_usable(session)
    settings = settings_for(db, session.interview_id)
    if not _ai_done(db, session) and _round(db, session.id) is None:
        raise HTTPException(409, "Finish the AI interview questions first")
    questions, assignment = _round_questions(db, session, settings, prepare=settings["enabled"])
    if assignment is not None and assignment.status == "preparing":
        raise HTTPException(409, "Your coding problems are still being prepared - please wait a few seconds")
    if not questions:
        raise HTTPException(409, "This interview has no coding round")
    row = _round(db, session.id, create=True)
    if row.started_at is None:
        row.started_at = _now()
        row.deadline_at = row.started_at + timedelta(minutes=int(settings["duration_min"]))
        db.commit()
    return candidate_view(db, session)


class RunBody(BaseModel):
    question_id: UUID
    language: str = Field(..., max_length=20)
    code: str = Field(..., max_length=cs.MAX_CODE_BYTES)
    input: str | None = Field(None, max_length=cs.MAX_INPUT_BYTES)
    mode: str = Field("samples", pattern="^(samples|custom)$")


def _question_in_round(db, session, settings, question_id) -> CodingQuestion:
    for q in _round_questions(db, session, settings)[0]:
        if q.id == question_id:
            return q
    raise HTTPException(404, "This question is not part of your coding round")


def _language_allowed(settings, language) -> str:
    language = (language or "").lower()
    if language not in settings["languages"]:
        raise HTTPException(400, "This language is not allowed for this interview")
    return language


@router.post("/sessions/{session_id}/run")
def run_code(session_id: UUID, body: RunBody, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    session = _candidate_session(db, current_user, session_id)
    _session_usable(session)
    settings = settings_for(db, session.interview_id)
    row = _round(db, session.id)
    _check_open(row)
    q = _question_in_round(db, session, settings, body.question_id)
    language = _language_allowed(settings, body.language)
    if (row.runs or 0) >= MAX_RUNS_PER_SESSION:
        raise HTTPException(429, "You have used all code runs for this round. You can still Submit.")
    _gap(session.id)
    row.runs = (row.runs or 0) + 1
    db.commit()
    try:
        if body.mode == "custom":
            if not settings["custom_input"]:
                raise HTTPException(400, "Custom input is turned off for this interview")
            result = cs.run_code(language, body.code, body.input or "")
            return {"mode": "custom", **result, "runs_left": MAX_RUNS_PER_SESSION - row.runs}
        samples = [t for t in (q.tests or []) if not t.get("hidden")]
        if not samples:
            raise HTTPException(400, "This question has no sample tests; use your own input")
        result = cs.run_tests(language, body.code, samples, time_limit=q.time_limit, checker=q.checker)
        return {"mode": "samples", **result, "runs_left": MAX_RUNS_PER_SESSION - row.runs}
    except cs.CompilerError as exc:
        _raise(exc)


class SubmitBody(BaseModel):
    question_id: UUID
    language: str = Field(..., max_length=20)
    code: str = Field(..., max_length=cs.MAX_CODE_BYTES)
    pastes: int = Field(0, ge=0, le=10000)
    paste_chars: int = Field(0, ge=0, le=10_000_000)
    seconds_spent: int = Field(0, ge=0, le=86400)
    auto: bool = False


@router.post("/sessions/{session_id}/submit")
def submit_code(session_id: UUID, body: SubmitBody, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    session = _candidate_session(db, current_user, session_id)
    _session_usable(session)
    settings = settings_for(db, session.interview_id)
    row = _round(db, session.id)
    _check_open(row, grace=True)
    q = _question_in_round(db, session, settings, body.question_id)
    language = _language_allowed(settings, body.language)
    count = (
        db.query(CodingSubmission)
        .filter(CodingSubmission.session_id == session.id, CodingSubmission.question_id == q.id)
        .count()
    )
    if count >= MAX_SUBMITS_PER_QUESTION:
        raise HTTPException(429, "You have reached the submit limit for this question")
    if not body.code.strip():
        raise HTTPException(400, "Write some code first.")

    sub = CodingSubmission(
        session_id=session.id,
        question_id=q.id,
        language=language,
        code=body.code,
        verdict="pending",
        auto=1 if body.auto else 0,
        pastes=body.pastes,
        paste_chars=body.paste_chars,
        seconds_spent=body.seconds_spent,
        result={},
    )
    if settings["auto_evaluate"]:
        _gap(session.id)
        try:
            result = cs.run_tests(language, body.code, _tests_for_submit(q, settings), time_limit=q.time_limit, checker=q.checker)
        except cs.CompilerError as exc:
            # keep the code: HR can still read it, and it is judged again later
            sub.verdict = "not_judged"
            sub.result = {"error": exc.message}
            db.add(sub)
            db.commit()
            return {"saved": True, "judged": False, "message": exc.message, "submission": _sub_dict(sub)}
        sub.verdict = result["verdict"]
        sub.score = result["score"]
        sub.passed = result["passed"]
        sub.total = result["total"]
        sub.result = {k: result[k] for k in ("tests", "compile_error", "seconds")}
    else:
        sub.verdict = "saved"
    db.add(sub)
    db.commit()
    db.refresh(sub)
    shown = dict(sub.result or {})
    return {"saved": True, "judged": settings["auto_evaluate"], "submission": _sub_dict(sub), **shown}


class FinishBody(BaseModel):
    reason: str = Field("candidate", max_length=40)


@router.post("/sessions/{session_id}/finish")
def finish_round(session_id: UUID, body: FinishBody, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    session = _candidate_session(db, current_user, session_id)
    row = _round(db, session.id, create=True)
    if row.finished_at is None:
        row.finished_at = _now()
        timed_out = row.deadline_at is not None and _now() >= _aware(row.deadline_at)
        row.finish_reason = "time_up" if timed_out else (body.reason or "candidate")[:40]
        # v120: a coding-only test is the whole interview: it is completed now
        if (session.status or "") == "in_progress" and coding_only(db, session.interview_id):
            session.status = "completed"
            if hasattr(session, "ended_at"):
                session.ended_at = _now()
        db.commit()
    return {"finished": True, "reason": row.finish_reason}


# =========================================================
# REPORT
# =========================================================

CODING_EVENT_TYPES = ("coding_copy_question", "coding_paste_blocked", "coding_tab_left",
                      "coding_fullscreen_exit", "coding_auto_submitted")


def _coding_integrity(db: Session, session_id) -> dict:
    """v119: how often the candidate copied the problem, pasted from outside,
    left the test or left full screen (from the monitoring events)."""
    try:
        from app.models.session_review import SessionReview

        review = db.query(SessionReview).filter(SessionReview.session_id == session_id).first()
        events = (review.proctoring_events or []) if review else []
        photos = [e for e in ((review.evidence or []) if review else []) if isinstance(e, dict) and e.get("type") == "tab_left_screen"]
    except Exception:
        return {}
    counts = {t: 0 for t in CODING_EVENT_TYPES}
    for e in events:
        if isinstance(e, dict) and e.get("type") in counts:
            counts[e["type"]] += 1
    counts["tab_left_photos"] = len(photos)
    counts["flagged"] = bool(counts["coding_copy_question"] or counts["coding_paste_blocked"] or counts["coding_tab_left"])
    return counts


def summary_for_report(db: Session, session_id, interview_id) -> dict | None:
    """Coding part of the HR report; None when there was no coding round."""

    settings = settings_for(db, interview_id)
    row = _round(db, session_id)
    subs = (
        db.query(CodingSubmission)
        .filter(CodingSubmission.session_id == session_id)
        .order_by(CodingSubmission.submitted_at)
        .all()
    )
    if not settings["enabled"] and row is None and not subs:
        return None
    session = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
    if session is not None:
        _finalize_if_expired(db, session, settings)
        row = _round(db, session_id)
        subs = (
            db.query(CodingSubmission)
            .filter(CodingSubmission.session_id == session_id)
            .order_by(CodingSubmission.submitted_at)
            .all()
        )
    questions, assignment = (_round_questions(db, session, settings) if session is not None else ([], None))
    questions = list(questions)
    reasons = (assignment.reasons or {}) if assignment else {}
    seen = {q.id for q in questions}
    for sub in subs:   # a question HR removed from the round later still shows
        if sub.question_id not in seen:
            extra_q = db.query(CodingQuestion).filter(CodingQuestion.id == sub.question_id).first()
            if extra_q:
                questions.append(extra_q)
                seen.add(extra_q.id)

    items = []
    total_score = 0.0
    for q in questions:
        mine = [s for s in subs if s.question_id == q.id]
        best = max(mine, key=lambda s: (float(s.score or 0), s.submitted_at or _now())) if mine else None
        last = mine[-1] if mine else None
        score = float(best.score or 0) if best else 0.0
        total_score += score
        items.append({
            "question_id": str(q.id),
            "title": q.title,
            "difficulty": q.difficulty,
            "description": q.description or "",
            "time_limit": q.time_limit,
            "history": [
                {
                    "at": x.submitted_at.isoformat() if x.submitted_at else None,
                    "language": cs.language_label(x.language),
                    "verdict": x.verdict,
                    "passed": x.passed,
                    "total": x.total,
                    "score": float(x.score or 0),
                    "auto": bool(x.auto),
                }
                for x in mine
            ],
            "made_by_ai": (q.source or "hr") == "ai",
            "why": reasons.get(str(q.id)) or None,
            "attempts": len(mine),
            "status": (best.verdict if best else "not_submitted"),
            "score": score,
            "passed": best.passed if best else 0,
            "total": best.total if best else len(_tests_for_submit(q, settings)),
            "language": best.language if best else None,
            "language_label": cs.language_label(best.language) if best else None,
            "submitted_at": best.submitted_at.isoformat() if best and best.submitted_at else None,
            "auto_submitted": bool(best.auto) if best else False,
            "pastes": sum(s.pastes or 0 for s in mine),
            "paste_chars": max([s.paste_chars or 0 for s in mine] or [0]),
            "seconds_spent": last.seconds_spent if last else 0,
            "best": _sub_dict(best, with_code=True),
        })
    started = _aware(row.started_at) if row else None
    finished = _aware(row.finished_at) if row else None
    used_s = int((finished - started).total_seconds()) if started and finished else None
    integrity = _coding_integrity(db, session_id)
    return {
        "enabled": settings["enabled"],
        "integrity": integrity,
        "mode": assignment.mode if assignment else settings["question_mode"],
        "profile": (assignment.profile or {}) if assignment else {},
        "note": assignment.note if assignment else None,
        "preparing": bool(assignment and assignment.status == "preparing"),
        "score": round(total_score / len(items), 2) if items else 0.0,
        "questions": items,
        "started_at": started.isoformat() if started else None,
        "finished_at": finished.isoformat() if finished else None,
        "finish_reason": row.finish_reason if row else None,
        "time_used_s": used_s,
        "duration_min": settings["duration_min"],
        "runs": row.runs if row else 0,
        "status": (
            "completed" if finished else
            "in_progress" if started else
            "pending" if session is not None and (session.status or "") == "completed" else
            "not_started"
        ),
    }


@router.get("/sessions/{session_id}/report")
def coding_report(session_id: UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    session, interview = _recruiter_session(db, current_user, session_id)
    return {"coding": summary_for_report(db, session.id, interview.id)}


# =========================================================
# v115: server auto-save, pending round, expired round
# =========================================================

class DraftBody(BaseModel):
    question_id: UUID
    language: str = Field(..., max_length=40)
    code: str = Field(..., max_length=cs.MAX_CODE_BYTES)


@router.put("/sessions/{session_id}/draft")
def save_draft(session_id: UUID, body: DraftBody, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Auto-save (every few seconds while typing): the code is kept on the server too."""

    session = _candidate_session(db, current_user, session_id)
    settings = settings_for(db, session.interview_id)
    row = _round(db, session.id)
    _check_open(row, grace=True)
    q = _question_in_round(db, session, settings, body.question_id)
    language = _language_allowed(settings, body.language)
    assignment = _assignment(db, session.id)
    drafts = dict(assignment.drafts or {})
    drafts[str(q.id)] = {"language": language, "code": body.code, "at": _now().isoformat()}
    assignment.drafts = drafts
    flag_modified(assignment, "drafts")
    db.commit()
    return {"saved": True, "at": drafts[str(q.id)]["at"]}


@router.get("/pending")
def pending_round(interview_id: UUID, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """
    The candidate finished the AI interview but not the coding round (closed the
    browser, lost the network...). The lobby shows "Continue coding round".
    """

    if current_user.role != "candidate":
        return {"pending": False}
    settings = settings_for(db, interview_id)
    sessions = (
        db.query(InterviewSession)
        .filter(InterviewSession.interview_id == interview_id, InterviewSession.candidate_id == current_user.id)
        .order_by(InterviewSession.started_at.desc().nullslast())
        .limit(5)
        .all()
    )
    for session in sessions:
        if not _ai_done(db, session):
            continue
        row = _round(db, session.id)
        if row is not None and row.finished_at is not None:
            return {"pending": False, "finished": True, "session_id": str(session.id)}
        if not settings["enabled"] and row is None:
            return {"pending": False}
        _finalize_if_expired(db, session, settings)
        row = _round(db, session.id)
        if row is not None and row.finished_at is not None:
            return {"pending": False, "finished": True, "session_id": str(session.id), "reason": row.finish_reason}
        return {
            "pending": True,
            "coding_only": coding_only(db, session.interview_id),
            "session_id": str(session.id),
            "started": bool(row and row.started_at),
            "remaining_s": _remaining(row),
            "duration_min": settings["duration_min"],
            "questions": settings["questions_count"],
        }
    return {"pending": False}


def _finalize_if_expired(db: Session, session: InterviewSession, settings: dict) -> None:
    """Time is over and the candidate never came back: close the round and
    judge the last auto-saved code of every problem (marked auto-submitted)."""

    row = _round(db, session.id)
    if row is None or row.started_at is None or row.finished_at is not None or row.deadline_at is None:
        return
    if _now() <= _aware(row.deadline_at) + timedelta(seconds=GRACE_S):
        return
    row.finished_at = _aware(row.deadline_at)
    row.finish_reason = "time_up"
    assignment = _assignment(db, session.id)
    new_ids = []
    if assignment is not None:
        for qid, draft in (assignment.drafts or {}).items():
            code = (draft or {}).get("code") or ""
            if not code.strip():
                continue
            try:
                question_uuid = UUID(qid)
            except ValueError:
                continue
            last = _last_submission(db, session.id, question_uuid)
            if last is not None and last.code == code:
                continue
            sub = CodingSubmission(
                session_id=session.id, question_id=question_uuid, language=draft.get("language") or "python",
                code=code, verdict="not_judged", auto=1, result={"note": "auto-saved code, submitted when time ran out"},
            )
            db.add(sub)
            db.flush()
            new_ids.append(sub.id)
    db.commit()
    if new_ids and settings.get("auto_evaluate") and cs.configured():
        for sub_id in new_ids:
            if assign.run_inline:
                _judge_saved(sub_id)
            else:
                assign._pool.submit(_judge_saved, sub_id)


def _judge_saved(submission_id) -> None:
    factory = assign.session_factory
    if factory is None:
        from app.database import SessionLocal as factory  # noqa: N813
    db = factory()
    try:
        sub = db.query(CodingSubmission).filter(CodingSubmission.id == submission_id).first()
        if sub is None or sub.verdict != "not_judged":
            return
        q = db.query(CodingQuestion).filter(CodingQuestion.id == sub.question_id).first()
        session = db.query(InterviewSession).filter(InterviewSession.id == sub.session_id).first()
        if q is None or session is None:
            return
        settings = settings_for(db, session.interview_id)
        result = cs.run_tests(sub.language, sub.code, _tests_for_submit(q, settings), time_limit=q.time_limit, checker=q.checker)
        sub.verdict = result["verdict"]
        sub.score = result["score"]
        sub.passed = result["passed"]
        sub.total = result["total"]
        sub.result = {k: result[k] for k in ("tests", "compile_error", "seconds")}
        db.commit()
    except Exception as exc:
        print(f"[coding] judging saved code failed: {type(exc).__name__}: {exc}")
    finally:
        db.close()
