"""v125: the recruitment pipeline engine (Phases 4-9).

One place that every screen and API goes through, so the flow is the same
whether a recruiter drags a card, approves an AI suggestion or a candidate
accepts an offer:

  apply -> screening suggestion -> stage moves (history + notifications)
        -> stage automation (AI interview invite / schedule / e-mail / offer draft)
        -> AI interview result sync -> suggestion -> offer (approval) -> accept
        -> Hired + onboarding checklist

Safety rules (from the plan):
  * AI never rejects or sends an offer by itself - it only creates suggestions.
  * Every stage change is stored in stage_moves and the candidate activity log.
  * Existing AI interview engine is reused (hiring.invite_candidates); nothing
    in the interview flow is changed.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.models.application import Application
from app.models.candidate import Candidate
from app.models.company import Company, CompanyMember
from app.models.job import Job
from app.models.recruit_flow import (AISuggestion, InterviewSchedule, OnboardingTask, PipelineStage,
                                     RecruitNotification, StageMove)
from app.models.user import User
from app.services import company_access as access

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

DEFAULT_STAGES = [
    {"key": "applied", "name": "Applied", "kind": "applied", "color": "slate",
     "automation": {"action": "none", "auto_advance_score": 70, "reject_below": 30, "notify_candidate": False}},
    {"key": "screening", "name": "Resume Screening", "kind": "screening", "color": "sky",
     "automation": {"action": "none", "notify_candidate": True}},
    {"key": "ai_interview", "name": "AI Video Interview", "kind": "ai_interview", "color": "violet",
     "automation": {"action": "send_ai_interview", "require_approval": True, "pass_score": 60, "notify_candidate": False}},
    {"key": "technical", "name": "Technical Round", "kind": "interview", "color": "indigo",
     "automation": {"action": "schedule_interview", "interview_kind": "technical", "notify_candidate": True}},
    {"key": "hr", "name": "HR Round", "kind": "interview", "color": "amber",
     "automation": {"action": "schedule_interview", "interview_kind": "hr", "notify_candidate": True}},
    {"key": "offer", "name": "Offer", "kind": "offer", "color": "emerald",
     "automation": {"action": "create_offer", "notify_candidate": False}},
    {"key": "onboarding", "name": "Onboarding", "kind": "onboarding", "color": "brand",
     "automation": {"action": "none", "notify_candidate": False}},
    {"key": "hired", "name": "Hired", "kind": "hired", "color": "green",
     "automation": {"action": "none", "notify_candidate": True}},
    {"key": "rejected", "name": "Closed", "kind": "rejected", "color": "rose",
     "automation": {"action": "none", "notify_candidate": False}},
]

DEFAULT_ONBOARDING = [
    ("Accept the offer letter", "acknowledge", "Read and confirm the offer letter terms."),
    ("ID proof (Aadhaar / PAN / Passport)", "upload", "Upload a clear photo or PDF of a government ID."),
    ("Address proof", "upload", "Utility bill, rental agreement or Aadhaar."),
    ("Education certificates", "upload", "Highest degree certificate / mark sheets (one PDF)."),
    ("Previous employment documents", "upload", "Relieving letter and last 3 payslips (if any)."),
    ("Bank account details", "form", "Account holder name, account number, IFSC, bank name."),
    ("Emergency contact", "form", "Name, relation and phone number."),
]


def now() -> datetime:
    return datetime.now(timezone.utc)


def aware(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", (text or "").lower()).strip("_")
    return (s or "stage")[:50]


# ---------------------------------------------------------------- stages

def _create_defaults(db: Session, company_id, job_id=None) -> list[PipelineStage]:
    rows = []
    for i, s in enumerate(DEFAULT_STAGES):
        row = PipelineStage(company_id=company_id, job_id=job_id, key=s["key"], name=s["name"], kind=s["kind"],
                            color=s["color"], position=i, automation=dict(s["automation"]))
        db.add(row)
        rows.append(row)
    db.flush()
    return rows


def company_stages(db: Session, company_id) -> list[PipelineStage]:
    rows = (db.query(PipelineStage).filter(PipelineStage.company_id == company_id, PipelineStage.job_id.is_(None))
            .order_by(PipelineStage.position).all())
    return rows or _create_defaults(db, company_id)


def stages_for_job(db: Session, job: Job) -> list:
    """The rounds a candidate goes through: the saved ones + the aptitude test when this job has it on."""
    from app.services.aptitude import with_round

    return with_round(db, saved_stages_for_job(db, job), job)


def saved_stages_for_job(db: Session, job: Job) -> list[PipelineStage]:
    rows = (db.query(PipelineStage).filter(PipelineStage.job_id == job.id).order_by(PipelineStage.position).all())
    return rows or company_stages(db, job.company_id)


def stages_for_app(db: Session, a: Application, job: Job | None = None) -> list:
    """v127: the job's stages + rounds added just for this candidate."""
    from app.services.recruit_extra import stages_with_extras

    job = job or db.query(Job).filter(Job.id == a.job_id).first()
    return stages_with_extras(db, stages_for_job(db, job), a.id)


