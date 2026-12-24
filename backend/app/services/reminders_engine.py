"""v127: reminders for every pending action (ported from TalentFlow computeReminders / reminderState).

Candidate:  assessment (AI interview not taken), assignment deadline, upcoming interview,
            onboarding documents, offer awaiting response
Recruiter:  application review, interview not scheduled, interviewer feedback, update status

Each type has: on/off, due time (hours after the stage starts; fixed for interviews and
assignments), first reminder lead time, repeat interval and a maximum count. Interviews never
get a reminder after they start, and always keep a last reminder about 1 hour before.
"""

from __future__ import annotations

from datetime import timedelta, timezone

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.application import Application
from app.models.candidate import Candidate
from app.models.company import Company
from app.models.job import Job
from app.models.recruit_extra import AssignmentTask, ReminderLog, RoundFeedback
from app.models.recruit_flow import InterviewSchedule, Offer, OnboardingTask, StageMove
from app.services import aptitude
from app.services import recruit_extra as extra
from app.services import recruit_flow as flow

HOUR = timedelta(hours=1)
IST = timezone(timedelta(hours=5, minutes=30))


def _ist(dt):
    return flow.aware(dt).astimezone(IST).strftime("%d %b %Y, %I:%M %p IST") if dt else "-"


def _entered(db, a: Application):
    m = (db.query(StageMove).filter(StageMove.application_id == a.id, StageMove.to_stage == a.current_stage)
         .order_by(StageMove.created_at.desc()).first())
    return flow.aware(m.created_at if m else a.applied_at)


def compute(db: Session, company_ids) -> list[dict]:
    now = flow.now()
    out = []
    for cid in company_ids or []:
        cfg = extra.settings_for(db, cid)["reminders"]
        if not cfg.get("enabled", True):
            continue
        T = cfg["types"]
        company = db.query(Company).filter(Company.id == cid).first()
        for a in db.query(Application).filter(Application.company_id == cid,
                                              Application.status.in_(("active", "needs_review", "on_hold", "hired"))).all():
            cand = db.query(Candidate).filter(Candidate.id == a.candidate_id).first()
            job = db.query(Job).filter(Job.id == a.job_id).first()
            stages = flow.stages_for_app(db, a, job)
            st = flow.stage_of(stages, a.current_stage)
            if st is None:
                continue
            start = _entered(db, a)

            def add(kind, due, extra_key="", **info):
                c = T.get(kind) or {}
                if not c.get("on") or due is None:
                    return
                out.append({"key": "|".join(x for x in (kind, str(a.id), a.current_stage, extra_key) if x), "type": kind,
                            "label": extra.REMINDER_TYPES[kind][0], "audience": extra.REMINDER_TYPES[kind][1],
                            "company_id": str(cid), "company": company.name if company else "", "application_id": str(a.id),
                            "candidate_id": str(cand.id), "candidate": cand.name, "email": cand.email, "job": job.title,
                            "stage": st.name, "due_at": due, "first_at": due - c.get("lead", 0) * HOUR, "cfg": c, **info})

            after = lambda kind, t: t + (T.get(kind, {}).get("due_after", 24)) * HOUR  # noqa: E731
            if a.status == "hired" or st.kind in ("onboarding", "hired"):
                if db.query(OnboardingTask.id).filter(OnboardingTask.application_id == a.id,
                                                      OnboardingTask.status.in_(("pending", "rejected"))).first():
                    add("documents", after("documents", start))
                continue
            if a.status != "active":
                continue
            scheds = db.query(InterviewSchedule).filter(InterviewSchedule.application_id == a.id,
                                                        InterviewSchedule.stage_key == a.current_stage).all()
            if st.kind == "applied":
                add("review", after("review", start))
            elif st.kind == "offer":
                o = db.query(Offer).filter(Offer.application_id == a.id, Offer.status == "sent").first()
                if o and (o.expires_at is None or now < flow.aware(o.expires_at)):
                    add("offer", after("offer", flow.aware(o.sent_at)), str(o.id))
            elif st.kind == "aptitude":
                t = aptitude.latest(db, a.id)
                if t and t.status == "sent":
                    add("assessment", flow.aware(t.expires_at), str(t.id), link=aptitude.link_for(t))
            elif st.kind == "ai_interview":
                waiting = [r for r in scheds if r.kind == "ai_interview" and r.status == "invited"]
                if waiting:  # the newest link: an older one was replaced and no longer opens
                    r = max(waiting, key=lambda x: flow.aware(x.created_at))
                    add("assessment", after("assessment", start), link=r.meeting_link)
            elif st.kind == "assignment":
                t = (db.query(AssignmentTask).filter(AssignmentTask.application_id == a.id, AssignmentTask.status == "sent")
                     .order_by(AssignmentTask.sent_at.desc()).first())
                if t and t.due_at:
                    add("assignment", flow.aware(t.due_at), str(t.id), title=t.title)
            elif st.kind == "interview":
                live = [r for r in scheds if r.kind != "ai_interview" and r.status in ("scheduled", "completed")]
                done = [r for r in live if r.status == "completed"]
                fb = db.query(RoundFeedback.id).filter(RoundFeedback.application_id == a.id).first()
                if done:
                    last = max(flow.aware(r.updated_at) for r in done)
                    add("advance", after("advance", last), str(done[-1].id))
                elif not live:
                    add("schedule", after("schedule", start))
                else:
                    r = sorted(live, key=lambda x: flow.aware(x.start_at))[0]
                    s0 = flow.aware(r.start_at)
                    end = s0 + timedelta(minutes=r.duration_min)
                    if now < s0:
                        add("interview", s0, str(r.id), title=r.title, link=r.meeting_link)
                    elif now >= end and not fb:
                        add("feedback", after("feedback", end), str(r.id), title=r.title, interviewers=r.interviewers or [])
    logs = {l.key: l for l in db.query(ReminderLog).filter(ReminderLog.key.in_([x["key"] for x in out] or [""])).all()}
    for it in out:
        c, log = it.pop("cfg"), logs.get(it["key"])
        count = log.count if log else 0
        last = flow.aware(log.last_sent_at) if log and log.last_sent_at else None
        nxt = None
        if count < c.get("max", 3):
            nxt = it["first_at"] if last is None else (max(it["first_at"], last + c.get("every", 24) * HOUR) if c.get("every", 24) > 0 else None)
        if it["type"] == "interview" and nxt is not None and nxt >= it["due_at"]:
            final = it["due_at"] - HOUR
            nxt = final if (last is None or last < final - timedelta(minutes=5)) and now < it["due_at"] else None
        it["count"], it["last_sent_at"], it["next_at"] = count, last, nxt
        it["overdue"] = it["type"] != "interview" and now > it["due_at"]
        it["status"] = ("max" if count >= c.get("max", 3) else "sent" if nxt is None else "due" if now >= nxt else
                        "reminded" if count else "scheduled")
        it["send_now"] = nxt is not None and now >= nxt
        it["max"] = c.get("max", 3)
    out.sort(key=lambda x: (not x["send_now"], x["next_at"] or x["due_at"]))
    return out


