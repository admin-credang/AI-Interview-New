"""v124 Phase 3: job applications.

  POST  /api/applications              candidate applies to a job (match score computed)
  GET   /api/applications              list (?company_id= &job_id= &status= &candidate_id=)
  GET   /api/applications/{id}         details
  PATCH /api/applications/{id}         status / stage / decision (+ note) - always audited
  POST  /api/applications/{id}/rematch recompute the job match
"""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.api.candidates import apply_to_job, candidate_for
from app.database import get_db
from app.models.application import APPLICATION_STATUSES, Application
from app.models.candidate import Candidate
from app.models.job import Job
from app.models.user import User
from app.schemas.application import ApplicationIn, ApplicationOut, ApplicationUpdate
from app.services import company_access as access
from app.services import resume_parsing

router = APIRouter(prefix="/api/applications", tags=["Applications"])


def _out(db: Session, a: Application) -> ApplicationOut:
    out = ApplicationOut.model_validate(a)
    cand = db.query(Candidate.name, Candidate.email).filter(Candidate.id == a.candidate_id).first()
    if cand:
        out.candidate_name, out.candidate_email = cand
    out.job_title = db.query(Job.title).filter(Job.id == a.job_id).scalar()
    return out


def application_for(db: Session, user, app_id, need="viewer") -> Application:
    a = db.query(Application).filter(Application.id == app_id).first()
    if a is None:
        raise HTTPException(404, "Application not found.")
    access.company_for(db, user, a.company_id, need)
    return a


@router.post("", response_model=ApplicationOut, status_code=201)
def create_application(body: ApplicationIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    cand = candidate_for(db, user, body.candidate_id, "recruiter")
    job = db.query(Job).filter(Job.id == body.job_id).first()
    if job is None:
        raise HTTPException(404, "Job not found.")
    a = apply_to_job(db, user, cand, job, source=body.source)
    db.commit()
    db.refresh(a)
    return _out(db, a)


@router.get("", response_model=list[ApplicationOut])
def list_applications(
    company_id: UUID | None = None,
    job_id: UUID | None = None,
    candidate_id: UUID | None = None,
    status: str | None = None,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
    if not ids:
        return []
    q = db.query(Application).filter(Application.company_id.in_(ids))
    if job_id:
        q = q.filter(Application.job_id == job_id)
    if candidate_id:
        q = q.filter(Application.candidate_id == candidate_id)
    if status:
        if status not in APPLICATION_STATUSES:
            raise HTTPException(400, "Unknown status.")
        q = q.filter(Application.status == status)
    return [_out(db, a) for a in q.order_by(Application.match_score.desc().nullslast(), Application.applied_at.desc()).limit(2000).all()]


@router.get("/{app_id}", response_model=ApplicationOut)
def get_application(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _out(db, application_for(db, user, app_id))


@router.patch("/{app_id}", response_model=ApplicationOut)
def update_application(app_id: UUID, body: ApplicationUpdate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    data = body.model_dump(exclude_unset=True, exclude={"note"})
    if not data:
        raise HTTPException(400, "Nothing to change.")
    # v125: stage changes and final decisions go through the pipeline (history + notifications)
    from app.services import recruit_flow

    to_stage = data.pop("current_stage", None)
    decision = data.get("final_decision")
    if decision in ("hired", "rejected") and not to_stage:
        stages = recruit_flow.stages_for_app(db, a)
        st = next((x for x in stages if x.kind == decision), None)
        if st is not None and st.key != a.current_stage:
            to_stage = st.key
            data.pop("final_decision", None)
            data.pop("status", None)
    if to_stage and to_stage != a.current_stage:
        recruit_flow.move(db, user, a, to_stage, note=body.note)
        if not data:
            db.commit()
            db.refresh(a)
            return _out(db, a)
    changes = []
    for k, v in data.items():
        old = getattr(a, k)
        if old != v:
            setattr(a, k, v)
            changes.append(f"{k.replace('_', ' ')}: {old or '-'} → {v or '-'}")
    # a final decision also closes the status (hiring is always a recruiter action)
    if data.get("final_decision") in ("hired", "rejected", "withdrawn"):
        a.status = data["final_decision"]
    if changes:
        job_title = db.query(Job.title).filter(Job.id == a.job_id).scalar()
        access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
                   action="application_updated", message=f"{job_title}: " + "; ".join(changes)
                   + (f' · note: "{body.note.strip()}"' if body.note and body.note.strip() else ""),
                   details={"changes": data, "note": body.note})
    db.commit()
    db.refresh(a)
    return _out(db, a)


@router.post("/{app_id}/rematch", response_model=ApplicationOut)
def rematch(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    job = db.query(Job).filter(Job.id == a.job_id).first()
    text = db.query(Candidate.resume_text).filter(Candidate.id == cand.id).scalar()
    a.match_score, a.match_details = resume_parsing.match(job, cand, text)
    db.commit()
    db.refresh(a)
    return _out(db, a)