def job_has_own(db: Session, job_id) -> bool:
    return db.query(PipelineStage.id).filter(PipelineStage.job_id == job_id).first() is not None


def stage_of(stages, key) -> PipelineStage | None:
    return next((s for s in stages if s.key == key), None)


def first_stage(stages) -> PipelineStage:
    return next((s for s in stages if s.kind == "applied"), stages[0])


def next_stage(stages, key) -> PipelineStage | None:
    """Next stage in order, skipping the terminal rejected stage."""
    order = [s for s in stages if s.kind != "rejected"]
    for i, s in enumerate(order):
        if s.key == key and i + 1 < len(order):
            return order[i + 1]
    return None


def stage_dict(s: PipelineStage) -> dict:
    return {"id": str(s.id), "key": s.key, "name": s.name, "kind": s.kind, "position": s.position,
            "color": s.color, "automation": s.automation or {}, "job_id": str(s.job_id) if s.job_id else None}


# ---------------------------------------------------------------- people + mail

def recruiter_ids(db: Session, company_id) -> list:
    company = db.query(Company).filter(Company.id == company_id).first()
    ids = {company.created_by} if company and company.created_by else set()
    for (uid,) in db.query(CompanyMember.user_id).filter(CompanyMember.company_id == company_id,
                                                          CompanyMember.role.in_(("owner", "recruiter"))).all():
        ids.add(uid)
    return [i for i in ids if i]


def company_name(db: Session, company_id) -> str:
    return db.query(Company.name).filter(Company.id == company_id).scalar() or "the hiring team"


def owner_email(db: Session, company_id) -> str | None:
    """Replies to automatic e-mails go to the company owner."""
    return (db.query(User.email).join(Company, Company.created_by == User.id).filter(Company.id == company_id).scalar())


def send_mail(sender: User | None, to: str, subject: str, body: str, from_name: str | None = None,
              attachments: list | None = None, reply_to: str | None = None) -> str:
    to = (to or "").strip()
    if not EMAIL_RE.match(to):
        return "not sent (no e-mail address)"
    try:
        from app.config import settings
        from app.services import mailbox as mailbox_service
        from app.services.email_service import send_email

        sent, info = send_email(
            to, subject, body, from_name=from_name or settings.company_name,
            reply_to=getattr(sender, "email", None) or reply_to,
            mailbox=mailbox_service.gmail_account(sender) if sender is not None else None,
            attachments=attachments,
        )
        return "sent" if sent else f"not sent ({info})"[:200]
    except Exception as exc:  # noqa: BLE001
        return f"not sent ({type(exc).__name__})"


def notify(db: Session, *, company_id, kind: str, title: str, body: str = "", link: str | None = None,
           user_ids=None, candidate: Candidate | None = None, email: bool = False,
           sender: User | None = None, email_subject: str | None = None, email_body: str | None = None) -> str | None:
    """In-app notification for recruiters (user_ids) and / or an e-mail to the candidate.
    Candidates never sign in: the e-mail is all they get, and their reply goes to the hiring team.
    Returns the e-mail status ("sent" or the reason it wasn't)."""
    status = None
    for uid in set(user_ids or []):
        db.add(RecruitNotification(company_id=company_id, user_id=uid, kind=kind, title=title[:300],
                                   body=body, link=link))
    if candidate is not None:
        if email:
            from app.services.recruit_extra import settings_for

            if not settings_for(db, company_id).get("notify_email", True):
                email, status = False, "not sent (e-mails are off for this company)"
        if email:
            status = send_mail(sender, candidate.email, email_subject or title,
                               email_body or body, from_name=company_name(db, company_id),
                               reply_to=None if sender else owner_email(db, company_id))
        db.add(RecruitNotification(company_id=company_id, candidate_id=candidate.id, kind=kind, title=title[:300],
                                   body=email_body or body, email_status=status))
    return status


def render(template: str, ctx: dict) -> str:
    return re.sub(r"\{(\w+)\}", lambda m: str(ctx.get(m.group(1), m.group(0))), template or "")


def _ctx(db, a: Application, cand: Candidate, job: Job, stage: PipelineStage | None) -> dict:
    return {"name": cand.name, "job": job.title, "company": company_name(db, a.company_id),
            "stage": stage.name if stage else a.current_stage}