def _text(it) -> tuple[str, str]:
    f = it["candidate"].split(" ")[0]
    due, label, role = _ist(it["due_at"]), it["stage"], it["job"]
    by = "as soon as you can" if it.get("overdue") else f"by {due}"  # never "please do it by <a past date>"
    return {
        "assessment": (f"Reminder: complete your {label}", f"Hi {f}, your {label} for {role} is still pending. Please complete it {by}." + (f"\nLink: {it['link']}" if it.get("link") else "")),
        "assignment": (f"Reminder: {it.get('title', label)} due {due}", f"Hi {f}, your assignment for {role} is due by {due}. Please send your work as a reply to this e-mail before the deadline."),
        "interview": (f"Reminder: {it.get('title', label)} on {due}", f"Hi {f}, your {it.get('title', label)} for {role} is on {due}." + (f"\nJoin here: {it['link']}" if it.get("link") else "")),
        "documents": ("Reminder: joining documents pending", f"Hi {f}, please send your joining documents (ID proof, address proof, education certificates and previous employment letters) as a reply to this e-mail {by}."),
        "offer": ("Reminder: your offer is waiting", f"Hi {f}, your offer for {role} is waiting for your response. Please reply to accept or decline it {by}."),
        "review": (f"Review pending: {it['candidate']}", f"{it['candidate']} applied for {role} and is waiting for an application review. Please review {by}."),
        "schedule": (f"Schedule {label}: {it['candidate']}", f"{it['candidate']} ({role}) is in {label}, but no interview is scheduled yet. Please schedule it {by}."),
        "feedback": (f"Feedback pending: {it.get('title', label)} with {it['candidate']}", f"The {it.get('title', label)} with {it['candidate']} ({role}) has ended. Please record interviewer feedback {by}."),
        "advance": (f"Update status: {it['candidate']}", f"Feedback for {it['candidate']}'s {label} is recorded. Please move them to the next round or update their status {by}."),
    }[it["type"]]


def claim(db: Session, it: dict) -> bool:
    """Reserve this reminder before sending. False when another server or an open page took it first."""
    from uuid import UUID

    log = db.query(ReminderLog).filter(ReminderLog.key == it["key"]).populate_existing().with_for_update().first()
    if (log.count or 0 if log else 0) != it["count"]:
        db.rollback()
        return False
    if log is None:
        log = ReminderLog(key=it["key"], company_id=UUID(str(it["company_id"])), count=0)
        db.add(log)
    log.count, log.last_sent_at = (log.count or 0) + 1, flow.now()
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        return False
    return True


def send(db: Session, it: dict, sender=None) -> bool:
    from uuid import UUID

    if not claim(db, it):
        return False
    title, body = _text(it)
    cid = UUID(str(it["company_id"]))
    if it["audience"] == "candidate":
        cand = db.query(Candidate).filter(Candidate.id == UUID(str(it["candidate_id"]))).first()
        flow.notify(db, company_id=cid, kind="reminder", title=title, body=body, candidate=cand,
                    email=True, sender=sender, email_subject=title, email_body=body)
    else:
        link = f"/dashboard/ats/candidates/{it['candidate_id']}"
        flow.notify(db, company_id=cid, kind="reminder", title=title, body=body, link=link,
                    user_ids=flow.recruiter_ids(db, cid))
        for e in it.get("interviewers") or []:
            flow.send_mail(sender, e, title, body)
    db.commit()
    return True


def good_time(it: dict, now=None) -> bool:
    """Nobody is reminded at night (before 8:00 or after 20:00 India time), except shortly before an interview."""
    now = flow.aware(now or flow.now())
    if it["type"] == "interview" and it["due_at"] - now <= 3 * HOUR:
        return True
    return 8 <= now.astimezone(IST).hour < 20


def send_due(db: Session, company_ids, sender=None, any_time: bool = False) -> int:
    n = 0
    mails_on = {}
    for it in compute(db, company_ids):
        if not it["send_now"] or not (any_time or good_time(it)):
            continue
        if it["audience"] == "candidate":
            cid = it["company_id"]
            if cid not in mails_on:
                from uuid import UUID

                mails_on[cid] = bool(extra.settings_for(db, UUID(cid)).get("notify_email", True))
            if not it["email"] or not mails_on[cid]:
                continue  # it could not reach the candidate, so it must not count as sent
        n += send(db, it, sender)
    return n
