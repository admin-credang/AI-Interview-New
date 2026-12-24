"""v127: TalentFlow walkthrough features that the pipeline didn't have yet.

  GET/PUT /api/recruit-settings/{company_id}          AI Autopilot, e-mail on/off, careers page,
                                                       reminders, preparation kit, welcome kit / Day-1 plan
  POST    /api/recruit-settings/run-cycle             "Run AI cycle": sync AI results, autopilot, reminders
  GET     /api/reminders                              every pending action + when the next reminder goes
  POST    /api/reminders/send                         send one now
  GET     /api/pipeline/applications/{id}/stages      this candidate's journey (job stages + own rounds)
  POST    /api/pipeline/applications/{id}/rounds      add a round just for this candidate
  DELETE  /api/pipeline/applications/{id}/rounds/{k}
  GET/POST /api/assignments, POST /api/assignments/{id}/review | /cancel, GET /api/assignments/{id}/file
  GET/POST /api/round-feedback, POST /api/round-feedback/{id}/share   structured feedback from hints
  POST    /api/candidates/{id}/message                e-mail to a candidate
"""

from __future__ import annotations

import hmac
import os
import re
from datetime import datetime
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Response
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.applications import application_for
from app.api.auth.auth import get_current_user
from app.api.candidates import candidate_for
from app.database import get_db
from app.models.application import Application
from app.models.candidate import Candidate
from app.models.job import Job
from app.models.recruit_extra import ApplicationRound, AssignmentTask, RoundFeedback
from app.models.recruit_flow import STAGE_KINDS, AISuggestion, InterviewSchedule
from app.models.user import User
from app.services import company_access as access
from app.services import recruit_extra as extra
from app.services import recruit_flow as flow
from app.services import reminder_runner, reminders_engine
from app.services.uploads import WORK_TYPES, store_file

router = APIRouter(tags=["Recruitment (TalentFlow extras)"])


def _iso(dt):
    dt = flow.aware(dt)
    return dt.isoformat() if dt else None


# ================================================================ settings