# ---------------------------------------------------------------- moves

def move(db: Session, user: User | None, a: Application, to_key: str, *, note: str | None = None,
         notify_candidate: bool | None = None, actor_kind: str = "recruiter",
         background_tasks: BackgroundTasks | None = None, run_automation: bool = True) -> StageMove:
    job = db.query(Job).filter(Job.id == a.job_id).first()
    stages = stages_for_app(db, a, job)
    target = stage_of(stages, to_key)
    if target is None:
        raise HTTPException(400, "That stage isn't in this job's pipeline.")
    if a.current_stage == to_key:
        raise HTTPException(400, f"The candidate is already in {target.name}.")
    old = stage_of(stages, a.current_stage)
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()

    mv = StageMove(application_id=a.id, company_id=a.company_id, from_stage=a.current_stage, to_stage=to_key,
                   actor_id=getattr(user, "id", None), actor_kind=actor_kind, note=(note or "").strip() or None)
    db.add(mv)
    a.current_stage = to_key
    a.updated_at = now()
    if target.kind == "hired":
        a.status, a.final_decision = "hired", "hired"
    elif target.kind == "rejected":
        a.status, a.final_decision = "rejected", "rejected"
    elif a.status in ("rejected", "hired", "needs_review", "withdrawn"):
        a.status, a.final_decision = "active", None

    # pending suggestions about the old stage are out of date now
    for s in db.query(AISuggestion).filter(AISuggestion.application_id == a.id, AISuggestion.status == "pending").all():
        if s.kind in ("advance", "reject", "review") or (s.payload or {}).get("stage") == (old.key if old else None):
            s.status, s.decided_at = "dismissed", now()

    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               actor_kind=actor_kind, action="stage_moved",
               message=f"{job.title}: {old.name if old else a.current_stage} → {target.name}"
               + (f' · note: "{mv.note}"' if mv.note else ""),
               details={"from": mv.from_stage, "to": to_key})

    auto = target.automation or {}
    tell = auto.get("notify_candidate", False) if notify_candidate is None else notify_candidate
    ctx = _ctx(db, a, cand, job, target)
    if target.kind == "rejected":
        subject = f"Update on your application for {job.title}"
        body = (f"Hi {cand.name},\n\nThank you for your interest in the {job.title} role at {ctx['company']}. "
                "After careful review we won't be moving forward with your application at this time.\n\n"
                "We wish you the very best.\n")
    elif target.kind == "hired":
        subject = f"Welcome to {ctx['company']}!"
        body = f"Hi {cand.name},\n\nCongratulations - you've been hired as {job.title}.\n"
    else:
        subject = render(auto.get("email_subject") or "Your application moved to {stage}", ctx)
        body = render(auto.get("email_body") or "Hi {name},\n\nGood news - your application for {job} at {company} has moved to the {stage} stage.\n", ctx)
    notify(db, company_id=a.company_id, kind="stage", title=f"{cand.name} moved to {target.name}",
           body=f"{job.title}", link=f"/dashboard/ats/candidates/{cand.id}",
           user_ids=[i for i in recruiter_ids(db, a.company_id) if i != getattr(user, "id", None)])
    if tell:
        notify(db, company_id=a.company_id, kind="stage", title=subject, body=body, candidate=cand,
               email=True, sender=user, email_subject=subject, email_body=body)

    if target.kind in ("onboarding", "hired"):
        ensure_onboarding(db, a, cand)
    if run_automation:
        on_enter(db, user, a, target, cand, job, background_tasks)
    return mv


