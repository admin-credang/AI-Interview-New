"""v124 Phase 3: Candidate Management (ATS).

  POST /api/candidates                    add a candidate (optionally apply to a job)
  GET  /api/candidates                    list (?company_id= &q= &skill= &job_id=)
  GET  /api/candidates/{id}               profile + applications
  PUT  /api/candidates/{id}               update profile
  POST /api/candidates/{id}/resume        upload PDF / DOCX (base64 JSON, like the existing resume upload)
                                          -> text -> AI skills / experience / education -> job matching
  GET  /api/candidates/{id}/resume        download the resume (permission checked)
  GET  /api/candidates/{id}/activity      audit trail
"""

from __future__ import annotations

import base64
import binascii
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session, undefer

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.recruit_flow import StageMove
from app.models.application import Application
from app.models.candidate import Candidate, CandidateActivity
from app.models.company import Company
from app.models.job import Job
from app.models.user import User
from app.schemas.candidate import ActivityOut, CandidateIn, CandidateOut, CandidateUpdate
from app.services import company_access as access
from app.services.email_ownership import owns_email
from app.services import resume_parsing
from app.services.resume_service import ResumeError, clean_filename, extract_resume_text

router = APIRouter(prefix="/api/candidates", tags=["Candidates"])

MAX_RESUME = 5 * 1024 * 1024


def candidate_for(db: Session, user, candidate_id, need: str = "viewer") -> Candidate:
    c = db.query(Candidate).filter(Candidate.id == candidate_id).first()
    if c is None:
        raise HTTPException(404, "Candidate not found.")
    access.company_for(db, user, c.company_id, need)
    return c


def _apps(db: Session, c: Candidate) -> list[dict]:
    rows = db.query(Application, Job.title).join(Job, Job.id == Application.job_id).filter(Application.candidate_id == c.id).all()
    return [{
        "id": str(a.id), "job_id": str(a.job_id), "job_title": t, "status": a.status, "current_stage": a.current_stage,
        "match_score": a.match_score, "match_details": a.match_details or {}, "final_decision": a.final_decision,
        "applied_at": a.applied_at.isoformat() if a.applied_at else None,
    } for a, t in rows]


def _out(db: Session, c: Candidate, with_apps: bool = True) -> CandidateOut:
    out = CandidateOut.model_validate(c)
    out.company_name = db.query(Company.name).filter(Company.id == c.company_id).scalar()
    out.applications = _apps(db, c) if with_apps else []
    return out


def apply_to_job(db: Session, user, cand: Candidate, job: Job, source: str | None = None, actor_kind="recruiter") -> Application:
    if job.company_id != cand.company_id:
        raise HTTPException(400, "The job and the candidate belong to different companies.")
    if job.status in ("closed", "archived"):
        raise HTTPException(400, f"This job is {job.status}.")
    if db.query(Application).filter(Application.candidate_id == cand.id, Application.job_id == job.id).first():
        raise HTTPException(409, "This candidate has already applied to this job.")
    text = db.query(Candidate.resume_text).filter(Candidate.id == cand.id).scalar()
    score, details = resume_parsing.match(job, cand, text)
    from app.services import recruit_flow

    first = recruit_flow.first_stage(recruit_flow.stages_for_job(db, job))
    a = Application(candidate_id=cand.id, job_id=job.id, company_id=cand.company_id, status="active",
                    current_stage=first.key, match_score=score, match_details=details, source=source)
    db.add(a)
    db.flush()
    access.log(db, company_id=cand.company_id, candidate_id=cand.id, application_id=a.id, actor=user, actor_kind=actor_kind,
               action="applied", message=f"Applied for {job.title}" + (f" · match {score}%" if score is not None else ""),
               details={"job_id": str(job.id), "match_score": score})
    db.add(StageMove(application_id=a.id, company_id=a.company_id, from_stage=None, to_stage=first.key,
                     actor_id=getattr(user, "id", None), actor_kind=actor_kind, note="Applied"))
    recruit_flow.screen(db, a)  # v125: AI screening suggestion (recruiter decides)
    return a


