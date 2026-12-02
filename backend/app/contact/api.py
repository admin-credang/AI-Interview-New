"""Contact Us API: public enquiry form + a list for signed-in team members."""

import threading
import time
from collections import deque
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.user import User

from .models import ContactEnquiry

TOPICS = ("demo", "product", "support", "pricing", "partnership", "candidate", "other")
INTERESTS = ("AI Interviewer", "Live Interview Guard", "Proctoring", "Reports & Analytics", "Scheduling", "Campus hiring")

_tables_ready = False
_tables_lock = threading.Lock()


def ensure_tables() -> None:
    """Creates this feature's own table once. Nothing else in the database is changed."""
    global _tables_ready
    if _tables_ready:
        return
    with _tables_lock:
        if _tables_ready:
            return
        try:
            from app.database import engine

            ContactEnquiry.__table__.create(bind=engine, checkfirst=True)
            _tables_ready = True
        except Exception as exc:  # the request itself will report a DB problem
            print(f"Contact Us: table setup skipped: {exc}")


# simple in-memory limit: 5 enquiries per IP in 10 minutes (stops form spam)
_RATE: dict[str, deque] = {}
_RATE_LOCK = threading.Lock()
RATE_MAX, RATE_WINDOW = 5, 600


def _rate_ok(ip: str) -> bool:
    now = time.monotonic()
    with _RATE_LOCK:
        q = _RATE.setdefault(ip, deque())
        while q and now - q[0] > RATE_WINDOW:
            q.popleft()
        if len(q) >= RATE_MAX:
            return False
        q.append(now)
        return True


router = APIRouter(prefix="/contact", tags=["Contact Us"], dependencies=[Depends(ensure_tables)])


class EnquiryIn(BaseModel):
    full_name: str = Field(min_length=2, max_length=120)
    email: EmailStr
    company: str | None = Field(default=None, max_length=160)
    phone: str | None = Field(default=None, max_length=40)
    topic: Literal["demo", "product", "support", "pricing", "partnership", "candidate", "other"] = "product"
    team_size: str | None = Field(default=None, max_length=30)
    interests: list[str] = Field(default_factory=list, max_length=10)
    message: str = Field(min_length=10, max_length=4000)
    website: str | None = None  # honeypot: real people never fill this hidden field

    @field_validator("interests")
    @classmethod
    def _known_interests(cls, v):
        return [x for x in dict.fromkeys(v or []) if x in INTERESTS]

    @field_validator("full_name", "message", "company", "phone", "team_size")
    @classmethod
    def _strip(cls, v):
        return v.strip() if isinstance(v, str) else v


@router.post("", status_code=201)
def create_enquiry(body: EnquiryIn, request: Request, db: Session = Depends(get_db)):
    if body.website:  # bot filled the hidden field: pretend success, store nothing
        return {"ok": True}
    ip = request.client.host if request.client else "unknown"
    if not _rate_ok(ip):
        raise HTTPException(status_code=429, detail="Too many messages. Please try again in a few minutes.")
    if len(body.message.strip()) < 10:
        raise HTTPException(status_code=422, detail="Please write a little more about how we can help.")
    row = ContactEnquiry(full_name=body.full_name, email=str(body.email).lower(), company=body.company or None,
                         phone=body.phone or None, team_size=body.team_size or None,
                         interests=", ".join(body.interests) or None, topic=body.topic, message=body.message.strip())
    db.add(row)
    db.commit()
    return {"ok": True, "id": str(row.id)}


@router.get("/enquiries")
def list_enquiries(limit: int = 100, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    rows = db.query(ContactEnquiry).order_by(ContactEnquiry.created_at.desc()).limit(max(1, min(limit, 500))).all()
    return [
        {"id": str(r.id), "full_name": r.full_name, "email": r.email, "company": r.company, "phone": r.phone,
         "team_size": r.team_size, "interests": [x for x in (r.interests or "").split(", ") if x], "topic": r.topic,
         "message": r.message, "status": r.status, "created_at": r.created_at.isoformat() if r.created_at else None}
        for r in rows
    ]
