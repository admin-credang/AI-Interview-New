"""v125 Phases 6-8 + 10: scheduling, notifications, offers, onboarding (recruiter side), reports.

  /api/schedules             list, create (Google Meet / Zoom / Teams / phone / in person), reschedule,
                             cancel, feedback, send AI interview
  /api/recruit-notifications my notifications, unread count, mark read (also sends due reminders)
  /api/offers                create -> approve (owner) -> send by e-mail -> the hiring team records the reply
  /api/onboarding            hired candidates' checklists, review uploaded documents
  /api/recruit-reports       funnel, conversion, time to hire, sources, CSV export
"""

from __future__ import annotations

import csv
import io
import re
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Response
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session

from app.api.applications import application_for
from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.application import Application
from app.models.candidate import Candidate
from app.models.company import Company
from app.models.job import Job
from app.models.recruit_flow import (OFFER_STATUSES, SCHEDULE_KINDS, SCHEDULE_MODES, TASK_KINDS, AISuggestion,
                                     InterviewSchedule, Offer, OnboardingTask, RecruitNotification, StageMove)
from app.models.user import User
from app.services import company_access as access
from app.live_guard import team
from app.live_guard.models import LiveGuardInterview
from app.services import recruit_flow as flow
from app.services import reminder_runner
from app.services.uploads import DOC_TYPES, store_file

IST = timezone(timedelta(hours=5, minutes=30))
schedules_router = APIRouter(prefix="/api/schedules", tags=["Interview scheduling"])
notifications_router = APIRouter(prefix="/api/recruit-notifications", tags=["Notifications"])
offers_router = APIRouter(prefix="/api/offers", tags=["Offers"])
onboarding_router = APIRouter(prefix="/api/onboarding", tags=["Onboarding"])
reports_router = APIRouter(prefix="/api/recruit-reports", tags=["Recruitment reports"])


def _iso(dt):
    dt = flow.aware(dt)
    return dt.isoformat() if dt else None


def _ist(dt) -> str:
    return flow.aware(dt).astimezone(IST).strftime("%d %b %Y, %I:%M %p IST") if dt else "-"


def _names(db, a: Application):
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    job = db.query(Job).filter(Job.id == a.job_id).first()
    return cand, job


def _close_suggestion(db, user, suggestion_id, application_id):
    if not suggestion_id:
        return
    s = db.query(AISuggestion).filter(AISuggestion.id == suggestion_id,
                                      AISuggestion.application_id == application_id,
                                      AISuggestion.status == "pending").first()
    if s:
        s.status, s.decided_by, s.decided_at = "approved", user.id, flow.now()


def _close_kind(db, user, application_id, kind: str) -> None:
    """Done by hand: the waiting suggestion for the same step is no longer needed."""
    for s in db.query(AISuggestion).filter(AISuggestion.application_id == application_id, AISuggestion.kind == kind,
                                           AISuggestion.status == "pending").all():
        s.status, s.decided_by, s.decided_at = "approved", user.id, flow.now()


# ================================================================ scheduling

def schedule_out(db, r: InterviewSchedule, a: Application | None = None) -> dict:
    a = a or db.query(Application).filter(Application.id == r.application_id).first()
    cand, job = _names(db, a)
    return {"id": str(r.id), "application_id": str(a.id), "candidate_id": str(cand.id), "candidate_name": cand.name,
            "candidate_email": cand.email, "job_id": str(job.id), "job_title": job.title, "company_id": str(a.company_id),
            "kind": r.kind, "mode": r.mode, "title": r.title, "start_at": _iso(r.start_at), "duration_min": r.duration_min,
            "meeting_link": r.meeting_link, "location": r.location, "interviewers": r.interviewers or [],
            "notes": r.notes, "status": r.status, "stage_key": r.stage_key, "ai_score": r.ai_score,
            "session_id": str(r.session_id) if r.session_id else None, "rating": r.rating,
            "recommendation": r.recommendation, "feedback": r.feedback, "calendar": bool(r.calendar_event_id),
            "live_guard_id": str(r.interview_id) if r.interview_id and r.kind != "ai_interview" else None,
            "created_at": _iso(r.created_at)}


@schedules_router.get("")
def list_schedules(company_id: UUID | None = None, application_id: UUID | None = None, when: str = "all",
                   db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if application_id:
        a = application_for(db, user, application_id)
        q = db.query(InterviewSchedule).filter(InterviewSchedule.application_id == a.id)
        ids = [a.company_id]
    else:
        ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
        q = db.query(InterviewSchedule).filter(InterviewSchedule.company_id.in_(ids or [None]))
    try:
        if flow.sync_ai(db, ids):
            db.commit()
    except Exception as exc:  # noqa: BLE001
        db.rollback()
        print("schedules: AI sync skipped:", exc)
    rows = q.all()
    now = flow.now()
    if when == "upcoming":
        rows = [r for r in rows if r.status in ("scheduled", "invited", "in_progress")
                and (r.start_at is None or flow.aware(r.start_at) >= now - timedelta(hours=2))]
    elif when == "past":
        rows = [r for r in rows if r.status in ("completed", "cancelled", "no_show")
                or (r.start_at is not None and flow.aware(r.start_at) < now - timedelta(hours=2))]
    rows.sort(key=lambda r: flow.aware(r.start_at or r.created_at))
    return [schedule_out(db, r) for r in rows]


def clean_emails(v):
    out = []
    for e in v or []:
        e = e.strip().lower()
        if e and not flow.EMAIL_RE.match(e):
            raise ValueError(f'"{e}" isn\'t a valid email address.')
        if e and e not in out:
            out.append(e)
    return out


class ScheduleIn(BaseModel):
    application_id: UUID
    kind: str = "technical"
    mode: str = "google_meet"
    title: str | None = Field(None, max_length=300)
    start_at: datetime
    duration_min: int = Field(45, ge=15, le=480)
    interviewers: list[str] = Field(default_factory=list, max_length=20)
    meeting_link: str | None = Field(None, max_length=500)
    location: str | None = Field(None, max_length=300)
    notes: str | None = Field(None, max_length=2000)
    send_email: bool = True
    suggestion_id: UUID | None = None
    live_guard: bool = False
    api_base: str | None = Field(None, max_length=500)  # this API's address as the browser sees it (candidate's check page)

    @field_validator("interviewers")
    @classmethod
    def _emails(cls, v):
        return clean_emails(v)


def _ics(r: InterviewSchedule, cand: Candidate) -> bytes:
    st = flow.aware(r.start_at).astimezone(timezone.utc)
    en = st + timedelta(minutes=r.duration_min)
    f = "%Y%m%dT%H%M%SZ"
    desc = (r.notes or "").replace("\n", "\\n")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//AI Interview//Recruitment//EN", "METHOD:REQUEST",
             "BEGIN:VEVENT", f"UID:{r.id}@ai-interview", f"DTSTAMP:{flow.now().strftime(f)}", f"DTSTART:{st.strftime(f)}",
             f"DTEND:{en.strftime(f)}", f"SUMMARY:{r.title}", f"DESCRIPTION:{desc}",
             f"LOCATION:{r.meeting_link or r.location or ''}", f"ATTENDEE;CN={cand.name}:mailto:{cand.email}",
             "END:VEVENT", "END:VCALENDAR"]
    return "\r\n".join(lines).encode()


