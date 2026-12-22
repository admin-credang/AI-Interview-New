"""v124 Phase 2: Job Management.

  POST   /api/jobs                 create (company recruiter)
  GET    /api/jobs                 list (?company_id= &status= &q=)
  GET    /api/jobs/{id}            details
  PUT    /api/jobs/{id}            update
  PATCH  /api/jobs/{id}/status     draft | open | closed | archived
  DELETE /api/jobs/{id}            archive (applications are kept)
"""

from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.application import Application
from app.models.company import Company
from app.models.job import JOB_STATUSES, Job
from app.models.user import User
from app.schemas.job import JobIn, JobOut, JobUpdate, _years
from app.services import company_access as access

router = APIRouter(prefix="/api/jobs", tags=["Jobs"])


def _out(db: Session, j: Job, company_name: str | None = None) -> JobOut:
    out = JobOut.model_validate(j)
    if company_name is None:
        company_name = db.query(Company.name).filter(Company.id == j.company_id).scalar()
    out.company_name = company_name
    out.applications_count = db.query(func.count(Application.id)).filter(Application.job_id == j.id).scalar() or 0
    return out


def job_for(db: Session, user, job_id, need: str = "viewer") -> Job:
    j = db.query(Job).filter(Job.id == job_id).first()
    if j is None:
        raise HTTPException(404, "Job not found.")
    access.company_for(db, user, j.company_id, need)  # 404 when not allowed
    return j


@router.post("", response_model=JobOut, status_code=201)
def create_job(body: JobIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = access.company_for(db, user, body.company_id, "recruiter")
    lo, hi = body.years()
    data = body.model_dump()
    j = Job(**data, experience_min=lo, experience_max=hi, created_by=user.id)
    db.add(j)
    db.commit()
    db.refresh(j)
    return _out(db, j, c.name)


@router.get("", response_model=list[JobOut])
def list_jobs(
    company_id: UUID | None = None,
    status: str | None = Query(None),
    q: str | None = Query(None, max_length=100),
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    if company_id:
        ids = [access.company_for(db, user, company_id, "viewer").id]
    else:
        ids = access.my_company_ids(db, user)
    if not ids:
        return []
    query = db.query(Job, Company.name).join(Company, Company.id == Job.company_id).filter(Job.company_id.in_(ids))
    if status:
        if status not in JOB_STATUSES:
            raise HTTPException(400, "Unknown status.")
        query = query.filter(Job.status == status)
    else:
        query = query.filter(Job.status != "archived")
    if q:
        query = query.filter(Job.title.ilike(f"%{q.strip()}%"))
    return [_out(db, j, name) for j, name in query.order_by(Job.created_at.desc()).limit(1000).all()]


@router.get("/{job_id}", response_model=JobOut)
def get_job(job_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _out(db, job_for(db, user, job_id))


@router.put("/{job_id}", response_model=JobOut)
def update_job(job_id: UUID, body: JobUpdate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    j = job_for(db, user, job_id, "recruiter")
    data = body.model_dump(exclude_unset=True)
    for k, v in data.items():
        setattr(j, k, v)
    if "experience_required" in data:
        j.experience_min, j.experience_max = _years(j.experience_required)
    if j.salary_min is not None and j.salary_max is not None and j.salary_min > j.salary_max:
        raise HTTPException(400, "Minimum salary can't be more than the maximum.")
    db.commit()
    db.refresh(j)
    return _out(db, j)


class StatusBody(BaseModel):
    status: str


@router.patch("/{job_id}/status", response_model=JobOut)
def set_status(job_id: UUID, body: StatusBody, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if body.status not in JOB_STATUSES:
        raise HTTPException(400, f"Status must be one of: {', '.join(JOB_STATUSES)}.")
    j = job_for(db, user, job_id, "recruiter")
    j.status = body.status
    db.commit()
    db.refresh(j)
    return _out(db, j)


@router.delete("/{job_id}")
def archive_job(job_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    j = job_for(db, user, job_id, "recruiter")
    j.status = "archived"
    db.commit()
    return {"archived": True, "id": str(j.id)}
