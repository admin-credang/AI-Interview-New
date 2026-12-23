"""v125 Phase 4 + 5: dynamic pipeline and AI automation inbox.

  GET    /api/pipeline/stages?company_id=&job_id=     effective stages (job's own or company default)
  PUT    /api/pipeline/stages                         save stages (company default or a job's own)
  DELETE /api/pipeline/stages?job_id=                 job goes back to the company default
  GET    /api/pipeline/board?job_id=                  kanban columns with applications
  POST   /api/pipeline/applications/{id}/move         move to a stage (history, mails, automation)
  GET    /api/pipeline/applications/{id}/history      stage history

  GET    /api/ai-inbox                                AI suggestions waiting for a recruiter
  POST   /api/ai-inbox/{id}/approve                   do what it suggests (always a human click)
  POST   /api/ai-inbox/{id}/dismiss
  POST   /api/ai-inbox/jobs/{job_id}/screen           re-screen everyone in the first stage
  POST   /api/ai-inbox/sync                           pull AI interview results now
"""

from __future__ import annotations

import base64
import binascii
from datetime import timezone
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.applications import application_for
from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.application import Application
from app.models.aptitude import AptitudeAttempt
from app.models.candidate import Candidate
from app.models.job import Job
from app.models.recruit_flow import (STAGE_ACTIONS, STAGE_KINDS, AISuggestion, InterviewSchedule, PipelineStage,
                                     StageMove)
from app.models.user import User
from app.services import company_access as access
from app.services import recruit_flow as flow
from app.services import aptitude
from app.services.aptitude import STAGE_KEY as APTITUDE_KEY

router = APIRouter(prefix="/api/pipeline", tags=["Pipeline"])
ai_router = APIRouter(prefix="/api/ai-inbox", tags=["AI automation"])


def _job(db, user, job_id, need="viewer") -> Job:
    job = db.query(Job).filter(Job.id == job_id).first()
    if job is None:
        raise HTTPException(404, "Job not found.")
    access.company_for(db, user, job.company_id, need)
    return job


# ================================================================ AI interviews to choose from

