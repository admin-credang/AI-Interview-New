"""Live Guard <-> hiring pipeline.

A live round in the pipeline (interview_schedules) keeps the id of its Live
Guard interview in `interview_id`. The guard tool itself is unchanged: it opens
that interview exactly like one made on the Live Guard page.
"""

from __future__ import annotations

import secrets
import uuid

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.live_guard.models import LiveGuardInterview, LiveGuardRecording

PLATFORM = {"google_meet": "meet", "zoom": "zoom", "teams": "teams"}  # pipeline mode -> guard platform
_ready: set = set()


def ensure(db: Session) -> None:
    """The guard's tables are normally made when its page is first opened; the pipeline may come first."""
    from app.live_guard import coding_link, models

    bind = db.get_bind()
    if id(bind) in _ready:
        return
    for table in (*models.TABLES, *coding_link.TABLES):
        table.create(bind=bind, checkfirst=True)
    _ready.add(id(bind))


def schedule_of(db: Session, lg_id):
    from app.models.recruit_flow import InterviewSchedule

    return (db.query(InterviewSchedule).filter(InterviewSchedule.interview_id == lg_id, InterviewSchedule.kind != "ai_interview").first())


def can_open(db: Session, lg_id, user) -> bool:
    """Recruiters of the company may run the round, not only the person who scheduled it."""
    from app.services import company_access as access

    r = schedule_of(db, lg_id)
    if r is None:
        return False
    try:
        access.company_for(db, user, r.company_id, "recruiter")
        return True
    except HTTPException:
        return False


def team_ids(db: Session, user) -> list:
    from app.models.company import Company, CompanyMember
    from app.models.recruit_flow import InterviewSchedule

    if (user.role or "").lower() != "interviewer":
        return []
    # viewers are left out: the list carries the candidate's personal link
    companies = {c for (c,) in db.query(Company.id).filter(Company.created_by == user.id)}
    companies |= {c for (c,) in db.query(CompanyMember.company_id).filter(CompanyMember.user_id == user.id,
                                                                          CompanyMember.role.in_(("owner", "recruiter")))}
    return [i for (i,) in db.query(InterviewSchedule.interview_id).filter(
        InterviewSchedule.company_id.in_(list(companies) or [None]), InterviewSchedule.kind != "ai_interview",
        InterviewSchedule.interview_id.isnot(None)).order_by(InterviewSchedule.created_at.desc()).limit(200).all()]


def create(db: Session, user, *, mode: str, candidate, role: str, start, minutes: int) -> LiveGuardInterview:
    if mode not in PLATFORM:
        raise HTTPException(400, "Live Guard works with Google Meet, Zoom and Microsoft Teams interviews.")
    ensure(db)
    row = LiveGuardInterview(id=uuid.uuid4(), created_by=user.id, candidate_name=candidate.name[:200], candidate_email=candidate.email.lower(),
                             role=(role or "")[:200] or None, platform=PLATFORM[mode], starts_at=start, duration_min=minutes,
                             candidate_token=secrets.token_urlsafe(24), invite_status="Sent from the hiring pipeline")
    db.add(row)
    return row


def check_text(row: LiveGuardInterview, api_base: str | None) -> str:
    """The part of the invitation about the check page. Candidates are always told they are being watched."""
    from app.live_guard.api import _clean_api_base, companion_link

    return ("\nInterview check page (open it 5 minutes before and keep it open, no sign-in needed):\n"
            f"{companion_link(row, _clean_api_base(api_base))}\n\n"
            "Please use a laptop or desktop with Google Chrome, your camera on, and no virtual background.\n"
            "The interview may be recorded and transcribed, and an AI tool looks at the camera (face, eyes and hands) "
            "to keep the interview fair. It cannot see your files or other tabs.\n")


def result(db: Session, lg_id, user) -> dict | None:
    """What the hiring team sees on the candidate's card. The PDF itself is not loaded here."""
    from app.live_guard.coding_link import coding_test_status

    ensure(db)
    L = LiveGuardInterview
    row = db.query(L.id, L.platform, L.final_status, L.report_at, L.report_json, L.candidate_seen_at,
                   L.report_pdf.isnot(None).label("has_report")).filter(L.id == lg_id).first()
    if row is None:
        return None
    coding = coding_test_status(lg_id, db, user)
    rec = (db.query(LiveGuardRecording).filter(LiveGuardRecording.interview_id == lg_id).order_by(LiveGuardRecording.started_at.desc()).all())
    return {"id": str(row.id), "platform": row.platform, "candidate_opened": bool(row.candidate_seen_at),
            "report": {"at": row.report_at.isoformat() if row.report_at else None, "status": row.final_status,
                       "reasons": [str(x)[:300] for x in ((row.report_json or {}).get("reasons") or [])[:6]]} if row.has_report else None,
            "recordings": [{"id": str(x.id), "started_at": x.started_at.isoformat()} for x in rec if x.chunks],
            "coding": {"state": coding["state"], "link": coding.get("link"), "session_id": coding.get("session_id"),
                       "score": (coding.get("coding") or {}).get("score"),
                       "problems": [{k: p.get(k) for k in ("title", "language", "passed", "total", "score", "code", "attempts")}
                                    for p in coding.get("problems") or []]} if coding.get("exists") else None}


def summary(db: Session, lg_id, user) -> str:
    """One line for the "what next" suggestion."""
    try:
        r = result(db, lg_id, user)
    except HTTPException:
        return ""
    if r is None:
        return ""
    out = []
    if r["report"] and r["report"]["status"]:
        out.append(f"Live Guard: {r['report']['status']}.")
    if r["coding"] and r["coding"]["state"] == "finished" and r["coding"]["score"] is not None:
        out.append(f"Coding test: {round(float(r['coding']['score']))}%.")
    return " " + " ".join(out) if out else ""


def report_saved(db: Session, lg: LiveGuardInterview, user) -> None:
    """The guard saved its report: write it on the candidate's timeline and tell the hiring team."""
    from app.models.application import Application
    from app.services import company_access as access
    from app.services import recruit_flow as flow

    r = schedule_of(db, lg.id)
    a = db.query(Application).filter(Application.id == r.application_id).first() if r else None
    if a is None:
        return
    text = f"{r.title}: Live Guard report saved" + (f" · {lg.final_status}" if lg.final_status else "")
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user, action="live_guard_report", message=text)
    flow.notify(db, company_id=a.company_id, kind="interview", title=f"{lg.candidate_name}: Live Guard report is ready", body=r.title,
                link=f"/dashboard/ats/candidates/{a.candidate_id}", user_ids=flow.recruiter_ids(db, a.company_id))
    db.commit()
