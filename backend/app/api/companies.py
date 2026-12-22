"""v124 Phase 1: Company Management.

  POST   /api/companies                    create (creator = owner)
  GET    /api/companies                    my companies (with counts)
  GET    /api/companies/{id}               details
  PUT    /api/companies/{id}               update (owner / recruiter)
  DELETE /api/companies/{id}               archive (owner) - nothing is deleted
  POST   /api/companies/{id}/restore       un-archive (owner)
  GET    /api/companies/{id}/members       who can access it
  POST   /api/companies/{id}/members       add an existing recruiter by e-mail (owner)
  DELETE /api/companies/{id}/members/{uid} remove (owner)
"""

from __future__ import annotations

from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.candidate import Candidate
from app.models.company import Company, CompanyMember
from app.models.job import Job
from app.models.user import User
from app.schemas.company import CompanyIn, CompanyOut, CompanyUpdate, MemberIn, MemberOut
from app.services import company_access as access

router = APIRouter(prefix="/api/companies", tags=["Companies"])


def _out(db: Session, user, c: Company) -> CompanyOut:
    jobs = db.query(Job.status, func.count(Job.id)).filter(Job.company_id == c.id).group_by(Job.status).all()
    counts = {s: n for s, n in jobs}
    out = CompanyOut.model_validate(c)
    out.my_role = access.role_in(db, user, c)
    out.jobs_count = sum(n for s, n in counts.items() if s != "archived")
    out.open_jobs = counts.get("open", 0)
    out.candidates_count = db.query(func.count(Candidate.id)).filter(Candidate.company_id == c.id).scalar() or 0
    return out


@router.post("", response_model=CompanyOut, status_code=201)
def create_company(body: CompanyIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    access.require_recruiter(user)
    dup = (
        db.query(Company)
        .filter(Company.created_by == user.id, func.lower(Company.name) == body.name.lower(), Company.archived_at.is_(None))
        .first()
    )
    if dup:
        raise HTTPException(409, f'You already have a company called "{body.name}".')
    c = Company(**body.model_dump(), created_by=user.id)
    if not c.recruiter_name:
        c.recruiter_name = user.name
    if not c.recruiter_email:
        c.recruiter_email = user.email
    db.add(c)
    db.flush()
    db.add(CompanyMember(company_id=c.id, user_id=user.id, role="owner"))
    db.commit()
    db.refresh(c)
    return _out(db, user, c)


@router.get("", response_model=list[CompanyOut])
def list_companies(
    q: str | None = Query(None, max_length=100),
    archived: bool = False,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user),
):
    access.require_recruiter(user)
    query = db.query(Company)
    if (user.role or "").lower() != "admin":
        member_ids = [r[0] for r in db.query(CompanyMember.company_id).filter(CompanyMember.user_id == user.id).all()]
        query = query.filter((Company.created_by == user.id) | (Company.id.in_(member_ids or [None])))
    query = query.filter(Company.archived_at.isnot(None) if archived else Company.archived_at.is_(None))
    if q:
        query = query.filter(Company.name.ilike(f"%{q.strip()}%"))
    return [_out(db, user, c) for c in query.order_by(Company.created_at.desc()).limit(500).all()]


@router.get("/{company_id}", response_model=CompanyOut)
def get_company(company_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    return _out(db, user, access.company_for(db, user, company_id, "viewer", include_archived=True))


@router.put("/{company_id}", response_model=CompanyOut)
def update_company(company_id: UUID, body: CompanyUpdate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = access.company_for(db, user, company_id, "recruiter")
    for k, v in body.model_dump(exclude_unset=True).items():
        setattr(c, k, v)
    db.commit()
    db.refresh(c)
    return _out(db, user, c)


@router.delete("/{company_id}")
def archive_company(company_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Archive only: jobs, candidates and interview data are kept."""
    c = access.company_for(db, user, company_id, "owner")
    c.archived_at = datetime.now(timezone.utc)
    db.commit()
    return {"archived": True, "id": str(c.id)}


@router.post("/{company_id}/restore", response_model=CompanyOut)
def restore_company(company_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = access.company_for(db, user, company_id, "owner", include_archived=True)
    c.archived_at = None
    db.commit()
    db.refresh(c)
    return _out(db, user, c)


# ---------------------------------------------------------------- members
@router.get("/{company_id}/members", response_model=list[MemberOut])
def list_members(company_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = access.company_for(db, user, company_id, "viewer")
    rows = db.query(CompanyMember, User).join(User, User.id == CompanyMember.user_id).filter(CompanyMember.company_id == c.id).all()
    out = [MemberOut(user_id=u.id, name=u.name, email=u.email, role=m.role) for m, u in rows]
    if not any(m.user_id == c.created_by for m in out):
        owner = db.query(User).filter(User.id == c.created_by).first()
        if owner:
            out.insert(0, MemberOut(user_id=owner.id, name=owner.name, email=owner.email, role="owner"))
    return out


@router.post("/{company_id}/members", response_model=MemberOut, status_code=201)
def add_member(company_id: UUID, body: MemberIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = access.company_for(db, user, company_id, "owner")
    person = db.query(User).filter(func.lower(User.email) == body.email).first()
    if person is None:
        raise HTTPException(404, "No account with this email. Ask them to register as an interviewer first.")
    if (person.role or "").lower() not in ("interviewer", "admin"):
        raise HTTPException(400, "Only interviewer / recruiter accounts can be added to a company.")
    m = db.query(CompanyMember).filter(CompanyMember.company_id == c.id, CompanyMember.user_id == person.id).first()
    if m:
        m.role = body.role
    else:
        db.add(CompanyMember(company_id=c.id, user_id=person.id, role=body.role))
    db.commit()
    return MemberOut(user_id=person.id, name=person.name, email=person.email, role=body.role)


@router.delete("/{company_id}/members/{user_id}")
def remove_member(company_id: UUID, user_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = access.company_for(db, user, company_id, "owner")
    if user_id == c.created_by:
        raise HTTPException(400, "The company's creator can't be removed.")
    db.query(CompanyMember).filter(CompanyMember.company_id == c.id, CompanyMember.user_id == user_id).delete()
    db.commit()
    return {"removed": True}