def _guard_of(db, r: InterviewSchedule) -> LiveGuardInterview | None:
    if r.kind == "ai_interview" or not r.interview_id:
        return None
    return db.query(LiveGuardInterview).filter(LiveGuardInterview.id == r.interview_id).first()


def _mail_schedule(db, user, r: InterviewSchedule, cand: Candidate, job: Job, verb="scheduled", api_base=None) -> None:
    when = _ist(r.start_at)
    body = (f"Hi {cand.name},\n\nYour {r.title} for the {job.title} role is {verb}.\n\n"
            f"When: {when} ({r.duration_min} minutes)\n"
            + (f"Join: {r.meeting_link}\n" if r.meeting_link else "")
            + (f"Location: {r.location}\n" if r.location else "")
            + (f"\n{r.notes}\n" if r.notes else ""))
    guard = _guard_of(db, r)
    if guard:
        body += team.check_text(guard, api_base)
    subject = f"Interview {verb}: {r.title} - {when}"
    status = flow.send_mail(user, cand.email, subject, body + "\nNeed another time? Reply to this e-mail.\n",
                            from_name=flow.company_name(db, r.company_id),
                            attachments=[("interview.ics", _ics(r, cand), "text/calendar")] if r.start_at else None)
    db.add(RecruitNotification(company_id=r.company_id, candidate_id=cand.id, kind="interview", title=subject,
                               body=body, link=r.meeting_link, email_status=status))
    for e in r.interviewers or []:
        if e != (user.email or "").lower():
            flow.send_mail(user, e, f"[Interviewer] {r.title}: {cand.name} - {when}",
                           f"You're on the panel for {cand.name} ({job.title}).\nWhen: {when}\n"
                           + (f"Join: {r.meeting_link}\n" if r.meeting_link else "") + (r.notes or ""))
    ids = [u.id for u in db.query(User).filter(User.email.in_(r.interviewers or [""])).all()]
    flow.notify(db, company_id=r.company_id, kind="interview", title=f"{r.title}: {cand.name}", body=when,
                link="/dashboard/schedule", user_ids=ids)


def _check_slot(db, a: Application, start: datetime, minutes: int, skip_id=None):
    end = start + timedelta(minutes=minutes)
    for r in db.query(InterviewSchedule).filter(InterviewSchedule.application_id == a.id,
                                                InterviewSchedule.status == "scheduled").all():
        if r.id == skip_id or r.start_at is None:
            continue
        s2 = flow.aware(r.start_at)
        if s2 < end and start < s2 + timedelta(minutes=r.duration_min):
            raise HTTPException(409, f"The candidate already has \"{r.title}\" at {_ist(s2)}.")


def _link_for(db, user, body_mode, link, location, title, cand, start, minutes, interviewers, notes):
    link = (link or "").strip() or None
    if link and not re.match(r"^https://", link):
        raise HTTPException(400, "The meeting link must start with https://")
    event_id = None
    if body_mode == "google_meet" and not link:
        link, event_id = flow.create_meet(db, user, title=title, description=notes or "", start=start, minutes=minutes,
                                          attendees=[cand.email, *interviewers])
    elif body_mode in ("zoom", "teams") and not link:
        raise HTTPException(400, f"Paste the {'Zoom' if body_mode == 'zoom' else 'Teams'} meeting link.")
    elif body_mode == "in_person" and not (location or "").strip():
        raise HTTPException(400, "Add the interview location.")
    return link, event_id


@schedules_router.post("", status_code=201)
def create_schedule(body: ScheduleIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, body.application_id, "recruiter")
    if body.kind not in SCHEDULE_KINDS or body.kind == "ai_interview":
        raise HTTPException(400, "Choose the interview type.")
    if body.mode not in SCHEDULE_MODES or body.mode == "ai":
        raise HTTPException(400, "Choose how the interview happens.")
    if a.status in ("rejected", "withdrawn", "hired"):
        raise HTTPException(400, f"This application is {a.status}.")
    start = flow.aware(body.start_at)
    if start < flow.now():
        raise HTTPException(400, "The interview time must be in the future.")
    cand, job = _names(db, a)
    _check_slot(db, a, start, body.duration_min)
    title = (body.title or "").strip() or f"{'HR' if body.kind == 'hr' else body.kind.replace('_', ' ').capitalize()} interview - {job.title}"
    guard = team.create(db, user, mode=body.mode, candidate=cand, role=job.title, start=start, minutes=body.duration_min) if body.live_guard else None
    notes = (body.notes or "") + (team.check_text(guard, body.api_base) if guard else "")
    link, event_id = _link_for(db, user, body.mode, body.meeting_link, body.location, title, cand, start,
                               body.duration_min, body.interviewers, notes)
    if guard:
        guard.meeting_url, guard.calendar_event_id = link, None  # the calendar event belongs to the schedule
    r = InterviewSchedule(company_id=a.company_id, application_id=a.id, stage_key=a.current_stage, kind=body.kind,
                          mode=body.mode, title=title, start_at=start, duration_min=body.duration_min,
                          meeting_link=link, location=(body.location or "").strip() or None, calendar_event_id=event_id,
                          interviewers=body.interviewers, notes=body.notes, status="scheduled", created_by=user.id,
                          interview_id=guard.id if guard else None)
    db.add(r)
    db.flush()
    _close_suggestion(db, user, body.suggestion_id, a.id)
    _close_kind(db, user, a.id, "schedule_interview")
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="interview_scheduled", message=f"{title} scheduled for {_ist(start)}")
    if body.send_email:
        _mail_schedule(db, user, r, cand, job, api_base=body.api_base)
    db.commit()
    return schedule_out(db, r, a)