def on_enter(db, user, a, stage: PipelineStage, cand, job, background_tasks) -> None:
    from app.services.recruit_extra import settings_for

    auto = stage.automation or {}
    action = auto.get("action") or "none"
    if stage.kind == "screening" and action == "none" and a.match_score is not None and a.status == "active":
        # the resume score decides this round, so the next step is ready right away
        stages = stages_for_app(db, a, job)
        mark, nxt = int((first_stage(stages).automation or {}).get("auto_advance_score", 70)), next_stage(stages, stage.key)
        why = f"Resume match {a.match_score}% (shortlist mark {mark}%)."
        if nxt and a.match_score >= mark and not autopilot_advance(db, a, nxt, f"AI Autopilot: {why}"):
            suggest(db, a, "advance", title=f"Move {cand.name} → {nxt.name}", reason=why, payload={"to_stage": nxt.key})
        return
    autopilot = settings_for(db, a.company_id).get("autopilot", False)
    if action == "send_aptitude_test":
        from app.services import aptitude

        aptitude.on_enter(db, user, a, cand, autopilot)
        return
    if action == "send_assignment":
        if autopilot or not auto.get("require_approval", True):
            send_assignment(db, user, a, stage, cand, job)
        else:
            suggest(db, a, "send_assignment", source="automation", stage=stage.key,
                    title=f"Send the {stage.name} to {cand.name}",
                    reason=f"{cand.name} entered {stage.name}. Approve to e-mail the brief (due in {int(auto.get('due_days') or 3)} days).")
        return
    if action == "send_ai_interview":
        iv = auto.get("interview_id") or (str(job.interview_id) if getattr(job, "interview_id", None) else None)
        if not iv:
            suggest(db, a, "send_ai_interview", source="automation", stage=stage.key,
                    title=f"Send an AI interview to {cand.name}",
                    reason=f"{stage.name} has no AI interview chosen yet. Pick one in Pipeline settings, then approve.")
        elif auto.get("require_approval", True) and not autopilot:
            suggest(db, a, "send_ai_interview", source="automation", stage=stage.key, payload={"interview_id": iv},
                    title=f"Send the AI interview to {cand.name}",
                    reason=f"{cand.name} entered {stage.name}. Approve to e-mail the AI interview link.")
        else:
            try:
                sender = user
                if sender is None:  # autopilot: the interview's owner sends it
                    from app.models.interview import Interview
                    from uuid import UUID as _U

                    owner = db.query(Interview.created_by).filter(Interview.id == _U(str(iv))).scalar()
                    sender = db.query(User).filter(User.id == owner).first() if owner else None
                own = BackgroundTasks() if background_tasks is None else None
                send_ai_interview(db, sender, a, iv, stage.key, background_tasks or own)
                if own is not None:  # nobody else runs these: without this the invitation e-mail never left
                    db.commit()
                    for t in own.tasks:
                        t.func(*t.args, **t.kwargs)
            except HTTPException as exc:
                suggest(db, a, "send_ai_interview", source="automation", stage=stage.key, payload={"interview_id": iv},
                        title=f"AI interview for {cand.name} wasn't sent", reason=str(exc.detail))
    elif action == "schedule_interview":
        suggest(db, a, "schedule_interview", source="automation", stage=stage.key,
                payload={"interview_kind": auto.get("interview_kind") or "technical"},
                title=f"Schedule the {stage.name} for {cand.name}",
                reason=f"{cand.name} entered {stage.name}. Pick a time and interviewers.")
    elif action == "send_email" and auto.get("email_body"):
        ctx = _ctx(db, a, cand, job, stage)
        if not auto.get("notify_candidate"):
            subject = render(auto.get("email_subject") or "Update on your application", ctx)
            body = render(auto["email_body"], ctx)
            notify(db, company_id=a.company_id, kind="email", title=subject, body=body, candidate=cand,
                   email=True, sender=user, email_subject=subject, email_body=body)
    elif action == "create_offer":
        suggest(db, a, "create_offer", source="automation", stage=stage.key,
                title=f"Prepare an offer for {cand.name}",
                reason="Offers are always prepared and approved by a person before they are sent.")


# ---------------------------------------------------------------- suggestions

def suggest(db, a: Application, kind: str, *, title: str, reason: str, source: str = "screening",
            stage: str | None = None, payload: dict | None = None, replace: bool = True) -> AISuggestion:
    if replace:
        for s in db.query(AISuggestion).filter(AISuggestion.application_id == a.id, AISuggestion.kind == kind,
                                               AISuggestion.status == "pending").all():
            s.status, s.decided_at = "dismissed", now()
    s = AISuggestion(company_id=a.company_id, application_id=a.id, kind=kind, source=source, title=title[:300],
                     reason=reason, payload={**(payload or {}), "stage": stage or a.current_stage})
    db.add(s)
    db.flush()
    notify(db, company_id=a.company_id, kind="suggestion", title=title, body=reason,
           link="/dashboard/ai-inbox", user_ids=recruiter_ids(db, a.company_id))
    return s


def screen(db: Session, a: Application) -> AISuggestion | None:
    """Resume screening on the first stage: suggests advance / review / reject (never acts)."""
    job = db.query(Job).filter(Job.id == a.job_id).first()
    stages = stages_for_app(db, a, job)
    first = first_stage(stages)
    if a.current_stage != first.key or a.match_score is None or a.status != "active":
        return None
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    auto = first.automation or {}
    hi, lo = int(auto.get("auto_advance_score", 70)), int(auto.get("reject_below", 30))
    d = a.match_details or {}
    found, missing = ", ".join(d.get("matched") or []) or "none", ", ".join(d.get("missing") or []) or "none"
    why = f"Resume match {a.match_score}% for {job.title}. Skills found: {found}. Missing: {missing}. Experience: {d.get('experience') or 'unknown'}."
    nxt = next_stage(stages, first.key)
    if a.match_score >= hi and nxt:
        if autopilot_advance(db, a, nxt, f"AI Autopilot: resume match {a.match_score}% (shortlist mark {hi}%)"):
            return None
        return suggest(db, a, "advance", title=f"Shortlist {cand.name} → {nxt.name}", reason=why,
                       payload={"to_stage": nxt.key}, stage=first.key)
    if a.match_score < lo:
        return suggest(db, a, "reject", title=f"{cand.name} looks like a weak match", stage=first.key,
                       reason=why + " A recruiter must confirm before anyone is rejected.")
    return suggest(db, a, "review", title=f"Review {cand.name}'s resume", reason=why, stage=first.key)