@router.get("/ai-interviews")
def my_ai_interviews(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """The recruiter's own AI interviews, for "Send AI interview" and stage automation."""
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration

    access.require_recruiter(user)
    q = (db.query(Interview, InterviewConfiguration.extra_config)
         .outerjoin(InterviewConfiguration, InterviewConfiguration.interview_id == Interview.id))
    if user.role != "admin":
        q = q.filter(Interview.created_by == user.id)
    return {"interviews": [
        {"id": str(iv.id), "title": iv.title, "status": iv.status}
        for iv, extra in q.order_by(Interview.created_at.desc()).limit(200).all()
        if not (extra or {}).get("coding_only")  # hidden coding tests from Live Guard
    ]}


# ================================================================ stages

@router.get("/stages")
def get_stages(company_id: UUID | None = None, job_id: UUID | None = None,
               db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if job_id:
        job = _job(db, user, job_id)
        rows, own = flow.saved_stages_for_job(db, job), flow.job_has_own(db, job.id)
        cid = job.company_id
    elif company_id:
        cid = access.company_for(db, user, company_id).id
        rows, own = flow.company_stages(db, cid), False
    else:
        raise HTTPException(400, "Pass company_id or job_id.")
    db.commit()
    return {"company_id": str(cid), "job_id": str(job_id) if job_id else None, "job_own": own,
            "stages": [flow.stage_dict(s) for s in rows]}


class StageIn(BaseModel):
    key: str | None = Field(None, max_length=60)
    name: str = Field(..., min_length=1, max_length=120)
    kind: str = "other"
    color: str | None = Field(None, max_length=20)
    automation: dict = Field(default_factory=dict)


class StagesIn(BaseModel):
    company_id: UUID
    job_id: UUID | None = None
    stages: list[StageIn] = Field(..., min_length=3, max_length=20)


def _clean_automation(kind: str, a: dict) -> dict:
    action = a.get("action") or "none"
    if action not in STAGE_ACTIONS:
        raise HTTPException(400, f"Unknown automation: {action}")
    out = {"action": action, "notify_candidate": bool(a.get("notify_candidate")),
           "require_approval": bool(a.get("require_approval", True))}
    for k in ("pass_score", "auto_advance_score", "reject_below"):
        if a.get(k) not in (None, ""):
            v = int(a[k])
            if not 0 <= v <= 100:
                raise HTTPException(400, "Scores must be between 0 and 100.")
            out[k] = v
    if a.get("due_days") not in (None, ""):
        d = int(a["due_days"])
        if not 1 <= d <= 60:
            raise HTTPException(400, "Assignment due time must be 1-60 days.")
        out["due_days"] = d
    for k, n in (("interview_id", 60), ("interview_kind", 20), ("email_subject", 200), ("email_body", 4000),
                 ("brief", 10000), ("assignment_title", 200)):
        if a.get(k):
            out[k] = str(a[k])[:n]
    if action == "send_ai_interview" and out.get("interview_id"):
        try:
            UUID(out["interview_id"])
        except ValueError:
            raise HTTPException(400, "Pick a valid AI interview.") from None
    return out


@router.put("/stages")
def save_stages(body: StagesIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    company = access.company_for(db, user, body.company_id, "recruiter")
    job = None
    if body.job_id:
        job = _job(db, user, body.job_id, "recruiter")
        if job.company_id != company.id:
            raise HTTPException(400, "This job belongs to another company.")
    kinds = [s.kind for s in body.stages]
    if any(k not in STAGE_KINDS for k in kinds):
        raise HTTPException(400, "Unknown stage type.")
    if body.stages[0].kind != "applied" or kinds.count("applied") != 1:
        raise HTTPException(400, "The first stage must be the only 'Applied' stage.")
    if kinds.count("hired") != 1 or kinds.count("rejected") != 1:
        raise HTTPException(400, "Keep exactly one 'Hired' stage and one 'Rejected' stage.")
    if kinds.count("onboarding") > 1:
        raise HTTPException(400, "Keep only one 'Onboarding' stage.")
    names = [s.name.strip().lower() for s in body.stages]
    if len(set(names)) != len(names):
        raise HTTPException(400, "Two stages have the same name.")

    q = db.query(PipelineStage).filter(PipelineStage.company_id == company.id)
    q = q.filter(PipelineStage.job_id == job.id) if job else q.filter(PipelineStage.job_id.is_(None))
    existing = {s.key: s for s in q.all()}
    keys, used = [], set()
    for s in body.stages:
        k = flow.slug(s.key) if s.key else flow.slug(s.name)
        base, i = k, 2
        while k in used:
            k, i = f"{base}_{i}", i + 1
        used.add(k)
        keys.append(k)

    # stages that still hold candidates can't be removed
    if job:
        apps_q = db.query(Application.current_stage).filter(Application.job_id == job.id)
    else:
        own_jobs = [r[0] for r in db.query(PipelineStage.job_id).filter(PipelineStage.company_id == company.id,
                                                                         PipelineStage.job_id.isnot(None)).distinct()]
        apps_q = db.query(Application.current_stage).filter(Application.company_id == company.id)
        if own_jobs:
            apps_q = apps_q.filter(Application.job_id.notin_(own_jobs))
    gone = {r[0] for r in apps_q.distinct().all()} - set(keys) - {APTITUDE_KEY}
    if gone:
        raise HTTPException(400, f"Move candidates out of these stages before removing them: {', '.join(sorted(gone))}.")

    for k, row in existing.items():
        if k not in keys:
            db.delete(row)
    db.flush()
    for i, (k, s) in enumerate(zip(keys, body.stages)):
        row = existing.get(k)
        if row is None:
            row = PipelineStage(company_id=company.id, job_id=job.id if job else None, key=k)
            db.add(row)
        row.name, row.kind, row.color, row.position = s.name.strip(), s.kind, s.color, i
        row.automation = _clean_automation(s.kind, s.automation or {})
    db.commit()
    return get_stages(company_id=company.id if not job else None, job_id=job.id if job else None, db=db, user=user)


@router.delete("/stages")
def reset_job_stages(job_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    job = _job(db, user, job_id, "recruiter")
    company_keys = {s.key for s in flow.company_stages(db, job.company_id)}
    in_use = {r[0] for r in db.query(Application.current_stage).filter(Application.job_id == job.id).distinct()}
    if in_use - company_keys - {APTITUDE_KEY}:
        raise HTTPException(400, "Some candidates are in stages the company pipeline doesn't have. Move them first.")
    db.query(PipelineStage).filter(PipelineStage.job_id == job.id).delete()
    db.commit()
    return {"ok": True}


# ================================================================ board

@router.get("/board")
def board(job_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    job = _job(db, user, job_id)
    try:
        if flow.sync_ai(db, [job.company_id]):
            db.commit()
    except Exception as exc:  # noqa: BLE001 - board must still load
        db.rollback()
        print("pipeline: AI sync skipped:", exc)
    stages = flow.stages_for_job(db, job)
    apps = db.query(Application).filter(Application.job_id == job.id).all()
    cands = {c.id: c for c in db.query(Candidate).filter(Candidate.id.in_([a.candidate_id for a in apps] or [None])).all()}
    last_move = {}
    for m in db.query(StageMove).filter(StageMove.application_id.in_([a.id for a in apps] or [None])).all():
        if m.application_id not in last_move or flow.aware(m.created_at) > flow.aware(last_move[m.application_id]):
            last_move[m.application_id] = m.created_at
    scheds = {}
    for r in db.query(InterviewSchedule).filter(InterviewSchedule.application_id.in_([a.id for a in apps] or [None])).all():
        scheds.setdefault(r.application_id, []).append(r)
    tests = {}
    for t in (db.query(AptitudeAttempt.application_id, AptitudeAttempt.status, AptitudeAttempt.score, AptitudeAttempt.pass_mark)
              .filter(AptitudeAttempt.application_id.in_([a.id for a in apps] or [None]), AptitudeAttempt.status != "cancelled")
              .order_by(AptitudeAttempt.sent_at).all()):
        tests[t.application_id] = {"status": t.status, "score": t.score, "passed": t.score >= t.pass_mark if t.score is not None else None}
    pending = {}
    for s in db.query(AISuggestion).filter(AISuggestion.application_id.in_([a.id for a in apps] or [None]),
                                           AISuggestion.status == "pending").all():
        pending[s.application_id] = pending.get(s.application_id, 0) + 1
    now = flow.now()
    cols = {s.key: [] for s in stages}
    unknown = []
    # v127: rounds added for one candidate get their own column while someone is in them
    from app.models.recruit_extra import ApplicationRound

    extra_cols = []
    for x in db.query(ApplicationRound).filter(ApplicationRound.application_id.in_([a.id for a in apps] or [None])).all():
        app_ = next(a for a in apps if a.id == x.application_id)
        if app_.current_stage == x.key and x.key not in cols:
            cols[x.key] = []
            extra_cols.append((x.after_key, {"id": str(x.id), "key": x.key, "name": x.name, "kind": x.kind, "position": 0,
                                             "color": "brand", "automation": x.automation or {}, "job_id": None, "extra": True}))
    for a in apps:
        c = cands.get(a.candidate_id)
        rs = scheds.get(a.id, [])
        upcoming = sorted([r for r in rs if r.status == "scheduled" and r.start_at and flow.aware(r.start_at) > now],
                          key=lambda r: flow.aware(r.start_at))
        ai = next((r for r in sorted(rs, key=lambda r: flow.aware(r.created_at), reverse=True) if r.kind == "ai_interview"), None)
        since = flow.aware(last_move.get(a.id) or a.applied_at)
        card = {
            "id": str(a.id), "candidate_id": str(a.candidate_id), "name": c.name if c else "?",
            "email": c.email if c else "", "title": c.current_title if c else None,
            "experience_years": c.experience_years if c else None,
            "match_score": a.match_score, "status": a.status, "stage": a.current_stage,
            "days_in_stage": max(0, (now - since).days) if since else 0,
            "next_interview": flow.aware(upcoming[0].start_at).isoformat() if upcoming else None,
            "ai_interview": {"status": ai.status, "score": ai.ai_score,
                             "session_id": str(ai.session_id) if ai.session_id else None} if ai else None,
            "aptitude": tests.get(a.id),
            "suggestions": pending.get(a.id, 0),
        }
        (cols[a.current_stage] if a.current_stage in cols else unknown).append(card)
    for v in cols.values():
        v.sort(key=lambda x: -(x["match_score"] or -1))
    return {
        "job": {"id": str(job.id), "title": job.title, "company_id": str(job.company_id),
                "company_name": flow.company_name(db, job.company_id), "status": job.status},
        "job_own": flow.job_has_own(db, job.id),
        "columns": _with_extra_cols([{**flow.stage_dict(s), "applications": cols[s.key]} for s in stages], extra_cols, cols),
        "unknown": unknown,
    }


def _with_extra_cols(columns, extra_cols, cols):
    for after, d in extra_cols:
        i = next((n for n, c in enumerate(columns) if c["key"] == after), len(columns) - 3)
        columns.insert(i + 1, {**d, "applications": cols[d["key"]]})
    return columns


class MoveIn(BaseModel):
    to_stage: str = Field(..., min_length=1, max_length=60)
    note: str | None = Field(None, max_length=1000)
    notify_candidate: bool | None = None


@router.post("/applications/{app_id}/move")
def move_application(app_id: UUID, body: MoveIn, background_tasks: BackgroundTasks,
                     db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    flow.move(db, user, a, body.to_stage, note=body.note, notify_candidate=body.notify_candidate,
              background_tasks=background_tasks)
    db.commit()
    return {"ok": True, "stage": a.current_stage, "status": a.status}


@router.get("/applications/{app_id}/history")
def history(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id)
    job = db.query(Job).filter(Job.id == a.job_id).first()
    names = {s.key: s.name for s in flow.stages_for_app(db, a, job)}
    rows = db.query(StageMove).filter(StageMove.application_id == a.id).order_by(StageMove.created_at).all()
    users = {u.id: (u.name or u.email)
             for u in db.query(User).filter(User.id.in_([r.actor_id for r in rows if r.actor_id] or [None])).all()}
    return {"current": a.current_stage, "moves": [
        {"from": r.from_stage, "from_name": names.get(r.from_stage, r.from_stage), "to": r.to_stage,
         "to_name": names.get(r.to_stage, r.to_stage), "note": r.note, "actor_kind": r.actor_kind,
         "actor": users.get(r.actor_id), "at": flow.aware(r.created_at).isoformat()} for r in rows]}


# ================================================================ AI inbox

def _suggestion_out(db, s: AISuggestion, cache: dict) -> dict:
    a = cache.get(s.application_id) or db.query(Application).filter(Application.id == s.application_id).first()
    cache[s.application_id] = a
    cand = db.query(Candidate.name, Candidate.email, Candidate.id).filter(Candidate.id == a.candidate_id).first()
    job = db.query(Job.title, Job.id).filter(Job.id == a.job_id).first()
    return {"id": str(s.id), "kind": s.kind, "source": s.source, "title": s.title, "reason": s.reason,
            "payload": s.payload or {}, "status": s.status, "created_at": flow.aware(s.created_at).isoformat(),
            "application_id": str(a.id), "candidate_id": str(cand.id), "candidate_name": cand.name,
            "candidate_email": cand.email, "job_id": str(job.id), "job_title": job.title,
            "match_score": a.match_score, "stage": a.current_stage, "company_id": str(a.company_id)}


@ai_router.get("")
def inbox(company_id: UUID | None = None, status: str = "pending", job_id: UUID | None = None,
          db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
    try:
        if flow.sync_ai(db, ids):
            db.commit()
    except Exception as exc:  # noqa: BLE001
        db.rollback()
        print("ai-inbox: AI sync skipped:", exc)
    q = db.query(AISuggestion).filter(AISuggestion.company_id.in_(ids or [None]))
    if status != "all":
        q = q.filter(AISuggestion.status == status)
    if job_id:
        q = q.join(Application, Application.id == AISuggestion.application_id).filter(Application.job_id == job_id)
    cache: dict = {}
    return [_suggestion_out(db, s, cache) for s in q.order_by(AISuggestion.created_at.desc()).limit(500).all()]


class ApproveIn(BaseModel):
    interview_id: UUID | None = None
    notify_candidate: bool = False
    note: str | None = Field(None, max_length=1000)


def _suggestion(db, user, sid) -> tuple[AISuggestion, Application]:
    s = db.query(AISuggestion).filter(AISuggestion.id == sid).first()
    if s is None:
        raise HTTPException(404, "Suggestion not found.")
    a = application_for(db, user, s.application_id, "recruiter")
    if s.status != "pending":
        raise HTTPException(400, "This suggestion was already handled.")
    return s, a


def close_suggestion(db, user, s: AISuggestion, status="approved") -> None:
    s.status, s.decided_by, s.decided_at = status, user.id, flow.now()


@ai_router.post("/{sid}/approve")
def approve(sid: UUID, body: ApproveIn, background_tasks: BackgroundTasks,
            db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    s, a = _suggestion(db, user, sid)
    note = (body.note or "").strip() or f"Approved AI suggestion: {s.title}"
    job = db.query(Job).filter(Job.id == a.job_id).first()
    stages = flow.stages_for_app(db, a, job)
    result = {"ok": True}
    if s.kind == "advance":
        to = (s.payload or {}).get("to_stage")
        if not flow.stage_of(stages, to):
            raise HTTPException(400, "That stage no longer exists.")
        close_suggestion(db, user, s)
        flow.move(db, user, a, to, note=note, background_tasks=background_tasks)
    elif s.kind == "reject":
        rej = next(x for x in stages if x.kind == "rejected")
        close_suggestion(db, user, s)
        flow.move(db, user, a, rej.key, note=note, notify_candidate=body.notify_candidate, background_tasks=background_tasks)
    elif s.kind == "review":
        close_suggestion(db, user, s)
        a.status = "needs_review"
        access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
                   action="needs_review", message=f"{job.title}: marked for review · {note}")
    elif s.kind == "send_ai_interview":
        iv = body.interview_id or (s.payload or {}).get("interview_id")
        if not iv:
            raise HTTPException(400, "Choose the AI interview to send.")
        row = flow.send_ai_interview(db, user, a, iv, (s.payload or {}).get("stage"), background_tasks)
        close_suggestion(db, user, s)
        result["link"] = row.meeting_link
    elif s.kind == "send_aptitude_test":
        aptitude.send(db, user, a, again=False)
        close_suggestion(db, user, s)
    elif s.kind == "send_assignment":
        cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
        st = flow.stage_of(stages, (s.payload or {}).get("stage") or a.current_stage)
        flow.send_assignment(db, user, a, st, cand, job)
        close_suggestion(db, user, s)
    else:
        raise HTTPException(400, "Use the Schedule / Offer form for this suggestion.")
    db.commit()
    return result


@ai_router.post("/{sid}/dismiss")
def dismiss(sid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    s, a = _suggestion(db, user, sid)
    close_suggestion(db, user, s, "dismissed")
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="suggestion_dismissed", message=f"Dismissed AI suggestion: {s.title}")
    db.commit()
    return {"ok": True}


@ai_router.post("/jobs/{job_id}/screen")
def screen_job(job_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    job = _job(db, user, job_id, "recruiter")
    n = 0
    for a in db.query(Application).filter(Application.job_id == job.id).all():
        if flow.screen(db, a):
            n += 1
    db.commit()
    return {"ok": True, "suggestions": n}


@ai_router.post("/sync")
def sync(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    n = flow.sync_ai(db, access.my_company_ids(db, user))
    db.commit()
    return {"ok": True, "updated": n}


# ================================================================ resumes straight into a job's pipeline

class ResumeIntakeIn(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    content_base64: str = Field(..., min_length=10)
    # only needed when they can't be read from the resume
    name: str | None = Field(None, max_length=160)
    email: str | None = Field(None, max_length=254)


@router.post("/jobs/{job_id}/resumes", status_code=201)
def add_resume(job_id: UUID, body: ResumeIntakeIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """One resume -> candidate + application + ATS score. Never overwrites somebody already in this job."""
    from app.api.candidates import MAX_RESUME, apply_to_job, store_resume
    from app.services import resume_parsing
    from app.services.email_ownership import owns_email
    from app.services.resume_service import ResumeError, extract_resume_text

    job = _job(db, user, job_id, "recruiter")
    if job.status in ("closed", "archived"):
        raise HTTPException(400, f"This job is {job.status}.")
    try:
        data = base64.b64decode(body.content_base64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(422, "The file could not be read.") from None
    if len(data) > MAX_RESUME:
        raise HTTPException(413, "The file is too large (maximum 5 MB).")
    try:
        text = extract_resume_text(data)
    except ResumeError as exc:
        raise HTTPException(422, str(exc)) from None

    found = resume_parsing.parse_rules(text)
    email = (body.email or found.get("email") or "").strip().lower()
    if not flow.EMAIL_RE.match(email):
        raise HTTPException(422, "No e-mail address found in this resume. Type it in and try again.")
    name = (body.name or found.get("name") or email.split("@")[0]).strip()[:160]

    cand = db.query(Candidate).filter(Candidate.company_id == job.company_id, func.lower(Candidate.email) == email).first()
    if cand and db.query(Application.id).filter(Application.candidate_id == cand.id, Application.job_id == job.id).first():
        raise HTTPException(409, f"{cand.name} ({email}) is already in this pipeline.")
    if cand is None:
        login = db.query(User).filter(func.lower(User.email) == email).first()
        cand = Candidate(company_id=job.company_id, name=name, email=email, source="Resume upload", created_by=user.id,
                         user_id=login.id if login and login.role == "candidate" and owns_email(db, login) else None)
        db.add(cand)
        db.flush()
        access.log(db, company_id=job.company_id, candidate_id=cand.id, actor=user, action="created",
                   message=f"Candidate added from a resume by {user.name}")
    store_resume(db, cand, body.filename, data, actor=user)
    a = apply_to_job(db, user, cand, job, source="Resume upload")
    db.commit()
    return {"application_id": str(a.id), "candidate_id": str(cand.id), "name": cand.name, "email": cand.email,
            "match_score": a.match_score, "match_details": a.match_details or {}, "stage": a.current_stage}


_ = timezone  # (kept for type hints in callers)
