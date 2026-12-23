"""Aptitude test.

Hiring team
  GET/PUT /api/aptitude/jobs/{job_id}                     the job's test (questions, time, pass mark, on/off)
  POST    /api/aptitude/jobs/{job_id}/draft               questions written by AI (returned, not saved)
  GET     /api/aptitude/applications/{app_id}             attempts and results of one candidate
  POST    /api/aptitude/applications/{app_id}/send        e-mail the link
  POST    /api/aptitude/attempts/{id}/cancel

Candidate (no sign-in, the link is the key; correct answers are never sent)
  GET     /api/aptitude-test/{token}
  POST    /api/aptitude-test/{token}/start | /save | /submit
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.applications import application_for
from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.application import Application
from app.models.aptitude import AptitudeAttempt, AptitudeTest
from app.models.candidate import Candidate
from app.models.job import Job
from app.models.recruit_flow import AISuggestion
from app.models.user import User
from app.services import aptitude as engine
from app.services import company_access as access
from app.services import recruit_flow as flow

router = APIRouter(tags=["Aptitude test"])


def _iso(v):
    return flow.aware(v).isoformat() if v else None


def _job(db: Session, user: User, job_id, need: str = "viewer") -> Job:
    from app.api.pipeline import _job as job_for

    return job_for(db, user, job_id, need)


# ================================================================ the test

class QuestionIn(BaseModel):
    id: str | None = Field(None, max_length=40, pattern=r"^[A-Za-z0-9_-]+$")
    category: str = Field("Maths", max_length=60)
    text: str = Field(..., max_length=1000)
    options: list[str] = Field(..., max_length=6)
    answer: int = Field(..., ge=0, le=5)
    explanation: str | None = Field(None, max_length=1000)
    source: str = Field("hr", pattern="^(hr|ai)$")
    checked: bool = True


class TestIn(BaseModel):
    enabled: bool = False
    duration_min: int = Field(30, ge=5, le=180)
    pass_mark: int = Field(60, ge=1, le=100)
    link_days: int = Field(7, ge=1, le=30)
    questions: list[QuestionIn] = Field(default_factory=list, max_length=100)


def test_out(t: AptitudeTest | None) -> dict:
    if t is None:
        return {"enabled": False, "duration_min": 30, "pass_mark": 60, "link_days": 7, "questions": [], "saved": False}
    return {"enabled": t.enabled, "duration_min": t.duration_min, "pass_mark": t.pass_mark, "link_days": t.link_days,
            "questions": t.questions or [], "saved": True, "updated_at": _iso(t.updated_at)}


@router.get("/api/aptitude/jobs/{job_id}")
def get_test(job_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    job = _job(db, user, job_id)
    return {**test_out(engine.test_for(db, job.id)), "categories": list(engine.CATEGORIES)}


@router.put("/api/aptitude/jobs/{job_id}")
def save_test(job_id: UUID, body: TestIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    job = _job(db, user, job_id, "recruiter")
    questions, seen = [], set()
    for n, q in enumerate(body.questions, 1):
        text, options = q.text.strip(), [o.strip() for o in q.options]
        if not text:
            raise HTTPException(400, f"Question {n} is empty.")
        if len(options) < 2 or not all(options):
            raise HTTPException(400, f"Question {n} needs at least 2 options, none of them empty.")
        if any(len(o) > 300 for o in options):
            raise HTTPException(400, f"Question {n}: keep each option under 300 characters.")
        if len({o.lower() for o in options}) != len(options):
            raise HTTPException(400, f"Question {n} has the same option twice.")
        if q.answer >= len(options):
            raise HTTPException(400, f"Choose the correct option for question {n}.")
        qid = q.id if q.id and q.id not in seen else uuid.uuid4().hex[:12]
        seen.add(qid)
        questions.append({"id": qid, "category": q.category.strip() or "Maths", "text": text, "options": options, "answer": q.answer,
                          "explanation": (q.explanation or "").strip() or None, "source": q.source, "checked": q.checked or q.source == "hr"})
    if body.enabled and not questions:
        raise HTTPException(400, "Add at least one question before switching the test on.")
    unchecked = [str(i) for i, q in enumerate(questions, 1) if not q["checked"]]
    if body.enabled and unchecked:
        raise HTTPException(400, f"Check the answers of these AI questions first: {', '.join(unchecked[:20])}.")
    if not body.enabled:
        waiting = db.query(Application.id).filter(Application.job_id == job.id, Application.current_stage == engine.STAGE_KEY).count()
        if waiting:
            raise HTTPException(400, f"{waiting} candidate(s) are in {engine.STAGE_NAME}. Move them to another round before switching it off.")
    t = engine.test_for(db, job.id)
    if t is None:
        t = AptitudeTest(company_id=job.company_id, job_id=job.id)
        db.add(t)
    t.enabled, t.duration_min, t.pass_mark, t.link_days = body.enabled, body.duration_min, body.pass_mark, body.link_days
    t.questions, t.updated_by = questions, user.id
    db.flush()
    engine.repoint(db, job)
    db.commit()
    return get_test(job.id, db, user)


class DraftIn(BaseModel):
    count: int = Field(10, ge=1, le=20)
    categories: list[str] = Field(default_factory=lambda: list(engine.CATEGORIES), min_length=1, max_length=8)
    avoid: list[str] = Field(default_factory=list, max_length=100)


@router.post("/api/aptitude/jobs/{job_id}/draft")
def draft(job_id: UUID, body: DraftIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    job = _job(db, user, job_id, "recruiter")
    if any(c not in engine.CATEGORIES for c in body.categories):
        raise HTTPException(400, "Unknown question type.")
    return {"questions": engine.draft_questions(job, body.count, list(dict.fromkeys(body.categories)), body.avoid)}


# ================================================================ sending and results

def attempt_out(t: AptitudeAttempt, with_link: bool = True) -> dict:
    done = t.status == "submitted"
    return {"id": str(t.id), "status": t.status, "score": t.score, "correct": t.correct, "total": len(t.questions or []),
            "pass_mark": t.pass_mark, "passed": t.score >= t.pass_mark if t.score is not None else None, "timed_out": t.timed_out,
            "sent_at": _iso(t.sent_at), "expires_at": _iso(t.expires_at), "started_at": _iso(t.started_at),
            "submitted_at": _iso(t.submitted_at), "link": engine.link_for(t) if with_link and t.status == "sent" else None,
            "answers": [{"category": q.get("category"), "text": q["text"], "options": q["options"], "answer": q["answer"],
                         "chosen": (t.answers or {}).get(q["id"])} for q in t.questions] if done else []}


@router.get("/api/aptitude/applications/{app_id}")
def attempts(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id)
    if engine.sync(db, [a.company_id]):
        db.commit()
    t = engine.test_for(db, a.job_id)
    rows = (db.query(AptitudeAttempt).filter(AptitudeAttempt.application_id == a.id, AptitudeAttempt.status != "cancelled")
            .order_by(AptitudeAttempt.sent_at.desc()).all())
    try:  # viewers may read results but don't get a link that opens the test
        can_send = bool(access.company_for(db, user, a.company_id, "recruiter"))
    except HTTPException:
        can_send = False
    return {"enabled": bool(t and t.enabled), "in_round": a.current_stage == engine.STAGE_KEY, "attempts": [attempt_out(x, can_send) for x in rows]}


class SendIn(BaseModel):
    again: bool = False


@router.post("/api/aptitude/applications/{app_id}/send")
def send(app_id: UUID, body: SendIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    try:
        t = engine.send(db, user, a, body.again)
    except HTTPException as exc:
        db.commit() if exc.status_code == 409 else db.rollback()  # 409: an old attempt was closed, keep that
        raise
    for s in db.query(AISuggestion).filter(AISuggestion.application_id == a.id, AISuggestion.status == "pending",
                                           AISuggestion.kind.in_(("send_aptitude_test", "review"))).all():
        s.status, s.decided_by, s.decided_at = "approved", user.id, flow.now()
    db.commit()
    return attempt_out(t)


@router.post("/api/aptitude/attempts/{tid}/cancel")
def cancel(tid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t = db.query(AptitudeAttempt).filter(AptitudeAttempt.id == tid).with_for_update().first()
    if t is None:
        raise HTTPException(404, "Test not found.")
    a = application_for(db, user, t.application_id, "recruiter")
    if t.status != "sent":
        raise HTTPException(400, "Only a test that hasn't been started can be cancelled.")
    t.status = "cancelled"
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="aptitude_cancelled", message="Aptitude test cancelled")
    db.commit()
    return {"ok": True}


# ================================================================ the candidate's page (no sign-in)

def _page(db: Session, t: AptitudeAttempt) -> dict:
    """What the candidate may see. No score and no correct answers."""
    a = db.query(Application).filter(Application.id == t.application_id).first()
    name = db.query(Candidate.name).filter(Candidate.id == a.candidate_id).scalar()
    title = db.query(Job.title).filter(Job.id == a.job_id).scalar()
    out = {"status": t.status, "name": name, "job": title, "company": flow.company_name(db, t.company_id),
           "duration_min": t.duration_min, "total": len(t.questions or []), "expires_at": _iso(t.expires_at)}
    if t.status == "started":
        out["remaining"] = max(0, int((flow.aware(t.deadline_at) - flow.now()).total_seconds()))
        out["answers"] = t.answers or {}
        out["questions"] = [{k: q[k] for k in ("id", "category", "text", "options")} for q in t.questions]
    return out


def _open(db: Session, token: str) -> AptitudeAttempt:
    t = engine.attempt_from(db, token, lock=True)
    if engine.settle(db, t):
        db.commit()
        t = engine.attempt_from(db, token, lock=True)
    return t


@router.get("/api/aptitude-test/{token}")
def candidate_page(token: str, db: Session = Depends(get_db)):
    t = _open(db, token)
    out = _page(db, t)
    db.commit()
    return out


@router.post("/api/aptitude-test/{token}/start")
def start(token: str, db: Session = Depends(get_db)):
    t = _open(db, token)
    if t.status == "sent":
        t.status, t.started_at = "started", flow.now()
        t.deadline_at = t.started_at + timedelta(minutes=t.duration_min)
    out = _page(db, t)
    db.commit()
    return out


class AnswersIn(BaseModel):
    answers: dict[str, int] = Field(default_factory=dict, max_length=100)


def _keep(t: AptitudeAttempt, answers: dict) -> None:
    sizes = {q["id"]: len(q["options"]) for q in t.questions}
    t.answers = {k: v for k, v in answers.items() if k in sizes and 0 <= v < sizes[k]}


@router.post("/api/aptitude-test/{token}/save")
def save(token: str, body: AnswersIn, db: Session = Depends(get_db)):
    t = _open(db, token)
    if t.status == "started":
        _keep(t, body.answers)
    db.commit()
    return {"status": t.status}


@router.post("/api/aptitude-test/{token}/submit")
def submit(token: str, body: AnswersIn, db: Session = Depends(get_db)):
    t = _open(db, token)
    if t.status == "started":
        _keep(t, body.answers)
        engine.finish(db, t, timed_out=flow.now() >= flow.aware(t.deadline_at))
    elif t.status != "submitted":
        raise HTTPException(400, "This test isn't open.")
    db.commit()
    return {"status": t.status}