# ---------------------------------------------------------------- AI interview (existing engine)

def give_resume(cfg, cand: Candidate) -> str:
    """Put the pipeline resume into the interview's invitation, where the engine looks for it
    (same place as the upload in Interview Controls). Returns what the hiring team should know."""
    email = (cand.email or "").strip().lower()
    extra = dict((cfg.extra_config or {}) if cfg else {})
    records = dict(extra.get("invitations") or {})
    if email not in records:
        return "no resume questions"
    record = dict(records[email] or {})
    if (cand.resume_text or "").strip():
        record["resume"] = {"filename": cand.resume_filename or "resume", "text": cand.resume_text, "chars": len(cand.resume_text),
                            "uploaded_at": aware(cand.resume_uploaded_at or now()).isoformat()}
        records[email] = record
        extra["invitations"] = records
        cfg.extra_config = extra
    if not (record.get("resume") or {}).get("text"):
        return "no resume, so no resume questions"
    if extra.get("resume_questions_enabled") is False:
        return "resume questions are switched off in this interview"
    return "with questions from the resume"


def refresh_resume(db: Session, cand: Candidate) -> None:
    """A newer resume was uploaded: interviews that were sent but not started use it too."""
    from app.models.interview_configuration import InterviewConfiguration

    for (iv,) in (db.query(InterviewSchedule.interview_id).join(Application, Application.id == InterviewSchedule.application_id)
                  .filter(Application.candidate_id == cand.id, InterviewSchedule.kind == "ai_interview",
                          InterviewSchedule.status == "invited", InterviewSchedule.interview_id.isnot(None)).distinct().all()):
        cfg = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == iv).with_for_update().first()
        if cfg:
            give_resume(cfg, cand)


def send_ai_interview(db: Session, user: User, a: Application, interview_id, stage_key: str | None,
                      background_tasks: BackgroundTasks) -> InterviewSchedule:
    from uuid import UUID

    from app.api.hiring import CandidateIn, InviteRequest, _configured_frontend_base_url, invite_candidates
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration
    from app.services.url_config import build_invite_url

    if user is None:
        raise HTTPException(400, "A recruiter must send the AI interview.")
    iv = db.query(Interview).filter(Interview.id == UUID(str(interview_id))).first()
    if iv is None or ((user.role or "") != "admin" and iv.created_by != user.id):
        raise HTTPException(404, "AI interview not found (only its owner can send it).")
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    job = db.query(Job).filter(Job.id == a.job_id).first()
    email = (cand.email or "").strip().lower()
    if not EMAIL_RE.match(email):
        raise HTTPException(400, "The candidate needs a valid e-mail address.")
    result = invite_candidates(
        iv.id,
        InviteRequest(candidates=[CandidateIn(name=cand.name, email=email, phone=cand.phone or None)],
                      send_email=True, role=job.title),
        background_tasks, db, user,
    )
    cfg = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == iv.id).first()
    record = ((((cfg.extra_config or {}) if cfg else {}).get("invitations") or {}).get(email)) or {}
    link = build_invite_url(_configured_frontend_base_url(), record["code"]) if record.get("code") else (result or {}).get("link")
    # a new link replaces the old one, so an unused earlier invitation must not wait for a result
    for old in db.query(InterviewSchedule).filter(InterviewSchedule.application_id == a.id, InterviewSchedule.interview_id == iv.id,
                                                  InterviewSchedule.kind == "ai_interview", InterviewSchedule.status == "invited").all():
        old.status = "cancelled"
    resume = give_resume(cfg, cand)
    row = InterviewSchedule(company_id=a.company_id, application_id=a.id, stage_key=stage_key, kind="ai_interview",
                            mode="ai", title=f"AI interview: {iv.title}", meeting_link=link, status="invited",
                            interview_id=iv.id, invite_code=record.get("code"), created_by=user.id, duration_min=30)
    db.add(row)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="ai_interview_sent", message=f"AI interview \"{iv.title}\" sent to {email} · {resume}")
    db.add(RecruitNotification(company_id=a.company_id, candidate_id=cand.id, kind="interview",
                               title=f"AI interview for {job.title}",
                               body="Your AI interview link was e-mailed to you. Open it from the e-mail or here.",
                               link=link, email_status="sent with the interview invitation"))
    db.flush()
    return row