def rematch_all(db: Session, cand: Candidate) -> None:
    text = db.query(Candidate.resume_text).filter(Candidate.id == cand.id).scalar()
    for a in db.query(Application).filter(Application.candidate_id == cand.id).all():
        job = db.query(Job).filter(Job.id == a.job_id).first()
        if job:
            a.match_score, a.match_details = resume_parsing.match(job, cand, text)
            from app.services import recruit_flow

            recruit_flow.screen(db, a)


@router.post("", response_model=CandidateOut, status_code=201)
def create_candidate(body: CandidateIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    company = access.company_for(db, user, body.company_id, "recruiter")
    if db.query(Candidate).filter(Candidate.company_id == company.id, func.lower(Candidate.email) == body.email).first():
        raise HTTPException(409, "A candidate with this email already exists in this company.")
    job = None
    if body.job_id:
        job = db.query(Job).filter(Job.id == body.job_id, Job.company_id == company.id).first()
        if job is None:
            raise HTTPException(404, "Job not found.")
    data = body.model_dump(exclude={"job_id"})
    person = db.query(User).filter(func.lower(User.email) == body.email).first()
    c = Candidate(**data, created_by=user.id, user_id=person.id if person and person.role == "candidate" and owns_email(db, person) else None)
    db.add(c)
    db.flush()
    access.log(db, company_id=company.id, candidate_id=c.id, actor=user, action="created",
               message=f"Candidate added by {user.name}")
    if job:
        apply_to_job(db, user, c, job, source=body.source)
    db.commit()
    db.refresh(c)
    return _out(db, c)


@router.get("", response_model=list[CandidateOut])
def list_candidates(
    company_id: UUID | None = None,
    job_id: UUID | None = None,
    q: str | None = Query(None, max_length=100),
    skill: str | None = Query(None, max_length=60),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
    if not ids:
        return []
    query = db.query(Candidate).filter(Candidate.company_id.in_(ids))
    if job_id:
        query = query.join(Application, Application.candidate_id == Candidate.id).filter(Application.job_id == job_id)
    if q:
        like = f"%{q.strip()}%"
        query = query.filter((Candidate.name.ilike(like)) | (Candidate.email.ilike(like)) | (Candidate.current_title.ilike(like)))
    rows = query.order_by(Candidate.created_at.desc()).limit(1000).all()
    if skill:
        want = resume_parsing.norm_skill(skill)
        rows = [c for c in rows if any(resume_parsing.norm_skill(s) == want for s in (c.skills or []))]
    return [_out(db, c) for c in rows]


@router.get("/{candidate_id}", response_model=CandidateOut)
def get_candidate(candidate_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _out(db, candidate_for(db, user, candidate_id))


@router.put("/{candidate_id}", response_model=CandidateOut)
def update_candidate(candidate_id: UUID, body: CandidateUpdate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = candidate_for(db, user, candidate_id, "recruiter")
    data = body.model_dump(exclude_unset=True)
    if data.get("email") and data["email"] != c.email:
        if db.query(Candidate).filter(Candidate.company_id == c.company_id, func.lower(Candidate.email) == data["email"], Candidate.id != c.id).first():
            raise HTTPException(409, "Another candidate in this company has this email.")
    for k, v in data.items():
        if k == "name" and not (v or "").strip():
            raise HTTPException(400, "Candidate name can't be empty.")
        setattr(c, k, v)
    if {"skills", "experience_years"} & set(data):
        rematch_all(db, c)
    access.log(db, company_id=c.company_id, candidate_id=c.id, actor=user, action="updated",
               message="Profile updated: " + ", ".join(sorted(data)) if data else "Profile saved")
    db.commit()
    db.refresh(c)
    return _out(db, c)


class ResumeBody(BaseModel):
    filename: str = Field(..., max_length=200)
    content_base64: str = Field(..., max_length=7_200_000)
    overwrite_profile: bool = False  # True: replace fields already filled in


def store_resume(db: Session, c: Candidate, filename: str, data: bytes, overwrite: bool = False, actor=None,
                 actor_kind: str = "recruiter") -> None:
    """v127: used by every resume upload."""
    try:
        text = extract_resume_text(data)
    except ResumeError as exc:
        raise HTTPException(422, str(exc)) from None
    profile, parsed_by = resume_parsing.parse_profile(text)

    c.resume_filename = clean_filename(filename)
    c.resume_content_type = "application/pdf" if data.startswith(b"%PDF-") else \
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    c.resume_size = len(data)
    c.resume_data = data
    c.resume_text = text
    c.resume_parsed_by = parsed_by
    c.resume_uploaded_at = datetime.now(timezone.utc)
    from app.services import recruit_flow

    recruit_flow.refresh_resume(db, c)
    filled = []
    for field in ("phone", "location", "linkedin_url", "current_title", "experience_years", "summary"):
        v = profile.get(field)
        if v not in (None, "", []) and (overwrite or getattr(c, field) in (None, "", [])):
            setattr(c, field, v)
            filled.append(field)
    if profile.get("skills"):
        merged = list(c.skills or []) if not overwrite else []
        seen = {resume_parsing.norm_skill(s) for s in merged}
        for s in profile["skills"]:
            if resume_parsing.norm_skill(s) not in seen:
                merged.append(s)
                seen.add(resume_parsing.norm_skill(s))
        c.skills = merged[:50]
        filled.append("skills")
    if profile.get("education") and (overwrite or not c.education):
        c.education = profile["education"]
        filled.append("education")
    db.flush()
    rematch_all(db, c)
    access.log(db, company_id=c.company_id, candidate_id=c.id, actor=actor, actor_kind=actor_kind,
               action="resume_uploaded", message=f'Resume "{c.resume_filename}" uploaded · read by {"AI" if parsed_by == "ai" else "rules"}'
               + (f" · filled {', '.join(filled)}" if filled else ""),
               details={"parsed_by": parsed_by, "filled": filled, "skills_found": len(profile.get("skills") or [])})


@router.post("/{candidate_id}/resume", response_model=CandidateOut)
def upload_resume(candidate_id: UUID, body: ResumeBody, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = candidate_for(db, user, candidate_id, "recruiter")
    try:
        data = base64.b64decode(body.content_base64, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(422, "The uploaded file could not be read.") from None
    if len(data) > MAX_RESUME:
        raise HTTPException(413, "The file is too large (maximum 5 MB).")
    store_resume(db, c, body.filename, data, body.overwrite_profile, actor=user)
    db.commit()
    db.refresh(c)
    return _out(db, c)


@router.get("/{candidate_id}/resume")
def download_resume(candidate_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = candidate_for(db, user, candidate_id)
    row = db.query(Candidate).options(undefer(Candidate.resume_data)).filter(Candidate.id == c.id).first()
    if not row.resume_data:
        raise HTTPException(404, "No resume uploaded yet.")
    name = (row.resume_filename or "resume").replace('"', "")
    return Response(row.resume_data, media_type=row.resume_content_type or "application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"})


@router.get("/{candidate_id}/resume/text")
def resume_text(candidate_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = candidate_for(db, user, candidate_id)
    return {"text": db.query(Candidate.resume_text).filter(Candidate.id == c.id).scalar() or ""}


@router.get("/{candidate_id}/activity", response_model=list[ActivityOut])
def activity(candidate_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = candidate_for(db, user, candidate_id)
    rows = (
        db.query(CandidateActivity, User.name)
        .outerjoin(User, User.id == CandidateActivity.actor_id)
        .filter(CandidateActivity.candidate_id == c.id)
        .order_by(CandidateActivity.created_at.desc())
        .limit(500)
        .all()
    )
    return [ActivityOut(id=a.id, action=a.action, message=a.message, actor_kind=a.actor_kind, actor_name=n,
                        application_id=a.application_id, details=a.details or {}, created_at=a.created_at) for a, n in rows]