class RescheduleIn(BaseModel):
    start_at: datetime | None = None
    duration_min: int | None = Field(None, ge=15, le=480)
    meeting_link: str | None = Field(None, max_length=500)
    location: str | None = Field(None, max_length=300)
    interviewers: list[str] | None = None
    notes: str | None = Field(None, max_length=2000)
    send_email: bool = True
    api_base: str | None = Field(None, max_length=500)


def _schedule_for(db, user, sid, need="recruiter") -> tuple[InterviewSchedule, Application]:
    r = db.query(InterviewSchedule).filter(InterviewSchedule.id == sid).first()
    if r is None:
        raise HTTPException(404, "Interview not found.")
    return r, application_for(db, user, r.application_id, need)


@schedules_router.patch("/{sid}")
def reschedule(sid: UUID, body: RescheduleIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    r, a = _schedule_for(db, user, sid)
    if r.status != "scheduled":
        raise HTTPException(400, "Only scheduled interviews can be changed.")
    cand, job = _names(db, a)
    moved = False
    if body.start_at is not None:
        start = flow.aware(body.start_at)
        if start < flow.now():
            raise HTTPException(400, "The interview time must be in the future.")
        _check_slot(db, a, start, body.duration_min or r.duration_min, skip_id=r.id)
        moved = flow.aware(r.start_at) != start
        r.start_at, r.reminder_sent_at = start, None
    if body.duration_min:
        r.duration_min = body.duration_min
    if body.meeting_link is not None:
        if body.meeting_link and not body.meeting_link.startswith("https://"):
            raise HTTPException(400, "The meeting link must start with https://")
        r.meeting_link = body.meeting_link or r.meeting_link
    for k in ("location", "notes"):
        if getattr(body, k) is not None:
            setattr(r, k, getattr(body, k))
    if body.interviewers is not None:
        try:
            r.interviewers = clean_emails(body.interviewers)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from None
    if r.calendar_event_id and (moved or body.duration_min or body.interviewers is not None):
        flow.move_meet(db, r, [cand.email, *(r.interviewers or [])])  # raises before anything is saved
    guard = _guard_of(db, r)
    if guard:
        guard.starts_at, guard.duration_min, guard.meeting_url = r.start_at, r.duration_min, r.meeting_link
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="interview_rescheduled", message=f"{r.title} → {_ist(r.start_at)}")
    if body.send_email:
        _mail_schedule(db, user, r, cand, job, "rescheduled" if moved else "updated", body.api_base)
    db.commit()
    return schedule_out(db, r, a)


class CancelIn(BaseModel):
    reason: str | None = Field(None, max_length=1000)
    notify_candidate: bool = True


@schedules_router.post("/{sid}/cancel")
def cancel(sid: UUID, body: CancelIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    r, a = _schedule_for(db, user, sid)
    if r.status in ("completed", "cancelled"):
        raise HTTPException(400, f"This interview is already {r.status}.")
    r.status = "cancelled"
    cand, job = _names(db, a)
    try:
        flow.cancel_meet(db, r)
    except Exception as exc:  # noqa: BLE001
        print("schedule: calendar event not removed:", exc)
    guard = _guard_of(db, r)
    if guard and not guard.report_pdf:  # the candidate's check page stops working too
        r.interview_id = None
        db.flush()
        db.delete(guard)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="interview_cancelled", message=f"{r.title} cancelled" + (f" · {body.reason}" if body.reason else ""))
    if body.notify_candidate:
        msg = f"Hi {cand.name},\n\nYour {r.title} on {_ist(r.start_at)} has been cancelled." + (f"\n\n{body.reason}" if body.reason else "") + "\n\nWe'll be in touch about next steps."
        flow.notify(db, company_id=a.company_id, kind="interview", title=f"Interview cancelled: {r.title}", body=msg,
                    candidate=cand, email=True, sender=user, email_subject=f"Interview cancelled: {r.title}", email_body=msg)
    db.commit()
    return schedule_out(db, r, a)


class FeedbackIn(BaseModel):
    rating: int = Field(..., ge=1, le=5)
    recommendation: str = Field(..., pattern="^(strong_yes|yes|maybe|no|strong_no)$")
    feedback: str = Field("", max_length=5000)
    outcome: str = Field("completed", pattern="^(completed|no_show)$")