def sync_ai(db: Session, company_ids) -> int:
    """Pull AI interview status / score from the existing interview engine into the pipeline,
    and close aptitude tests whose time is over."""
    from app.services import aptitude
    from app.models.report import Report
    from app.models.session import InterviewSession

    ids = list(company_ids) or [None]
    changed = aptitude.sync(db, company_ids)
    # locked: the report job and an open board may sync the same interview at the same moment
    rows = (db.query(InterviewSchedule).filter(InterviewSchedule.company_id.in_(ids), InterviewSchedule.kind == "ai_interview",
                                               InterviewSchedule.status.in_(("invited", "in_progress")))
            .with_for_update(skip_locked=True).all())
    for r in rows:
        a = db.query(Application).filter(Application.id == r.application_id).first()
        cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first() if a else None
        if cand is None or r.interview_id is None:
            continue
        person = db.query(User).filter(func.lower(User.email) == (cand.email or "").lower()).first()
        if person is None:
            continue
        # only a session started after this invitation: an older attempt is not this round's result
        sess = next((x for x in db.query(InterviewSession).filter(InterviewSession.interview_id == r.interview_id,
                                                                  InterviewSession.candidate_id == person.id)
                     .order_by(InterviewSession.started_at.desc().nullslast()).all()
                     if x.started_at and aware(x.started_at) >= aware(r.created_at)), None)
        if sess is None:
            continue
        r.session_id = sess.id
        if sess.status not in ("completed", "terminated"):
            if r.status != "in_progress":
                r.status, changed = "in_progress", changed + 1
            continue
        report = db.query(Report).filter(Report.session_id == sess.id).first()
        if report is None or report.overall_score is None:
            _finish_report(sess)  # still being marked, or the server restarted in between
            continue
        r.status = "completed"
        changed += 1
        _ai_result(db, r, a, cand, round(float(report.overall_score)))
    # the engine marks answers again when AI was unavailable the first time: keep the pipeline's score the same
    for r, a, score in (db.query(InterviewSchedule, Application, Report.overall_score)
                        .join(Application, Application.id == InterviewSchedule.application_id)
                        .join(Report, Report.session_id == InterviewSchedule.session_id)
                        .filter(InterviewSchedule.company_id.in_(ids), InterviewSchedule.kind == "ai_interview",
                                InterviewSchedule.status == "completed", Report.overall_score.isnot(None)).all()):
        if r.ai_score != round(float(score)):
            changed += 1
            _ai_result(db, r, a, db.query(Candidate).filter(Candidate.id == a.candidate_id).first(), round(float(score)))
    return changed


def _ai_result(db: Session, r: InterviewSchedule, a: Application, cand: Candidate, score: int) -> None:
    """Save the AI interview score and suggest the next step. Never rejects anyone."""
    again, r.ai_score = r.ai_score is not None, score
    job = db.query(Job).filter(Job.id == a.job_id).first()
    stages = stages_for_app(db, a, job)
    st = stage_of(stages, r.stage_key or a.current_stage)
    pass_score = int(((st.automation or {}).get("pass_score") if st else None) or 60)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=None, actor_kind="ai",
               action="ai_interview_done", message=f"AI interview {'marked again' if again else 'finished'} · score {score}%")
    notify(db, company_id=a.company_id, kind="interview",
           title=f"{cand.name}'s AI interview score changed to {score}%" if again else f"{cand.name} finished the AI interview ({score}%)",
           body=job.title, link=f"/dashboard/candidates/{r.session_id}", user_ids=recruiter_ids(db, a.company_id))
    if a.current_stage != (r.stage_key or a.current_stage) or a.status != "active":
        return
    if again:  # the old suggestion was based on the old score
        for s in db.query(AISuggestion).filter(AISuggestion.application_id == a.id, AISuggestion.source == "ai_interview",
                                               AISuggestion.status == "pending").all():
            s.status, s.decided_at = "dismissed", now()
    nxt = next_stage(stages, a.current_stage)
    why = f"AI interview score {score}% (pass mark {pass_score}%). Open the AI report for the full details."
    if score < pass_score or nxt is None:
        suggest(db, a, "review", source="ai_interview", title=f"{cand.name} scored below the pass mark",
                reason=why + " Please review the report before deciding.", payload={"session_id": str(r.session_id)})
    elif not autopilot_advance(db, a, nxt, f"AI Autopilot: AI interview {score}% (pass mark {pass_score}%)"):
        suggest(db, a, "advance", source="ai_interview", title=f"Move {cand.name} → {nxt.name}", reason=why,
                payload={"to_stage": nxt.key, "session_id": str(r.session_id)})