@router.get("/api/recruit-settings/{company_id}")
def get_settings(company_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    co = access.company_for(db, user, company_id)
    return {"company_id": str(co.id), "my_role": access.role_in(db, user, co), **extra.settings_for(db, co.id)}


@router.put("/api/recruit-settings/{company_id}")
def put_settings(company_id: UUID, body: dict, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    co = access.company_for(db, user, company_id, "owner")
    allowed = {"autopilot", "notify_email", "careers_page", "reminders", "prep", "welcome_kit", "day1_plan"}
    data = {k: v for k, v in (body or {}).items() if k in allowed}
    err = extra.validate_settings(data)
    if err:
        raise HTTPException(400, err)
    if "prep" in data:
        data["prep"]["interviewers"] = [{k: (iv.get(k) or "").strip() for k in ("name", "email", "designation", "profile")}
                                        for iv in data["prep"].get("interviewers") or []]
    out = extra.save_settings(db, co.id, data)
    db.commit()
    return {"company_id": str(co.id), "my_role": "owner", **out}


@router.post("/api/recruit-settings/run-cycle")
def run_cycle(company_id: UUID | None = None, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ids = [access.company_for(db, user, company_id, "recruiter").id] if company_id else access.my_company_ids(db, user)
    synced = flow.sync_ai(db, ids)
    advanced = 0
    for cid in ids:
        if not extra.settings_for(db, cid).get("autopilot"):
            continue
        for s in db.query(AISuggestion).filter(AISuggestion.company_id == cid, AISuggestion.status == "pending",
                                               AISuggestion.kind == "advance",
                                               AISuggestion.source.in_(("screening", "aptitude", "ai_interview", "assignment"))).all():
            a = db.query(Application).filter(Application.id == s.application_id).first()
            nxt = flow.stage_of(flow.stages_for_app(db, a), (s.payload or {}).get("to_stage"))
            if a and flow.autopilot_advance(db, a, nxt, f"AI Autopilot: {s.reason[:300]}"):
                s.status, s.decided_at = "approved", flow.now()
                advanced += 1
    db.commit()  # sending works in its own steps
    sent = reminders_engine.send_due(db, ids, user, any_time=True)  # somebody pressed the button
    db.commit()
    return {"ok": True, "ai_results": synced, "autopilot_moves": advanced, "reminders_sent": sent}


# ================================================================ reminders

def _rem_out(it):
    return {k: (_iso(v) if isinstance(v, datetime) else v) for k, v in it.items() if k != "first_at"}


@router.get("/api/reminders")
def list_reminders(company_id: UUID | None = None, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
    return [_rem_out(x) for x in reminders_engine.compute(db, ids)]


class SendIn(BaseModel):
    key: str = Field(..., max_length=300)


@router.get("/api/reminders/status")
def reminder_status(user: User = Depends(get_current_user)):
    access.require_recruiter(user)
    at = reminder_runner.last["at"]
    return {"automatic": reminder_runner.running() or bool(os.getenv("CRON_SECRET")), "last_check": at.isoformat() if at else None}


@router.get("/api/cron/hiring")
def cron(authorization: str = Header("")):
    """For servers that cannot keep a thread (Vercel): a scheduler calls this every 10 minutes."""
    secret = (os.getenv("CRON_SECRET") or "").strip()
    if not secret:
        raise HTTPException(404, "Not found.")
    if not hmac.compare_digest(authorization.encode(), f"Bearer {secret}".encode()):
        raise HTTPException(401, "Wrong secret.")
    r = reminder_runner.run_once()
    return {"ok": r["ok"], "reminders_sent": r["sent"]}


@router.post("/api/reminders/send")
def send_reminder(body: SendIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    ids = access.my_company_ids(db, user)
    it = next((x for x in reminders_engine.compute(db, ids) if x["key"] == body.key), None)
    if it is None:
        raise HTTPException(404, "That reminder is no longer pending.")
    access.company_for(db, user, UUID(it["company_id"]), "recruiter")
    if it["count"] >= it["max"]:
        raise HTTPException(400, "The maximum number of reminders was already sent.")
    if not reminders_engine.send(db, it, user):
        raise HTTPException(409, "This reminder was sent a moment ago.")
    db.commit()
    return {"ok": True}


# ================================================================ per-candidate rounds

@router.get("/api/pipeline/applications/{app_id}/stages")
def app_stages(app_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id)
    return {"current": a.current_stage, "stages": [{**flow.stage_dict(s), "extra": bool(getattr(s, "extra", False))}
                                                   for s in flow.stages_for_app(db, a)]}


class RoundIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=60)
    kind: str = "interview"
    automation: dict = Field(default_factory=dict)


@router.post("/api/pipeline/applications/{app_id}/rounds", status_code=201)
def add_round(app_id: UUID, body: RoundIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    if body.kind not in STAGE_KINDS or body.kind in ("applied", "offer", "onboarding", "hired", "rejected"):
        raise HTTPException(400, "Choose how this round is run.")
    stages = flow.stages_for_app(db, a)
    cur = flow.stage_of(stages, a.current_stage)
    if cur is None or cur.kind in ("offer", "onboarding", "hired", "rejected") or a.status in ("rejected", "hired", "withdrawn"):
        raise HTTPException(400, "Can't add rounds after the offer stage.")
    name = body.name.strip()
    if any(s.name.strip().lower() == name.lower() for s in stages):
        raise HTTPException(409, f'"{name}" is already in this candidate\'s process.')
    from app.api.pipeline import _clean_automation

    key, i = "x_" + flow.slug(name)[:40], 2
    while flow.stage_of(stages, key):
        key, i = f"x_{flow.slug(name)[:36]}_{i}", i + 1
    db.add(ApplicationRound(application_id=a.id, company_id=a.company_id, key=key, name=name, kind=body.kind,
                            after_key=a.current_stage, automation=_clean_automation(body.kind, body.automation or {}),
                            created_by=user.id))
    # a pending "move forward" now points at the new round (it comes right after the current stage)
    for sg in db.query(AISuggestion).filter(AISuggestion.application_id == a.id, AISuggestion.kind == "advance",
                                            AISuggestion.status == "pending").all():
        sg.payload = {**(sg.payload or {}), "to_stage": key}
        sg.title = re.sub(r"→ .*$", f"→ {name}", sg.title)
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="round_added", message=f'"{name}" added to this candidate\'s process (after {cur.name})')
    db.commit()
    return app_stages(app_id, db, user)


@router.delete("/api/pipeline/applications/{app_id}/rounds/{key}")
def remove_round(app_id: UUID, key: str, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, app_id, "recruiter")
    r = db.query(ApplicationRound).filter(ApplicationRound.application_id == a.id, ApplicationRound.key == key).first()
    if r is None:
        raise HTTPException(404, "Round not found.")
    if a.current_stage == key:
        raise HTTPException(400, "Move the candidate out of this round first.")
    db.delete(r)
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="round_removed", message=f'"{r.name}" removed from this candidate\'s process')
    db.commit()
    return app_stages(app_id, db, user)


# ================================================================ assignments

def assignment_out(db, t: AssignmentTask, recruiter=True) -> dict:
    a = db.query(Application).filter(Application.id == t.application_id).first()
    cand = db.query(Candidate.name, Candidate.email, Candidate.id).filter(Candidate.id == a.candidate_id).first()
    out = {"id": str(t.id), "application_id": str(a.id), "candidate_id": str(cand.id), "candidate_name": cand.name,
           "job_title": db.query(Job.title).filter(Job.id == a.job_id).scalar(), "title": t.title, "brief": t.brief,
           "due_at": _iso(t.due_at), "status": t.status, "submission_text": t.submission_text,
           "submission_link": t.submission_link, "file_name": t.file_name, "sent_at": _iso(t.sent_at),
           "submitted_at": _iso(t.submitted_at), "stage_key": t.stage_key}
    if recruiter:
        out.update(score=t.score, review_note=t.review_note, reviewed_at=_iso(t.reviewed_at), candidate_email=cand.email)
    return out


@router.get("/api/assignments")
def list_assignments(application_id: UUID | None = None, company_id: UUID | None = None,
                     db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    if application_id:
        q = db.query(AssignmentTask).filter(AssignmentTask.application_id == application_for(db, user, application_id).id)
    else:
        ids = [access.company_for(db, user, company_id).id] if company_id else access.my_company_ids(db, user)
        q = db.query(AssignmentTask).filter(AssignmentTask.company_id.in_(ids or [None]))
    return [assignment_out(db, t) for t in q.order_by(AssignmentTask.sent_at.desc()).limit(500).all()]


class AssignmentIn(BaseModel):
    application_id: UUID
    title: str | None = Field(None, max_length=200)
    brief: str | None = Field(None, max_length=10000)
    due_at: datetime | None = None
    suggestion_id: UUID | None = None


@router.post("/api/assignments", status_code=201)
def create_assignment(body: AssignmentIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, body.application_id, "recruiter")
    if a.status in ("rejected", "withdrawn", "hired"):
        raise HTTPException(400, f"This application is {a.status}.")
    if body.due_at and flow.aware(body.due_at) < flow.now():
        raise HTTPException(400, "The due date must be in the future.")
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    job = db.query(Job).filter(Job.id == a.job_id).first()
    stage = flow.stage_of(flow.stages_for_app(db, a, job), a.current_stage)
    t = flow.send_assignment(db, user, a, stage, cand, job, title=body.title, brief=body.brief, due_at=body.due_at)
    if body.suggestion_id:
        s = db.query(AISuggestion).filter(AISuggestion.id == body.suggestion_id, AISuggestion.application_id == a.id,
                                          AISuggestion.status == "pending").first()
        if s:
            s.status, s.decided_by, s.decided_at = "approved", user.id, flow.now()
    db.commit()
    return assignment_out(db, t)


class ReviewIn(BaseModel):
    score: int = Field(..., ge=0, le=100)
    note: str = Field("", max_length=5000)
    hints: list[str] = Field(default_factory=list, max_length=8)


def _assignment_for(db, user, tid, need="recruiter") -> tuple[AssignmentTask, Application]:
    t = db.query(AssignmentTask).filter(AssignmentTask.id == tid).first()
    if t is None:
        raise HTTPException(404, "Assignment not found.")
    return t, application_for(db, user, t.application_id, need)


@router.post("/api/assignments/{tid}/review")
def review_assignment(tid: UUID, body: ReviewIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t, a = _assignment_for(db, user, tid)
    if t.status not in ("submitted", "reviewed"):
        raise HTTPException(400, "Add the candidate's work first.")
    t.score, t.review_note, t.status, t.reviewed_by, t.reviewed_at = body.score, body.note.strip() or None, "reviewed", user.id, flow.now()
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    job = db.query(Job).filter(Job.id == a.job_id).first()
    stages = flow.stages_for_app(db, a, job)
    st = flow.stage_of(stages, t.stage_key or a.current_stage)
    pass_mark = int(((st.automation or {}).get("pass_score") if st else None) or 60)
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="assignment_reviewed", message=f'Assignment "{t.title}" reviewed · {body.score}/100 (pass mark {pass_mark})')
    hints = [h.strip() for h in body.hints if h.strip()]
    if hints:
        err = extra.validate_hints(hints)
        if err:
            raise HTTPException(400, err)
        db.add(RoundFeedback(company_id=a.company_id, application_id=a.id, assignment_id=t.id, round_name=t.title,
                             hints=hints, feedback=extra.feedback_from_hints(hints, t.title, body.score), created_by=user.id))
    if a.status == "active" and a.current_stage == t.stage_key:
        nxt = flow.next_stage(stages, a.current_stage)
        why = f"Assignment score {body.score}/100 (pass mark {pass_mark})."
        if body.score >= pass_mark and nxt and flow.autopilot_advance(db, a, nxt, f"AI Autopilot: {why}"):
            pass
        elif body.score >= pass_mark and nxt:
            flow.suggest(db, a, "advance", source="assignment", title=f"Move {cand.name} → {nxt.name}", reason=why,
                         payload={"to_stage": nxt.key})
        else:
            flow.suggest(db, a, "review", source="assignment", title=f"{cand.name}'s assignment is below the pass mark",
                         reason=why + " A recruiter decides the next step.")
    db.commit()
    return assignment_out(db, t)


class SubmissionIn(BaseModel):
    text: str | None = Field(None, max_length=10000)
    link: str | None = Field(None, max_length=500)
    filename: str | None = Field(None, max_length=255)
    content_base64: str | None = None


@router.post("/api/assignments/{tid}/submission")
def add_submission(tid: UUID, body: SubmissionIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    """The hiring team adds the work the candidate e-mailed."""
    t, a = _assignment_for(db, user, tid)
    if t.status not in ("sent", "submitted"):
        raise HTTPException(400, f"This assignment is {t.status}.")
    link, text = (body.link or "").strip() or None, (body.text or "").strip() or None
    if link and not link.startswith("https://"):
        raise HTTPException(400, "The link must start with https://")
    if body.content_base64:
        store_file(t, body.filename, body.content_base64, WORK_TYPES, 10, "PDF, Word, ZIP, image, text or code")
    if not (link or text or t.file_name):
        raise HTTPException(400, "Add a file, a link or a short note.")
    t.submission_text, t.submission_link, t.status, t.submitted_at = text, link, "submitted", flow.now()
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="assignment_submitted", message=f'Work received for "{t.title}"')
    db.commit()
    return assignment_out(db, t)


@router.post("/api/assignments/{tid}/cancel")
def cancel_assignment(tid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t, a = _assignment_for(db, user, tid)
    if t.status == "reviewed":
        raise HTTPException(400, "A reviewed assignment can't be cancelled.")
    t.status = "cancelled"
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="assignment_cancelled", message=f'Assignment "{t.title}" cancelled')
    db.commit()
    return assignment_out(db, t)


@router.get("/api/assignments/{tid}/file")
def assignment_file(tid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    t, _ = _assignment_for(db, user, tid, "viewer")
    data = db.query(AssignmentTask.file_data).filter(AssignmentTask.id == t.id).scalar()
    if not data:
        raise HTTPException(404, "No file uploaded.")
    safe = re.sub(r"[^\w.\- ]", "_", t.file_name or "submission")
    return Response(data, media_type=t.file_type or "application/octet-stream",
                    headers={"Content-Disposition": f'attachment; filename="{safe}"'})


# ================================================================ structured feedback

def feedback_out(f: RoundFeedback) -> dict:
    return {"id": str(f.id), "application_id": str(f.application_id), "schedule_id": str(f.schedule_id) if f.schedule_id else None,
            "assignment_id": str(f.assignment_id) if f.assignment_id else None, "round_name": f.round_name, "hints": f.hints,
            "feedback": f.feedback, "shared_at": _iso(f.shared_at), "created_at": _iso(f.created_at)}


@router.get("/api/round-feedback")
def list_feedback(application_id: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, application_id)
    return [feedback_out(f) for f in db.query(RoundFeedback).filter(RoundFeedback.application_id == a.id)
            .order_by(RoundFeedback.created_at.desc()).all()]


class HintsIn(BaseModel):
    application_id: UUID
    hints: list[str] = Field(..., max_length=8)
    schedule_id: UUID | None = None
    round_name: str | None = Field(None, max_length=200)


@router.post("/api/round-feedback", status_code=201)
def create_feedback(body: HintsIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    a = application_for(db, user, body.application_id, "recruiter")
    hints = [h.strip() for h in body.hints]
    err = extra.validate_hints(hints)
    if err:
        raise HTTPException(400, err)
    name, score = (body.round_name or "").strip(), None
    if body.schedule_id:
        r = db.query(InterviewSchedule).filter(InterviewSchedule.id == body.schedule_id, InterviewSchedule.application_id == a.id).first()
        if r is None:
            raise HTTPException(404, "Interview not found.")
        name, score = name or r.title, (r.rating * 20 if r.rating else None)
    if not name:
        st = flow.stage_of(flow.stages_for_app(db, a), a.current_stage)
        name = st.name if st else "Interview"
    f = RoundFeedback(company_id=a.company_id, application_id=a.id, schedule_id=body.schedule_id, round_name=name[:200],
                      hints=hints, feedback=extra.feedback_from_hints(hints, name, score), created_by=user.id)
    db.add(f)
    access.log(db, company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor=user,
               action="feedback_generated", message=f"Structured feedback generated for {name} from {len(hints)} hint(s)")
    db.commit()
    return feedback_out(f)


@router.post("/api/round-feedback/{fid}/share")
def share_feedback(fid: UUID, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    f = db.query(RoundFeedback).filter(RoundFeedback.id == fid).first()
    if f is None:
        raise HTTPException(404, "Feedback not found.")
    a = application_for(db, user, f.application_id, "recruiter")
    cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
    text = extra.feedback_text(f.feedback)
    body = f"Hi {cand.name},\n\nHere is your feedback from the {f.round_name}.\n\n{text}\n\nAll the best for your next steps."
    flow.notify(db, company_id=a.company_id, kind="feedback", title=f"Your feedback: {f.round_name}", body=body,
                candidate=cand, email=True, sender=user, email_subject=f"Your feedback from the {f.round_name}", email_body=body)
    f.shared_at = flow.now()
    access.log(db, company_id=a.company_id, candidate_id=cand.id, application_id=a.id, actor=user,
               action="feedback_shared", message=f"Feedback for {f.round_name} shared with the candidate")
    db.commit()
    return feedback_out(f)


# ================================================================ message a candidate

class MessageIn(BaseModel):
    subject: str = Field(..., min_length=1, max_length=200)
    body: str = Field(..., min_length=1, max_length=10000)
    email: bool = True


@router.post("/api/candidates/{candidate_id}/message")
def message_candidate(candidate_id: UUID, body: MessageIn, db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    c = candidate_for(db, user, candidate_id, "recruiter")
    status = flow.notify(db, company_id=c.company_id, kind="message", title=body.subject.strip(), body=body.body.strip(),
                candidate=c, email=body.email, sender=user, email_subject=body.subject.strip(), email_body=body.body.strip())
    access.log(db, company_id=c.company_id, candidate_id=c.id, actor=user, action="message_sent",
               message=f'Message "{body.subject.strip()}" · e-mail {status or "not requested"}',
               details={"body": body.body.strip()[:2000]})
    db.commit()
    return {"ok": True, "email_status": status}


_ = BackgroundTasks