@schedules_router.post("/{sid}/feedback")
def feedback(sid: UUID, body: FeedbackIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    r, a = _schedule_for(db, user, sid)
    if r.kind == "ai_interview":
        raise HTTPException(400, "AI interviews are scored by the AI report.")
    if r.status == "cancelled":
        raise HTTPException(400, "This interview was cancelled.")
    r.status, r.rating, r.recommendation, r.feedback, r.feedback_by = body.outcome, body.rating, body.recommendation, body.feedback.strip(), user.id
    cand, job = _names(db, a)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="interview_feedback",
               message=f"{r.title}: {'no-show' if body.outcome == 'no_show' else f'{body.rating}/5 · {body.recommendation.replace(chr(95), chr(32))}'}"
               + (f" · {body.feedback.strip()[:300]}" if body.feedback.strip() else ""))
    stages = flow.stages_for_app(db, a, job)
    nxt = flow.next_stage(stages, a.current_stage)
    if a.status == "active" and a.current_stage == r.stage_key:
        why = f"{r.title}: rating {body.rating}/5, recommendation {body.recommendation.replace('_', ' ')}."
        if r.interview_id:
            why += team.summary(db, r.interview_id, user)
        if body.outcome == "completed" and body.recommendation in ("strong_yes", "yes") and nxt:
            flow.suggest(db, a, "advance", source="feedback", title=f"Move {cand.name} → {nxt.name}", reason=why,
                         payload={"to_stage": nxt.key})
        else:
            flow.suggest(db, a, "review", source="feedback", title=f"Decide on {cand.name} after {r.title}", reason=why)
    db.commit()
    return schedule_out(db, r, a)


class GuardIn(BaseModel):
    api_base: str | None = Field(None, max_length=500)
    send_email: bool = True


@schedules_router.post("/{sid}/live-guard")
def add_live_guard(sid: UUID, body: GuardIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """Switch Live Guard on for a round that was scheduled without it. The candidate gets the check page by e-mail."""
    r, a = _schedule_for(db, user, sid)
    if r.status != "scheduled" or r.kind == "ai_interview":
        raise HTTPException(400, "Only a scheduled live interview can use Live Guard.")
    if _guard_of(db, r):
        raise HTTPException(400, "Live Guard is already on for this interview.")
    cand, job = _names(db, a)
    guard = team.create(db, user, mode=r.mode, candidate=cand, role=job.title, start=r.start_at, minutes=r.duration_min)
    guard.meeting_url = r.meeting_link
    db.flush()
    r.interview_id = guard.id
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="live_guard_on", message=f"{r.title}: Live Guard switched on")
    if body.send_email:
        _mail_schedule(db, user, r, cand, job, "updated", body.api_base)
    db.commit()
    return schedule_out(db, r, a)