_report_asked: dict = {}


def _finish_report(sess) -> None:
    """An ended interview without a report: ask the engine to build it, at most every 15 minutes."""
    ended = aware(sess.ended_at)
    if ended is None or now() - ended < timedelta(minutes=5):
        return
    last = _report_asked.get(sess.id)
    if last and now() - last < timedelta(minutes=15):
        return
    _report_asked[sess.id] = now()
    from app.services.background_evaluation import schedule_report_generation

    schedule_report_generation(sess.id)


def sync_session(session_id) -> None:
    """Called when the interview engine has saved a report: the score reaches the pipeline by itself."""
    from app.database import SessionLocal
    from app.models.session import InterviewSession

    db = SessionLocal()
    try:
        iv = db.query(InterviewSession.interview_id).filter(InterviewSession.id == session_id).scalar()
        ids = [c for (c,) in db.query(InterviewSchedule.company_id).filter(InterviewSchedule.interview_id == iv).distinct()] if iv else []
        if ids and sync_ai(db, ids):
            db.commit()
    finally:
        db.close()


def _calendar_token(db: Session, user_id) -> str | None:
    from app.live_guard.models import LiveGuardGoogleAccount
    from app.services import mailbox as mailbox_service

    acc = db.query(LiveGuardGoogleAccount).filter(LiveGuardGoogleAccount.user_id == user_id).first()
    return mailbox_service.decrypt(acc.refresh_token_enc) if acc else None


def create_meet(db: Session, user: User, *, title: str, description: str, start: datetime, minutes: int,
                attendees: list[str]) -> tuple[str, str]:
    from app.live_guard import google_calendar
    from app.live_guard.google_calendar import CalendarError

    refresh = _calendar_token(db, user.id)
    if not refresh:
        raise HTTPException(400, "Connect Google (Live Interview Guard → Connect Google) to create Meet links automatically, or paste a meeting link.")
    try:
        event = google_calendar.create_meet_event(refresh, summary=title, description=description, start=start,
                                                  end=start + timedelta(minutes=minutes), attendee_email=attendees[0],
                                                  extra_attendees=attendees[1:])
    except CalendarError as exc:
        raise HTTPException(502, str(exc)) from None
    return event["meet_url"], event["event_id"]


def move_meet(db: Session, row: InterviewSchedule, attendees: list[str]) -> None:
    """Keep the Google Calendar event in step. It lives in the calendar of whoever scheduled it."""
    from app.live_guard import google_calendar
    from app.live_guard.google_calendar import CalendarError

    if not row.calendar_event_id:
        return
    refresh = _calendar_token(db, row.created_by)
    if not refresh:
        raise HTTPException(400, "The Google Calendar that holds this meeting is no longer connected. Cancel it and schedule a new one.")
    start = aware(row.start_at)
    try:
        google_calendar.update_event(refresh, row.calendar_event_id, start=start,
                                     end=start + timedelta(minutes=row.duration_min), attendees=attendees)
    except CalendarError as exc:
        raise HTTPException(502, f"Google Calendar wasn't updated, so nothing was changed: {exc}") from None


def cancel_meet(db: Session, row: InterviewSchedule) -> None:
    from app.live_guard import google_calendar

    refresh = _calendar_token(db, row.created_by) if row.calendar_event_id else None
    if refresh:
        google_calendar.delete_event(refresh, row.calendar_event_id)


def reminders(db: Session, company_ids, sender: User | None = None) -> int:
    """v127: TalentFlow reminder engine (9 types, repeat + max) - sends what is due now."""
    from app.services import reminders_engine

    return reminders_engine.send_due(db, company_ids, sender)


def autopilot_advance(db: Session, a: Application, nxt, note: str) -> bool:
    """AI Autopilot (company setting): move a passing candidate on by itself.
    Never into Rejected / Hired, and never sends an offer (the Offer stage only asks a person)."""
    from app.services.recruit_extra import settings_for

    if nxt is None or nxt.kind in ("rejected", "onboarding", "hired") or a.status != "active":
        return False
    if not settings_for(db, a.company_id).get("autopilot", False):
        return False
    move(db, None, a, nxt.key, note=note, actor_kind="ai")
    return True


