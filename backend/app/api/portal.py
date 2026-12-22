"""v125 Phase 9: candidate portal - a candidate sees ONLY their own data.

  GET  /api/portal/overview                 my applications (stage progress), interviews, offers,
                                            onboarding tasks and notifications
  POST /api/portal/offers/{id}/respond      accept / decline an offer that was sent to me
  POST /api/portal/tasks/{id}/submit        complete an onboarding task (form text / document upload)
  POST /api/portal/notifications/read-all

A candidate login is matched to ATS candidate records by user id, or by the
same e-mail address (and then linked). Match scores, AI suggestions, internal
notes and interviewer feedback are never returned here.
"""

from __future__ import annotations

import base64
import binascii
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.application import Application
from app.models.candidate import Candidate
from app.models.company import Company
from app.models.job import Job
from app.models.recruit_flow import InterviewSchedule, Offer, OnboardingTask, RecruitNotification
from app.models.user import User
from app.services import company_access as access
from app.services import email_ownership as ownership
from app.services import recruit_extra as extra
from app.services import recruit_flow as flow

router = APIRouter(prefix="/api/portal", tags=["Candidate portal"])

MAX_DOC = 5 * 1024 * 1024
DOC_TYPES = {".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
             ".doc": "application/msword",
             ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"}


def my_candidates(db: Session, user: User) -> list[Candidate]:
    if (user.role or "").lower() != "candidate":
        raise HTTPException(403, "The candidate portal is for candidate accounts.")
    email = (user.email or "").strip().lower()
    rows = db.query(Candidate).filter(or_(Candidate.user_id == user.id, func.lower(Candidate.email) == email)).all()
    linked = False
    # a matching address is only proof when this login really owns it
    owner = ownership.owns_email(db, user) if any(c.user_id is None for c in rows) else False
    for c in rows:
        if owner and c.user_id is None and (c.email or "").lower() == email:
            c.user_id, linked = user.id, True
    if linked:
        db.commit()
    return [c for c in rows if c.user_id == user.id]


def _iso(dt):
    dt = flow.aware(dt)
    return dt.isoformat() if dt else None


@router.get("/overview")
def overview(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    cands = my_candidates(db, user)
    cids = [c.id for c in cands] or [None]
    apps = db.query(Application).filter(Application.candidate_id.in_(cids)).order_by(Application.applied_at.desc()).all()
    try:
        if flow.sync_ai(db, list({a.company_id for a in apps})):
            db.commit()
    except Exception as exc:  # noqa: BLE001
        db.rollback()
        print("portal: AI sync skipped:", exc)
    out_apps, app_ids = [], [a.id for a in apps] or [None]
    for a in apps:
        job = db.query(Job).filter(Job.id == a.job_id).first()
        company = db.query(Company).filter(Company.id == a.company_id).first()
        stages = flow.stages_for_app(db, a, job)
        visible = [s for s in stages if s.kind != "rejected"]
        cur = flow.stage_of(stages, a.current_stage)
        idx = next((i for i, s in enumerate(visible) if s.key == a.current_stage), None)
        cfg = extra.settings_for(db, a.company_id)
        scheds = (db.query(InterviewSchedule).filter(InterviewSchedule.application_id == a.id,
                                                     InterviewSchedule.status.in_(("scheduled", "invited", "in_progress")))
                  .order_by(InterviewSchedule.created_at.desc()).all())
        from app.models.recruit_extra import AssignmentTask, RoundFeedback

        task = (db.query(AssignmentTask).filter(AssignmentTask.application_id == a.id, AssignmentTask.stage_key == a.current_stage,
                                                AssignmentTask.status != "cancelled").order_by(AssignmentTask.sent_at.desc()).first())
        prep = []
        if a.status in ("active", "on_hold", "needs_review"):
            for j, st in enumerate(visible):
                if st.kind in ("offer", "onboarding", "hired") or (idx is not None and j < idx):
                    continue
                stat = "current" if j == idx else "upcoming"
                prep.append(extra.build_prep_kit(
                    stage=st, status=stat, job=job, company=company, settings=cfg,
                    schedule=next((r for r in scheds if r.stage_key == st.key and r.kind != "ai_interview"), None) if stat == "current" else None,
                    assignment=task if stat == "current" and st.kind == "assignment" else None))
                if len(prep) >= 3:
                    break
        assignments = [{"id": str(t.id), "title": t.title, "brief": t.brief, "due_at": _iso(t.due_at), "status": t.status,
                        "submission_text": t.submission_text, "submission_link": t.submission_link, "file_name": t.file_name,
                        "submitted_at": _iso(t.submitted_at)}
                       for t in db.query(AssignmentTask).filter(AssignmentTask.application_id == a.id,
                                                                AssignmentTask.status != "cancelled").order_by(AssignmentTask.sent_at).all()]
        feedback = [{"id": str(f.id), "round_name": f.round_name, "feedback": {k: v for k, v in (f.feedback or {}).items() if k != "basis"},
                     "shared_at": _iso(f.shared_at)}
                    for f in db.query(RoundFeedback).filter(RoundFeedback.application_id == a.id, RoundFeedback.shared_at.isnot(None)).all()]
        welcome = {"welcome_kit": cfg.get("welcome_kit"), "day1_plan": cfg.get("day1_plan")} if a.status == "hired" or (cur and cur.kind == "onboarding") else None
        out_apps.append({
            "prep": prep, "assignments": assignments, "feedback": feedback, "welcome": welcome,
            "id": str(a.id), "job_title": job.title, "company": company.name if company else "",
            "company_logo": company.logo_url if company else None, "location": job.location,
            "employment_type": job.employment_type, "status": a.status,
            "stage": cur.name if cur else a.current_stage, "stage_kind": cur.kind if cur else None,
            "stage_index": idx, "stages": [s.name for s in visible], "applied_at": _iso(a.applied_at),
        })
    interviews = []
    for r in (db.query(InterviewSchedule).filter(InterviewSchedule.application_id.in_(app_ids),
                                                 InterviewSchedule.status != "cancelled").all()):
        a = next(x for x in apps if x.id == r.application_id)
        job_title = db.query(Job.title).filter(Job.id == a.job_id).scalar()
        interviews.append({"id": str(r.id), "application_id": str(a.id), "job_title": job_title, "title": r.title,
                           "kind": r.kind, "mode": r.mode, "start_at": _iso(r.start_at), "duration_min": r.duration_min,
                           "meeting_link": r.meeting_link if r.status in ("scheduled", "invited", "in_progress") else None,
                           "location": r.location, "status": r.status})
    interviews.sort(key=lambda x: x["start_at"] or "")
    offers = []
    for o in db.query(Offer).filter(Offer.application_id.in_(app_ids),
                                    Offer.status.in_(("sent", "accepted", "declined", "expired"))).all():
        if o.status == "sent" and o.expires_at and flow.aware(o.expires_at) < flow.now():
            o.status = "expired"
            db.commit()
        offers.append({"id": str(o.id), "application_id": str(o.application_id), "job_title": o.job_title,
                       "company": flow.company_name(db, o.company_id), "salary": o.salary, "currency": o.currency,
                       "joining_date": _iso(o.joining_date), "expires_at": _iso(o.expires_at), "location": o.location,
                       "letter": o.letter, "status": o.status, "sent_at": _iso(o.sent_at),
                       "responded_at": _iso(o.responded_at)})
    tasks = [{"id": str(t.id), "application_id": str(t.application_id), "title": t.title, "description": t.description,
              "kind": t.kind, "required": t.required, "due_date": _iso(t.due_date), "status": t.status,
              "response": t.response, "file_name": t.file_name, "review_note": t.review_note,
              "submitted_at": _iso(t.submitted_at)}
             for t in db.query(OnboardingTask).filter(OnboardingTask.application_id.in_(app_ids))
             .order_by(OnboardingTask.position).all()]
    notes = [{"id": str(n.id), "kind": n.kind, "title": n.title, "body": n.body, "read": n.read_at is not None,
              "created_at": _iso(n.created_at)}
             for n in db.query(RecruitNotification).filter(RecruitNotification.candidate_id.in_(cids))
             .order_by(RecruitNotification.created_at.desc()).limit(100).all()]
    careers = any(extra.settings_for(db, cid).get("careers_page") for (cid,) in db.query(Company.id).filter(Company.archived_at.is_(None)).all())
    return {"name": cands[0].name if cands else (user.name or ""), "email": user.email,
            "email_verified": ownership.owns_email(db, user), "careers": careers, "applications": out_apps, "interviews": interviews,
            "offers": offers, "tasks": tasks, "notifications": notes}


@router.post("/verify-email/request")
def request_verification(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    my_candidates(db, user)  # candidate accounts only
    if ownership.owns_email(db, user):
        return {"ok": True, "status": "already confirmed"}
    status = ownership.request_link(db, user)
    if status != "sent":
        raise HTTPException(502, "The confirmation e-mail couldn't be sent. Please contact the hiring team.")
    return {"ok": True, "status": status}


class VerifyIn(BaseModel):
    token: str = Field(..., min_length=20, max_length=2000)


@router.post("/verify-email/confirm")
def confirm_verification(body: VerifyIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    my_candidates(db, user)
    ownership.confirm(db, user, body.token)
    return {"ok": True, "linked": len(my_candidates(db, user))}


class RespondIn(BaseModel):
    decision: str = Field(..., pattern="^(accept|decline)$")
    note: str | None = Field(None, max_length=2000)
    signature: str | None = Field(None, max_length=160)  # v127: e-sign = type your full name


@router.post("/offers/{oid}/respond")
def respond(oid: UUID, body: RespondIn, background_tasks: BackgroundTasks,
            db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    cids = [c.id for c in my_candidates(db, user)]
    o = db.query(Offer).filter(Offer.id == oid, Offer.candidate_id.in_(cids or [None])).first()
    if o is None:
        raise HTTPException(404, "Offer not found.")
    if o.status != "sent":
        raise HTTPException(400, f"This offer is {o.status}.")
    if o.expires_at and flow.aware(o.expires_at) < flow.now():
        o.status = "expired"
        db.commit()
        raise HTTPException(400, "This offer has expired. Please contact the hiring team.")
    a = db.query(Application).filter(Application.id == o.application_id).first()
    cand = db.query(Candidate).filter(Candidate.id == o.candidate_id).first()
    signed = None
    if body.decision == "accept":
        sig = " ".join((body.signature or "").split())
        if len(sig) < 3 or sig.lower() != " ".join((cand.name or "").split()).lower():
            raise HTTPException(400, f"To e-sign, type your full name exactly as it appears: {cand.name}")
        signed = f"E-signed by {sig} on {flow.now().strftime('%d %b %Y %H:%M UTC')}"
    o.status = "accepted" if body.decision == "accept" else "declined"
    o.responded_at = flow.now()
    o.response_note = " · ".join(x for x in (signed, (body.note or "").strip()) if x) or None
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user, actor_kind="candidate",
               action=f"offer_{o.status}", message=f"Candidate {o.status} the offer for {o.job_title}"
               + (f' · "{o.response_note}"' if o.response_note else ""))
    flow.notify(db, company_id=a.company_id, kind="offer", title=f"{cand.name} {o.status} the offer ({o.job_title})",
                body=o.response_note or "", link="/dashboard/offers", user_ids=flow.recruiter_ids(db, a.company_id))
    if o.status == "accepted":
        job = db.query(Job).filter(Job.id == a.job_id).first()
        target = flow.after_offer_stage(flow.stages_for_app(db, a, job))
        if target and a.current_stage != target.key:
            flow.move(db, None, a, target.key, note="Offer accepted by the candidate", actor_kind="candidate",
                      notify_candidate=False, background_tasks=background_tasks)
        flow.ensure_onboarding(db, a, cand)
        for t in db.query(OnboardingTask).filter(OnboardingTask.application_id == a.id, OnboardingTask.kind == "acknowledge",
                                                 OnboardingTask.title == flow.DEFAULT_ONBOARDING[0][0]).all():
            t.status, t.response, t.submitted_at = "approved", "Accepted in the portal", flow.now()  # accepting = confirming
        flow.notify(db, company_id=a.company_id, kind="onboarding", title="Welcome aboard! Complete your onboarding",
                    body="Your onboarding checklist is ready below.", candidate=cand)
    db.commit()
    return {"ok": True, "status": o.status}


class SubmitIn(BaseModel):
    response: str | None = Field(None, max_length=5000)
    filename: str | None = Field(None, max_length=255)
    content_base64: str | None = None


@router.post("/tasks/{tid}/submit")
def submit(tid: UUID, body: SubmitIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    cids = [c.id for c in my_candidates(db, user)]
    t = db.query(OnboardingTask).filter(OnboardingTask.id == tid, OnboardingTask.candidate_id.in_(cids or [None])).first()
    if t is None:
        raise HTTPException(404, "Task not found.")
    if t.status == "approved":
        raise HTTPException(400, "This task is already approved.")
    if t.kind == "upload":
        if not body.content_base64 or not body.filename:
            raise HTTPException(400, "Choose a file to upload.")
        ext = "." + body.filename.rsplit(".", 1)[-1].lower() if "." in body.filename else ""
        if ext not in DOC_TYPES:
            raise HTTPException(400, "Upload a PDF, JPG, PNG or Word file.")
        try:
            data = base64.b64decode(body.content_base64.split(",", 1)[-1], validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(400, "The file couldn't be read.") from None
        if not data or len(data) > MAX_DOC:
            raise HTTPException(400, "Files can be up to 5 MB.")
        t.file_name, t.file_type, t.file_size, t.file_data = body.filename[:255], DOC_TYPES[ext], len(data), data
        t.response = (body.response or "").strip() or None
    elif t.kind == "form":
        if not (body.response or "").strip():
            raise HTTPException(400, "Fill in the details.")
        t.response = body.response.strip()
    else:
        t.response = "Acknowledged"
    t.status, t.submitted_at, t.review_note = "submitted", flow.now(), None
    a = db.query(Application).filter(Application.id == t.application_id).first()
    cand = db.query(Candidate).filter(Candidate.id == t.candidate_id).first()
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user, actor_kind="candidate",
               action="onboarding_submitted", message=f"Onboarding · {t.title} submitted")
    flow.notify(db, company_id=a.company_id, kind="onboarding", title=f"{cand.name} submitted \"{t.title}\"",
                body="Review it in Onboarding.", link="/dashboard/onboarding", user_ids=flow.recruiter_ids(db, a.company_id))
    db.commit()
    return {"ok": True, "status": t.status}


@router.post("/notifications/read-all")
def read_all(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    cids = [c.id for c in my_candidates(db, user)]
    db.query(RecruitNotification).filter(RecruitNotification.candidate_id.in_(cids or [None]),
                                         RecruitNotification.read_at.is_(None)).update({"read_at": flow.now()},
                                                                                        synchronize_session=False)
    db.commit()
    return {"ok": True}


# ================================================================ v127: careers page / apply

@router.get("/jobs")
def open_jobs(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    my_candidates(db, user)  # candidate accounts only
    out = []
    for co in db.query(Company).filter(Company.archived_at.is_(None)).all():
        if not extra.settings_for(db, co.id).get("careers_page"):
            continue
        for j in db.query(Job).filter(Job.company_id == co.id, Job.status == "open").all():
            stages = [st.name for st in flow.stages_for_job(db, j) if st.kind != "rejected"]
            out.append({"id": str(j.id), "title": j.title, "company": co.name, "company_logo": co.logo_url,
                        "location": j.location, "employment_type": j.employment_type, "experience": j.experience_required,
                        "skills": j.required_skills or [], "description": j.description, "stages": stages})
    return out


class ApplyIn(BaseModel):
    job_id: UUID
    phone: str | None = Field(None, max_length=40)
    filename: str = Field(..., min_length=1, max_length=255)
    content_base64: str = Field(..., min_length=10)


@router.post("/apply", status_code=201)
def apply(body: ApplyIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    my_candidates(db, user)
    job = db.query(Job).filter(Job.id == body.job_id, Job.status == "open").first()
    if job is None or not extra.settings_for(db, job.company_id).get("careers_page"):
        raise HTTPException(404, "This job isn't open for applications.")
    try:
        data = base64.b64decode(body.content_base64.split(",", 1)[-1], validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "The resume couldn't be read.") from None
    if not data or len(data) > MAX_DOC:
        raise HTTPException(400, "Resumes can be up to 5 MB.")
    if not (data.startswith(b"%PDF-") or data.startswith(b"PK")):
        raise HTTPException(400, "Upload your resume as a PDF or Word (.docx) file.")
    from app.api.candidates import apply_to_job, store_resume

    email = (user.email or "").strip().lower()
    cand = db.query(Candidate).filter(Candidate.company_id == job.company_id, func.lower(Candidate.email) == email).first()
    if cand is None:
        cand = Candidate(company_id=job.company_id, name=user.name or email.split("@")[0], email=email,
                         phone=(body.phone or "").strip() or None, user_id=user.id, source="Careers page", created_by=None)
        db.add(cand)
        db.flush()
    elif cand.user_id != user.id:
        # the recruiter already has a profile for this address: don't let an unproven login change it
        raise HTTPException(403, "Confirm your e-mail address first, then apply again.")
    elif body.phone and not cand.phone:
        cand.phone = body.phone.strip()
    store_resume(db, cand, body.filename, data, actor=user, actor_kind="candidate")
    a = apply_to_job(db, user, cand, job, source="Careers page", actor_kind="candidate")
    flow.notify(db, company_id=job.company_id, kind="stage", title=f"New application: {cand.name} for {job.title}",
                body="Applied from the careers page.", link=f"/dashboard/ats/candidates/{cand.id}",
                user_ids=flow.recruiter_ids(db, job.company_id))
    flow.notify(db, company_id=job.company_id, kind="stage", title=f"Application received: {job.title}",
                body=f"Thanks for applying to {job.title}. You can follow every step here.", candidate=cand)
    db.commit()
    return {"ok": True, "application_id": str(a.id)}


class AssignmentSubmitIn(BaseModel):
    text: str | None = Field(None, max_length=10000)
    link: str | None = Field(None, max_length=500)
    filename: str | None = Field(None, max_length=255)
    content_base64: str | None = None


@router.post("/assignments/{tid}/submit")
def submit_assignment(tid: UUID, body: AssignmentSubmitIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    from app.models.recruit_extra import AssignmentTask

    cids = [c.id for c in my_candidates(db, user)]
    t = db.query(AssignmentTask).filter(AssignmentTask.id == tid).first()
    a = db.query(Application).filter(Application.id == t.application_id).first() if t else None
    if t is None or a is None or a.candidate_id not in cids:
        raise HTTPException(404, "Assignment not found.")
    if t.status not in ("sent", "submitted"):
        raise HTTPException(400, f"This assignment is {t.status}.")
    link = (body.link or "").strip() or None
    if link and not link.startswith("https://"):
        raise HTTPException(400, "The link must start with https://")
    if body.content_base64:
        name = body.filename or "submission"
        ext = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
        types = {**DOC_TYPES, ".zip": "application/zip", ".txt": "text/plain", ".md": "text/markdown", ".py": "text/x-python",
                 ".js": "text/javascript", ".ipynb": "application/json"}
        if ext not in types:
            raise HTTPException(400, "Upload a PDF, Word, ZIP, image, text or code file.")
        try:
            data = base64.b64decode(body.content_base64.split(",", 1)[-1], validate=True)
        except (binascii.Error, ValueError):
            raise HTTPException(400, "The file couldn't be read.") from None
        if not data or len(data) > 10 * 1024 * 1024:
            raise HTTPException(400, "Files can be up to 10 MB.")
        t.file_name, t.file_type, t.file_size, t.file_data = name[:255], types[ext], len(data), data
    if not (link or (body.text or "").strip() or t.file_name):
        raise HTTPException(400, "Add a file, a link or a short note.")
    t.submission_text, t.submission_link = (body.text or "").strip() or None, link
    late = t.due_at and flow.aware(t.due_at) < flow.now()
    t.status, t.submitted_at = "submitted", flow.now()
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user, actor_kind="candidate",
               action="assignment_submitted", message=f'Assignment "{t.title}" submitted' + (" (after the due date)" if late else ""))
    flow.notify(db, company_id=a.company_id, kind="assignment", title=f"{cand.name} submitted \"{t.title}\"",
                body="Review and score it on the candidate profile.", link=f"/dashboard/ats/candidates/{cand.id}",
                user_ids=flow.recruiter_ids(db, a.company_id))
    db.commit()
    return {"ok": True, "status": t.status}


class RescheduleIn(BaseModel):
    message: str = Field(..., min_length=3, max_length=1000)


@router.post("/interviews/{sid}/reschedule-request")
def reschedule_request(sid: UUID, body: RescheduleIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    cids = [c.id for c in my_candidates(db, user)]
    r = db.query(InterviewSchedule).filter(InterviewSchedule.id == sid).first()
    a = db.query(Application).filter(Application.id == r.application_id).first() if r else None
    if r is None or a is None or a.candidate_id not in cids or r.status != "scheduled":
        raise HTTPException(404, "Interview not found.")
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user, actor_kind="candidate",
               action="reschedule_requested", message=f'Asked to reschedule {r.title}: "{body.message.strip()}"')
    flow.notify(db, company_id=a.company_id, kind="interview", title=f"{cand.name} asked to reschedule {r.title}",
                body=body.message.strip(), link="/dashboard/schedule", user_ids=flow.recruiter_ids(db, a.company_id))
    db.commit()
    return {"ok": True}