@schedules_router.get("/{sid}/live-guard")
def live_guard_result(sid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    r, _ = _schedule_for(db, user, sid)
    if r.kind == "ai_interview" or not r.interview_id:
        raise HTTPException(404, "Live Guard isn't on for this interview.")
    out = team.result(db, r.interview_id, user)
    if out is None:
        raise HTTPException(404, "The Live Guard interview was deleted.")
    return out


class AIInviteIn(BaseModel):
    application_id: UUID
    interview_id: UUID
    suggestion_id: UUID | None = None


@schedules_router.post("/ai-interview", status_code=201)
def send_ai(body: AIInviteIn, background_tasks: BackgroundTasks, db: Session = Depends(get_db),
            user: User = Depends(get_current_user)):
    a = application_for(db, user, body.application_id, "recruiter")
    r = flow.send_ai_interview(db, user, a, body.interview_id, a.current_stage, background_tasks)
    _close_suggestion(db, user, body.suggestion_id, a.id)
    _close_kind(db, user, a.id, "send_ai_interview")
    db.commit()
    return schedule_out(db, r, a)


# ================================================================ notifications

def notif_out(n: RecruitNotification) -> dict:
    return {"id": str(n.id), "kind": n.kind, "title": n.title, "body": n.body, "link": n.link,
            "email_status": n.email_status, "read": n.read_at is not None, "created_at": _iso(n.created_at)}


@notifications_router.get("")
def my_notifications(unread: bool = False, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    access.require_recruiter(user)
    try:
        ids = access.my_company_ids(db, user)
        # the server sends reminders by itself; without that thread (Vercel) an open page still helps
        if not reminder_runner.running():
            flow.reminders(db, ids, user)
        flow.sync_ai(db, ids)
        db.commit()
    except Exception as exc:  # noqa: BLE001
        db.rollback()
        print("notifications: reminders skipped:", exc)
    q = db.query(RecruitNotification).filter(RecruitNotification.user_id == user.id)
    if unread:
        q = q.filter(RecruitNotification.read_at.is_(None))
    return [notif_out(n) for n in q.order_by(RecruitNotification.created_at.desc()).limit(200).all()]


@notifications_router.get("/unread-count")
def unread_count(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    access.require_recruiter(user)
    n = db.query(RecruitNotification).filter(RecruitNotification.user_id == user.id,
                                             RecruitNotification.read_at.is_(None)).count()
    return {"count": n}


@notifications_router.post("/read-all")
def read_all(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    db.query(RecruitNotification).filter(RecruitNotification.user_id == user.id,
                                         RecruitNotification.read_at.is_(None)).update({"read_at": flow.now()})
    db.commit()
    return {"ok": True}


@notifications_router.post("/{nid}/read")
def read_one(nid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    n = db.query(RecruitNotification).filter(RecruitNotification.id == nid, RecruitNotification.user_id == user.id).first()
    if n is None:
        raise HTTPException(404, "Notification not found.")
    n.read_at = n.read_at or flow.now()
    db.commit()
    return {"ok": True}


# ================================================================ offers

def offer_out(db, o: Offer) -> dict:
    cand = db.query(Candidate.name, Candidate.email).filter(Candidate.id == o.candidate_id).first()
    names = {u.id: (u.name or u.email) for u in db.query(User).filter(User.id.in_([x for x in (o.created_by, o.approved_by) if x] or [None])).all()}
    return {"id": str(o.id), "application_id": str(o.application_id), "candidate_id": str(o.candidate_id),
            "candidate_name": cand.name if cand else "", "candidate_email": cand.email if cand else "",
            "company_id": str(o.company_id), "company_name": flow.company_name(db, o.company_id),
            "job_title": o.job_title, "salary": o.salary, "currency": o.currency, "joining_date": _iso(o.joining_date),
            "expires_at": _iso(o.expires_at), "location": o.location, "letter": o.letter, "status": o.status,
            "created_by": names.get(o.created_by), "approved_by": names.get(o.approved_by),
            "approved_at": _iso(o.approved_at), "sent_at": _iso(o.sent_at), "responded_at": _iso(o.responded_at),
            "response_note": o.response_note, "created_at": _iso(o.created_at)}


def default_letter(cand: Candidate, job: Job, company: Company, salary, currency, joining, location) -> str:
    pay = f"{currency} {salary:,} per year" if salary else "as discussed"
    join = flow.aware(joining).astimezone(IST).strftime("%d %B %Y") if joining else "a date we agree together"
    return (f"Dear {cand.name},\n\nWe are delighted to offer you the position of {job.title} at {company.name}"
            + (f", based in {location}" if location else "") + ".\n\n"
            f"Compensation: {pay}\nJoining date: {join}\n\n"
            "This offer is subject to verification of your documents during onboarding. "
            "Please reply to this e-mail to accept or decline the offer.\n\n"
            f"Warm regards,\n{company.recruiter_name or 'The hiring team'}\n{company.name}")


class OfferIn(BaseModel):
    application_id: UUID
    salary: int | None = Field(None, ge=0, le=10**10)
    currency: str = Field("INR", max_length=10)
    joining_date: datetime | None = None
    expires_at: datetime | None = None
    location: str | None = Field(None, max_length=200)
    letter: str | None = Field(None, max_length=20000)
    suggestion_id: UUID | None = None


class OfferUpdate(BaseModel):
    salary: int | None = Field(None, ge=0, le=10**10)
    currency: str | None = Field(None, max_length=10)
    joining_date: datetime | None = None
    expires_at: datetime | None = None
    location: str | None = Field(None, max_length=200)
    letter: str | None = Field(None, max_length=20000)


def _offer_for(db, user, oid, need="recruiter") -> tuple[Offer, Application]:
    o = db.query(Offer).filter(Offer.id == oid).first()
    if o is None:
        raise HTTPException(404, "Offer not found.")
    return o, application_for(db, user, o.application_id, need)


@offers_router.get("")
def list_offers(company_id: UUID | None = None, status: str | None = None, application_id: UUID | None = None,
                db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if application_id:
        a = application_for(db, user, application_id)
        q = db.query(Offer).filter(Offer.application_id == a.id)
    else:
        ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
        q = db.query(Offer).filter(Offer.company_id.in_(ids or [None]))
    if status:
        q = q.filter(Offer.status == status)
    now = flow.now()
    rows = q.order_by(Offer.created_at.desc()).limit(500).all()
    for o in rows:
        if o.status == "sent" and o.expires_at and flow.aware(o.expires_at) < now:
            o.status = "expired"
    db.commit()
    return [offer_out(db, o) for o in rows]


@offers_router.post("", status_code=201)
def create_offer(body: OfferIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, body.application_id, "recruiter")
    if a.status in ("rejected", "withdrawn"):
        raise HTTPException(400, f"This application is {a.status}.")
    if db.query(Offer).filter(Offer.application_id == a.id, Offer.status.in_(("pending_approval", "approved", "sent", "accepted"))).first():
        raise HTTPException(409, "This candidate already has an open offer. Withdraw it first.")
    cand, job = _names(db, a)
    company = db.query(Company).filter(Company.id == a.company_id).first()
    if body.expires_at and body.joining_date and flow.aware(body.expires_at) > flow.aware(body.joining_date):
        raise HTTPException(400, "The offer should expire before the joining date.")
    o = Offer(company_id=a.company_id, application_id=a.id, candidate_id=cand.id, job_title=job.title,
              salary=body.salary, currency=(body.currency or "INR").upper(), joining_date=flow.aware(body.joining_date),
              expires_at=flow.aware(body.expires_at), location=body.location or job.location,
              letter=(body.letter or "").strip() or default_letter(cand, job, company, body.salary, (body.currency or "INR").upper(), body.joining_date, body.location or job.location),
              status="pending_approval", created_by=user.id)
    db.add(o)
    db.flush()
    _close_suggestion(db, user, body.suggestion_id, a.id)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="offer_created", message=f"Offer prepared for {job.title} · waiting for approval")
    from app.models.company import CompanyMember

    owners = {company.created_by} | {m.user_id for m in db.query(CompanyMember).filter(
        CompanyMember.company_id == company.id, CompanyMember.role == "owner").all()}
    flow.notify(db, company_id=a.company_id, kind="offer", title=f"Offer for {cand.name} needs approval",
                body=job.title, link="/dashboard/offers", user_ids=[i for i in owners if i and i != user.id])
    db.commit()
    return offer_out(db, o)


@offers_router.put("/{oid}")
def update_offer(oid: UUID, body: OfferUpdate, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    o, a = _offer_for(db, user, oid)
    if o.status not in ("draft", "pending_approval", "approved"):
        raise HTTPException(400, f"A {o.status} offer can't be edited.")
    data = body.model_dump(exclude_unset=True)
    for k, v in data.items():
        setattr(o, k, flow.aware(v) if isinstance(v, datetime) else v)
    if o.status == "approved":  # any change needs a fresh approval
        o.status, o.approved_by, o.approved_at = "pending_approval", None, None
    access.log(db, company_id=a.company_id, candidate_id=o.candidate_id, application_id=a.id, actor=user,
               action="offer_edited", message="Offer edited · needs approval again")
    db.commit()
    return offer_out(db, o)


@offers_router.post("/{oid}/approve")
def approve_offer(oid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    o, a = _offer_for(db, user, oid, "owner")
    if o.status != "pending_approval":
        raise HTTPException(400, "Only offers waiting for approval can be approved.")
    o.status, o.approved_by, o.approved_at = "approved", user.id, flow.now()
    access.log(db, company_id=a.company_id, candidate_id=o.candidate_id, application_id=a.id, actor=user,
               action="offer_approved", message=f"Offer for {o.job_title} approved")
    if o.created_by and o.created_by != user.id:
        flow.notify(db, company_id=a.company_id, kind="offer", title=f"Offer approved: {o.job_title}",
                    body="Ready to send.", link="/dashboard/offers", user_ids=[o.created_by])
    db.commit()
    return offer_out(db, o)


@offers_router.post("/{oid}/send")
def send_offer(oid: UUID, background_tasks: BackgroundTasks, db: Session = Depends(get_db),
               user: User = Depends(get_current_user)):
    o, a = _offer_for(db, user, oid)
    if o.status != "approved":
        raise HTTPException(400, "The offer must be approved before it is sent.")
    cand, job = _names(db, a)
    subject = f"Offer letter: {o.job_title} at {flow.company_name(db, a.company_id)}"
    body = o.letter + (f"\n\nPlease respond by {_ist(o.expires_at)}." if o.expires_at else "") + \
        "\n\nTo accept or decline, reply to this e-mail."
    status = flow.notify(db, company_id=a.company_id, kind="offer", title=subject, body=body, candidate=cand, email=True,
                         sender=user, email_subject=subject, email_body=body)
    if status != "sent":  # the e-mail is the only way the candidate gets the offer
        db.rollback()
        raise HTTPException(502, f"The offer e-mail was {status}. The offer is still approved, so you can send it again.")
    o.status, o.sent_at = "sent", flow.now()
    stages = flow.stages_for_app(db, a, job)
    offer_stage = next((s for s in stages if s.kind == "offer"), None)
    if offer_stage and a.current_stage != offer_stage.key:
        flow.move(db, user, a, offer_stage.key, note="Offer sent", notify_candidate=False, run_automation=False,
                  background_tasks=background_tasks)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="offer_sent", message=f"Offer sent to {cand.email}")
    db.commit()
    return offer_out(db, o)


class OfferReplyIn(BaseModel):
    decision: str = Field(..., pattern="^(accept|decline)$")
    note: str | None = Field(None, max_length=1000)


@offers_router.post("/{oid}/reply")
def record_offer_reply(oid: UUID, body: OfferReplyIn, background_tasks: BackgroundTasks, db: Session = Depends(get_db),
                       user: User = Depends(get_current_user)):
    """The candidate answered by e-mail or phone; the hiring team records it here."""
    o, a = _offer_for(db, user, oid)
    if o.status not in ("sent", "expired"):
        raise HTTPException(400, f"This offer is {o.status}." if o.status in ("accepted", "declined", "withdrawn") else "Send the offer first.")
    if a.status in ("rejected", "withdrawn", "hired"):
        raise HTTPException(400, f"This application is {a.status}.")
    cand, job = _names(db, a)
    o.status, o.responded_at = "accepted" if body.decision == "accept" else "declined", flow.now()
    o.response_note = (body.note or "").strip() or None
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user, action=f"offer_{o.status}",
               message=f"{cand.name} {o.status} the offer for {o.job_title}" + (f' · "{o.response_note}"' if o.response_note else ""))
    flow.notify(db, company_id=a.company_id, kind="offer", title=f"{cand.name} {o.status} the offer ({o.job_title})",
                body=o.response_note or "", link="/dashboard/offers",
                user_ids=[i for i in flow.recruiter_ids(db, a.company_id) if i != user.id])
    mail = None
    if o.status == "accepted":
        target = flow.after_offer_stage(flow.stages_for_app(db, a, job))
        if target and a.current_stage != target.key:
            flow.move(db, user, a, target.key, note="Offer accepted", notify_candidate=False, background_tasks=background_tasks)
        flow.ensure_onboarding(db, a, cand)
        for t in db.query(OnboardingTask).filter(OnboardingTask.application_id == a.id, OnboardingTask.kind == "acknowledge",
                                                 OnboardingTask.title == flow.DEFAULT_ONBOARDING[0][0]).all():
            t.status, t.response, t.submitted_at, t.reviewed_by = "approved", "Offer accepted", flow.now(), user.id
        db.flush()
        mail = flow.welcome_mail(db, user, a, cand)
    db.commit()
    return {**offer_out(db, o), "email_status": mail}


@offers_router.post("/{oid}/withdraw")
def withdraw_offer(oid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    o, a = _offer_for(db, user, oid)
    if o.status in ("accepted", "declined", "withdrawn"):
        raise HTTPException(400, f"This offer is already {o.status}.")
    was_sent = o.status == "sent"
    o.status = "withdrawn"
    cand, _ = _names(db, a)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="offer_withdrawn", message=f"Offer for {o.job_title} withdrawn")
    if was_sent:
        msg = f"Hi {cand.name},\n\nThe offer for {o.job_title} has been withdrawn. The hiring team will contact you."
        flow.notify(db, company_id=a.company_id, kind="offer", title=f"Offer withdrawn: {o.job_title}", body=msg,
                    candidate=cand, email=True, sender=user, email_body=msg)
    db.commit()
    return offer_out(db, o)


# ================================================================ onboarding (recruiter)

def task_out(t: OnboardingTask) -> dict:
    return {"id": str(t.id), "application_id": str(t.application_id), "title": t.title, "description": t.description,
            "kind": t.kind, "required": t.required, "position": t.position, "due_date": _iso(t.due_date),
            "status": t.status, "response": t.response, "file_name": t.file_name, "file_size": t.file_size,
            "review_note": t.review_note, "submitted_at": _iso(t.submitted_at)}


@onboarding_router.get("")
def onboarding_list(company_id: UUID | None = None, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
    tasks = db.query(OnboardingTask).filter(OnboardingTask.company_id.in_(ids or [None])).all()
    by_app: dict = {}
    for t in tasks:
        by_app.setdefault(t.application_id, []).append(t)
    out = []
    for app_id, ts in by_app.items():
        a = db.query(Application).filter(Application.id == app_id).first()
        cand, job = _names(db, a)
        offer = db.query(Offer).filter(Offer.application_id == a.id, Offer.status == "accepted").first()
        out.append({"application_id": str(a.id), "candidate_id": str(cand.id), "candidate_name": cand.name,
                    "candidate_email": cand.email, "job_title": job.title, "status": a.status,
                    "joining_date": _iso(offer.joining_date) if offer else None, "total": len(ts),
                    "approved": sum(t.status == "approved" for t in ts),
                    "submitted": sum(t.status == "submitted" for t in ts),
                    "pending": sum(t.status in ("pending", "rejected") for t in ts)})
    out.sort(key=lambda x: (x["pending"] == 0 and x["submitted"] == 0, x["candidate_name"]))
    return out


@onboarding_router.get("/applications/{app_id}/tasks")
def app_tasks(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id)
    return [task_out(t) for t in db.query(OnboardingTask).filter(OnboardingTask.application_id == a.id)
            .order_by(OnboardingTask.position).all()]


@onboarding_router.post("/applications/{app_id}/start")
def start_onboarding(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    cand, _ = _names(db, a)
    n = flow.ensure_onboarding(db, a, cand)
    db.commit()
    return {"ok": True, "created": n}


class TaskIn(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    kind: str = "upload"
    description: str | None = Field(None, max_length=2000)
    due_date: datetime | None = None
    required: bool = True


@onboarding_router.post("/applications/{app_id}/tasks", status_code=201)
def add_task(app_id: UUID, body: TaskIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    if body.kind not in TASK_KINDS:
        raise HTTPException(400, "Unknown task type.")
    pos = db.query(OnboardingTask).filter(OnboardingTask.application_id == a.id).count()
    t = OnboardingTask(company_id=a.company_id, application_id=a.id, candidate_id=a.candidate_id, title=body.title.strip(),
                       kind=body.kind, description=body.description, due_date=flow.aware(body.due_date),
                       required=body.required, position=pos)
    db.add(t)
    db.commit()
    return task_out(t)


class ReviewIn(BaseModel):
    status: str = Field(..., pattern="^(approved|rejected)$")
    note: str | None = Field(None, max_length=1000)


def _task_for(db, user, tid, need="recruiter") -> tuple[OnboardingTask, Application]:
    t = db.query(OnboardingTask).filter(OnboardingTask.id == tid).first()
    if t is None:
        raise HTTPException(404, "Task not found.")
    return t, application_for(db, user, t.application_id, need)


@onboarding_router.post("/tasks/{tid}/review")
def review_task(tid: UUID, body: ReviewIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t, a = _task_for(db, user, tid)
    if t.status not in ("submitted", "approved", "rejected"):
        raise HTTPException(400, "The candidate hasn't submitted this yet.")
    t.status, t.review_note, t.reviewed_by = body.status, (body.note or "").strip() or None, user.id
    cand, _ = _names(db, a)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="onboarding_review", message=f"Onboarding · {t.title}: {body.status}" + (f" · {t.review_note}" if t.review_note else ""))
    if body.status == "rejected":
        msg = f"Hi {cand.name},\n\nPlease send \"{t.title}\" again as a reply to this e-mail." + (f"\nReason: {t.review_note}" if t.review_note else "")
        flow.notify(db, company_id=a.company_id, kind="onboarding", title=f"Please re-submit: {t.title}", body=msg,
                    candidate=cand, email=True, sender=user, email_body=msg)
    else:
        flow.finish_onboarding(db, user, a)
    db.commit()
    return task_out(t)


class CollectIn(BaseModel):
    response: str | None = Field(None, max_length=5000)
    filename: str | None = Field(None, max_length=255)
    content_base64: str | None = None


@onboarding_router.post("/tasks/{tid}/collect")
def collect_task(tid: UUID, body: CollectIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """The hiring team adds what the candidate sent by e-mail. Adding it also approves it."""
    t, a = _task_for(db, user, tid)
    if t.status == "approved":
        raise HTTPException(400, "This item is already done.")
    note = (body.response or "").strip()
    if t.kind == "upload" and body.content_base64:
        store_file(t, body.filename, body.content_base64, DOC_TYPES, 5, "PDF, JPG, PNG or Word")
    elif not note and t.kind != "acknowledge":
        raise HTTPException(400, "Choose a file, or write why it isn't needed." if t.kind == "upload" else "Fill in the details.")
    t.response = note or ("Confirmed" if t.kind == "acknowledge" else None)
    t.status, t.submitted_at, t.review_note, t.reviewed_by = "approved", flow.now(), None, user.id
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="onboarding_collected", message=f"Onboarding · {t.title} received")
    hired = flow.finish_onboarding(db, user, a)
    db.commit()
    return {**task_out(t), "hired": hired}


@onboarding_router.get("/tasks/{tid}/file")
def task_file(tid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t, _ = _task_for(db, user, tid, "viewer")
    data = db.query(OnboardingTask.file_data).filter(OnboardingTask.id == t.id).scalar()
    if not data:
        raise HTTPException(404, "No file uploaded.")
    safe = re.sub(r"[^\w.\- ]", "_", t.file_name or "document")
    return Response(data, media_type=t.file_type or "application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{safe}"'})


@onboarding_router.delete("/tasks/{tid}")
def delete_task(tid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t, _ = _task_for(db, user, tid)
    db.delete(t)
    db.commit()
    return {"ok": True}


# ================================================================ reports

def _apps_for(db, user, company_id, job_id, days):
    ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
    q = db.query(Application).filter(Application.company_id.in_(ids or [None]))
    if job_id:
        q = q.filter(Application.job_id == job_id)
    apps = q.all()
    if days:
        since = flow.now() - timedelta(days=days)
        apps = [a for a in apps if flow.aware(a.applied_at) >= since]
    return ids, apps


@reports_router.get("")
def report(company_id: UUID | None = None, job_id: UUID | None = None, days: int | None = None,
           db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ids, apps = _apps_for(db, user, company_id, job_id, days)
    app_ids = [a.id for a in apps] or [None]
    moves: dict = {}
    for m in db.query(StageMove).filter(StageMove.application_id.in_(app_ids)).all():
        moves.setdefault(m.application_id, []).append(m)
    # funnel: stages of the job (or company default), how many reached each
    if job_id:
        job = db.query(Job).filter(Job.id == job_id).first()
        stages = flow.stages_for_job(db, job)
    elif len(ids) == 1:
        stages = flow.company_stages(db, ids[0])
    else:
        stages = None
    funnel = []
    if stages:
        order = [s for s in stages if s.kind != "rejected"]
        idx = {s.key: i for i, s in enumerate(order)}
        reached = [0] * len(order)
        for a in apps:
            seen = {m.to_stage for m in moves.get(a.id, [])} | {m.from_stage for m in moves.get(a.id, []) if m.from_stage}
            seen.add(a.current_stage)
            top = max([idx[k] for k in seen if k in idx] or [0])
            for i in range(top + 1):
                reached[i] += 1
        now_in = {}
        for a in apps:
            now_in[a.current_stage] = now_in.get(a.current_stage, 0) + 1
        for i, s in enumerate(order):
            funnel.append({"key": s.key, "name": s.name, "reached": reached[i], "current": now_in.get(s.key, 0),
                           "conversion": round(100 * reached[i] / reached[i - 1]) if i and reached[i - 1] else (100 if reached[0] else 0)})
        rej = next((s for s in stages if s.kind == "rejected"), None)
        if rej:
            funnel.append({"key": rej.key, "name": rej.name, "reached": now_in.get(rej.key, 0), "current": now_in.get(rej.key, 0), "conversion": None})
    hired = [a for a in apps if a.status == "hired"]
    tth = []
    for a in hired:
        hm = [m for m in moves.get(a.id, []) if m.to_stage == a.current_stage]
        if hm:
            tth.append((flow.aware(max(m.created_at for m in hm)) - flow.aware(a.applied_at)).total_seconds() / 86400)
    offers = db.query(Offer).filter(Offer.company_id.in_(ids or [None])).all()
    if job_id or days:
        offers = [o for o in offers if o.application_id in set(app_ids)]
    sent = [o for o in offers if o.status in ("sent", "accepted", "declined", "expired")]
    accepted = [o for o in offers if o.status == "accepted"]
    sch = db.query(InterviewSchedule).filter(InterviewSchedule.application_id.in_(app_ids)).all()
    ai = [r.ai_score for r in sch if r.kind == "ai_interview" and r.ai_score is not None]
    matches = [a.match_score for a in apps if a.match_score is not None]
    sources, by_job = {}, {}
    for a in apps:
        sources[a.source or "direct"] = sources.get(a.source or "direct", 0) + 1
        j = by_job.setdefault(a.job_id, {"applicants": 0, "hired": 0, "rejected": 0, "active": 0})
        j["applicants"] += 1
        j[a.status if a.status in ("hired", "rejected") else "active"] += 1
    titles = {j.id: (j.title, j.status) for j in db.query(Job).filter(Job.id.in_(list(by_job) or [None])).all()}
    weeks: dict = {}
    for a in apps:
        d = flow.aware(a.applied_at).astimezone(IST).date()
        wk = (d - timedelta(days=d.weekday())).isoformat()
        weeks[wk] = weeks.get(wk, 0) + 1
    return {
        "totals": {
            "applications": len(apps), "active": sum(a.status in ("active", "on_hold", "needs_review") for a in apps),
            "hired": len(hired), "rejected": sum(a.status == "rejected" for a in apps),
            "interviews_scheduled": sum(r.kind != "ai_interview" for r in sch),
            "interviews_completed": sum(r.status == "completed" for r in sch),
            "ai_interviews": sum(r.kind == "ai_interview" for r in sch),
            "avg_ai_score": round(sum(ai) / len(ai)) if ai else None,
            "avg_match": round(sum(matches) / len(matches)) if matches else None,
            "offers_sent": len(sent), "offers_accepted": len(accepted),
            "offer_acceptance": round(100 * len(accepted) / len(sent)) if sent else None,
            "avg_days_to_hire": round(sum(tth) / len(tth), 1) if tth else None,
        },
        "funnel": funnel,
        "sources": [{"source": k, "count": v} for k, v in sorted(sources.items(), key=lambda x: -x[1])],
        "jobs": [{"job_id": str(k), "title": titles.get(k, ("?", ""))[0], "job_status": titles.get(k, ("", ""))[1], **v}
                 for k, v in sorted(by_job.items(), key=lambda x: -x[1]["applicants"])],
        "weekly": [{"week": k, "applications": v} for k, v in sorted(weeks.items())],
    }


@reports_router.get("/export.csv")
def export_csv(company_id: UUID | None = None, job_id: UUID | None = None, days: int | None = None,
               db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    _, apps = _apps_for(db, user, company_id, job_id, days)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Candidate", "Email", "Job", "Stage", "Status", "Match %", "AI interview %", "Source", "Applied"])
    stage_names: dict = {}
    for a in apps:
        cand, job = _names(db, a)
        if a.id not in stage_names:
            stage_names[a.id] = {s.key: s.name for s in flow.stages_for_app(db, a, job)}
        ai = (db.query(InterviewSchedule.ai_score).filter(InterviewSchedule.application_id == a.id,
                                                          InterviewSchedule.ai_score.isnot(None)).first())
        safe = lambda v: ("'" + v) if isinstance(v, str) and v[:1] in "=+-@" else v  # noqa: E731 - CSV injection guard
        w.writerow([safe(cand.name), safe(cand.email), safe(job.title), stage_names[a.id].get(a.current_stage, a.current_stage),
                    a.status, a.match_score if a.match_score is not None else "", ai[0] if ai else "", safe(a.source or ""),
                    flow.aware(a.applied_at).astimezone(IST).strftime("%Y-%m-%d")])
    db.commit()
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="recruitment-report.csv"'})


_ = OFFER_STATUSES