def send_assignment(db: Session, user: User | None, a: Application, stage, cand: Candidate, job: Job,
                    title: str | None = None, brief: str | None = None, due_at: datetime | None = None):
    """Take-home assignment: brief + deadline by e-mail. The candidate answers by replying."""
    from app.models.recruit_extra import AssignmentTask

    auto = (stage.automation or {}) if stage is not None else {}
    base = stage.name if stage is not None and stage.kind == "assignment" else "Take-home assignment"
    title = (title or auto.get("assignment_title") or f"{base} - {job.title}")[:200]
    brief = (brief or auto.get("brief") or "").strip() or (
        f"Please complete a short take-home task for the {job.title} role. Share your work as a file or a link, "
        "with a short note explaining your approach and any trade-offs.")
    due = aware(due_at) or (now() + timedelta(days=int(auto.get("due_days") or 3))).replace(hour=18, minute=29, second=0, microsecond=0)
    t = AssignmentTask(company_id=a.company_id, application_id=a.id, stage_key=stage.key if stage else a.current_stage,
                       title=title, brief=brief, due_at=due, status="sent", created_by=getattr(user, "id", None))
    db.add(t)
    db.flush()
    when = due.astimezone(timezone(timedelta(hours=5, minutes=30))).strftime("%d %b %Y, %I:%M %p IST")
    body = f"Hi {cand.name},\n\nYour next step for {job.title} is a take-home assignment: {title}.\n\n{brief}\n\nPlease send your work as a reply to this e-mail (a file or a link) by {when}."
    status = notify(db, company_id=a.company_id, kind="assignment", title=f"Assignment: {title} (due {when})", body=body,
           candidate=cand, email=True, sender=user, email_subject=f"Your assignment for {job.title} - due {when}", email_body=body)
    if status != "sent":
        notify(db, company_id=a.company_id, kind="assignment", title=f"{cand.name} did not get the assignment e-mail",
               body=status or "", link=f"/dashboard/ats/candidates/{cand.id}", user_ids=recruiter_ids(db, a.company_id))
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               actor_kind="recruiter" if user else "ai", action="assignment_sent", message=f"Assignment \"{title}\" sent · due {when}")
    return t


# ---------------------------------------------------------------- onboarding

def ensure_onboarding(db: Session, a: Application, cand: Candidate) -> int:
    if db.query(OnboardingTask.id).filter(OnboardingTask.application_id == a.id).first():
        return 0
    for i, (title, kind, desc) in enumerate(DEFAULT_ONBOARDING):
        db.add(OnboardingTask(company_id=a.company_id, application_id=a.id, candidate_id=cand.id, title=title,
                              kind=kind, description=desc, position=i, due_date=now() + timedelta(days=7)))
    db.flush()
    return len(DEFAULT_ONBOARDING)


def after_offer_stage(stages) -> PipelineStage | None:
    """Where an accepted offer goes: Onboarding, or straight to Hired when the company has no such stage."""
    return next((s for s in stages if s.kind == "onboarding"), None) or next((s for s in stages if s.kind == "hired"), None)


def finish_onboarding(db: Session, user: User, a: Application, background_tasks: BackgroundTasks | None = None) -> bool:
    """Every required document approved -> Hired."""
    stages = stages_for_app(db, a)
    cur, hired = stage_of(stages, a.current_stage), next((s for s in stages if s.kind == "hired"), None)
    if cur is None or cur.kind != "onboarding" or hired is None:
        return False
    db.flush()
    tasks = db.query(OnboardingTask).filter(OnboardingTask.application_id == a.id, OnboardingTask.required.is_(True)).all()
    if not tasks or any(t.status != "approved" for t in tasks):
        return False
    move(db, user, a, hired.key, note="All onboarding documents approved", background_tasks=background_tasks)
    return True


def welcome_mail(db: Session, user: User | None, a: Application, cand: Candidate) -> str | None:
    """After an accepted offer: welcome, first-day plan and the documents to send back."""
    from app.services.recruit_extra import settings_for

    cfg = settings_for(db, a.company_id)
    docs = [t.title for t in db.query(OnboardingTask).filter(OnboardingTask.application_id == a.id, OnboardingTask.kind == "upload",
                                                             OnboardingTask.status != "approved").order_by(OnboardingTask.position)]
    plan = [x.strip() for x in str(cfg.get("day1_plan") or "").splitlines() if x.strip()]
    body = f"Hi {cand.name},\n\nWelcome to {company_name(db, a.company_id)}!"
    if cfg.get("welcome_kit"):
        body += f"\n\n{cfg['welcome_kit']}"
    if docs:
        body += "\n\nPlease send these documents as a reply to this e-mail:\n" + "\n".join(f"- {d}" for d in docs)
    if plan:
        body += "\n\nYour first day:\n" + "\n".join(f"- {x}" for x in plan)
    return notify(db, company_id=a.company_id, kind="onboarding", title="Welcome aboard! Your next steps", body=body,
                  candidate=cand, email=True, sender=user)
