"""v124: who may see / change a company and everything under it.

Rules (backend-enforced, never only in the UI):
  * admin                       -> every company
  * owner (created it / member) -> everything, incl. members and archive
  * recruiter member            -> jobs, candidates, applications (read + write)
  * viewer member               -> read only
  * candidates                  -> no recruiter API at all
Unknown or not-allowed companies answer 404, so ids can't be probed.
"""

from __future__ import annotations

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.candidate import CandidateActivity
from app.models.company import Company, CompanyMember

LEVEL = {"viewer": 1, "recruiter": 2, "owner": 3}


def require_recruiter(user) -> None:
    if (getattr(user, "role", "") or "").lower() not in ("interviewer", "admin"):
        raise HTTPException(403, "Only recruiters / interviewers can manage companies, jobs and candidates.")


def role_in(db: Session, user, company: Company) -> str | None:
    if (user.role or "").lower() == "admin":
        return "owner"
    if company.created_by == user.id:
        return "owner"
    m = (
        db.query(CompanyMember)
        .filter(CompanyMember.company_id == company.id, CompanyMember.user_id == user.id)
        .first()
    )
    return m.role if m else None


def company_for(db: Session, user, company_id, need: str = "viewer", include_archived: bool = False) -> Company:
    require_recruiter(user)
    company = db.query(Company).filter(Company.id == company_id).first()
    if company is None or (company.archived_at is not None and not include_archived):
        raise HTTPException(404, "Company not found.")
    role = role_in(db, user, company)
    if role is None:
        raise HTTPException(404, "Company not found.")
    if LEVEL[role] < LEVEL[need]:
        raise HTTPException(403, "You don't have permission to do this for this company.")
    return company


def my_company_ids(db: Session, user) -> list:
    """Companies this recruiter can see (not archived)."""
    require_recruiter(user)
    q = db.query(Company.id).filter(Company.archived_at.is_(None))
    if (user.role or "").lower() != "admin":
        member_ids = [r[0] for r in db.query(CompanyMember.company_id).filter(CompanyMember.user_id == user.id).all()]
        q = q.filter((Company.created_by == user.id) | (Company.id.in_(member_ids or [None])))
    return [r[0] for r in q.all()]


def log(db: Session, *, company_id, candidate_id, action: str, message: str, actor=None,
        actor_kind: str = "recruiter", application_id=None, details: dict | None = None) -> None:
    db.add(CandidateActivity(
        company_id=company_id, candidate_id=candidate_id, application_id=application_id,
        actor_id=getattr(actor, "id", None), actor_kind=actor_kind, action=action,
        message=message[:2000], details=details or {},
    ))
