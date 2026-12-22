"""Copy a recruiter's /lifecycle data (lc_* tables) into the recruitment pipeline.

  lc_clients + lc_rounds  -> Company + its pipeline stages (your custom rounds are kept)
  lc_candidates           -> Job (one per role) + Candidate + Application, in the matching stage
  history, scores         -> candidate activity log
  resume files on disk    -> stored in the database with the candidate
  lc_offers               -> Offer
  lc_onboarding           -> onboarding tasks

Read only for the lc_* tables: nothing there is changed or deleted. Safe to run
again: a candidate who already has an application for that job is left alone.
Sends no e-mail and turns no automation on.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from sqlalchemy import func, inspect
from sqlalchemy.orm import Session

from app.lifecycle.models import LcCandidate, LcClient, LcOffer, LcOnboarding, LcRound
from app.models.application import Application
from app.models.candidate import Candidate, CandidateActivity
from app.models.company import Company
from app.models.job import Job
from app.models.recruit_extra import ApplicationRound
from app.models.recruit_flow import InterviewSchedule, Offer, OnboardingTask, PipelineStage, StageMove
from app.models.user import User
from app.services import company_access as access
from app.services import recruit_flow as flow
from app.services.email_ownership import owns_email

SOURCE = "Previous pipeline"
# lifecycle round kind -> (pipeline stage kind, what happens when somebody enters it)
ROUND_KIND = {
    "human": ("interview", {"action": "schedule_interview", "interview_kind": "technical", "notify_candidate": True}),
    "aiVideo": ("ai_interview", {"action": "send_ai_interview", "require_approval": True}),
    "assignment": ("assignment", {"action": "send_assignment", "require_approval": True}),
    "ai": ("screening", {"action": "none"}),
}
OFFER_STATUS = {"draft": "pending_approval", "sent": "sent", "signed": "accepted", "declined": "declined"}


def available(db: Session) -> bool:
    return inspect(db.connection()).has_table(LcClient.__tablename__)


def load(db: Session, user: User) -> list[tuple[LcClient, list[LcRound], list[LcCandidate]]]:
    if not available(db):
        return []
    out = []
    for cl in db.query(LcClient).filter(LcClient.owner_id == user.id).order_by(LcClient.created_at).all():
        rounds = db.query(LcRound).filter(LcRound.client_id == cl.id).order_by(LcRound.position).all()
        people = db.query(LcCandidate).filter(LcCandidate.client_id == cl.id).order_by(LcCandidate.created_at).all()
        out.append((cl, rounds, people))
    return out


def _usable(row: LcCandidate) -> bool:
    return bool(flow.EMAIL_RE.match((row.email or "").strip()))


def preview(db: Session, user: User, exists) -> list[dict]:
    out = []
    for cl, _, people in load(db, user):
        roles: dict[str, int] = {}
        for p in people:
            roles[p.role] = roles.get(p.role, 0) + (1 if _usable(p) else 0)
        out.append({"name": cl.name, "exists": exists(cl.name),
                    "jobs": [{"title": r, "source": SOURCE, "candidates": n} for r, n in roles.items()],
                    "no_email": [p.name for p in people if not _usable(p)],
                    "emails": {p.email.strip().lower() for p in people if _usable(p)}})
    return out


def _parse_date(text) -> datetime | None:
    try:
        return datetime.strptime(str(text)[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _parse_iso(text) -> datetime | None:
    try:
        return flow.aware(datetime.fromisoformat(str(text)))
    except ValueError:
        return None


def _stages(db: Session, co: Company, rounds: list[LcRound]) -> tuple[list[PipelineStage], dict[str, str]]:
    """The company's stages and {lifecycle round id: stage key}."""
    have = (db.query(PipelineStage).filter(PipelineStage.company_id == co.id, PipelineStage.job_id.is_(None))
            .order_by(PipelineStage.position).all())
    if not have:
        base = {s["kind"]: s for s in flow.DEFAULT_STAGES}
        plan = [dict(base["applied"])]
        used = {"applied", "offer", "onboarding", "hired", "rejected"}
        for r in rounds:
            kind, auto = ROUND_KIND[r.kind]
            key = root = flow.slug(r.label)
            n = 2
            while key in used:
                key, n = f"{root}_{n}", n + 1
            used.add(key)
            auto = dict(auto)
            if r.pass_mark is not None:
                auto["pass_score"] = r.pass_mark
            if r.interview_id:
                auto["interview_id"] = str(r.interview_id)
            plan.append({"key": key, "name": r.label, "kind": kind, "color": "indigo", "automation": auto})
        plan += [dict(base["offer"]), dict(base["onboarding"]), dict(base["hired"]), dict(base["rejected"])]
        for i, s in enumerate(plan):
            row = PipelineStage(company_id=co.id, job_id=None, key=s["key"], name=s["name"], kind=s["kind"],
                                color=s["color"], position=i, automation=dict(s["automation"]))
            db.add(row)
            have.append(row)
        db.flush()
    by_name = {s.name.strip().lower(): s.key for s in have}
    by_kind: dict[str, str] = {}
    for s in have:
        by_kind.setdefault(s.kind, s.key)
    first = flow.first_stage(have).key
    keys = {r.id: by_name.get(r.label.strip().lower()) or by_kind.get(ROUND_KIND[r.kind][0]) or first for r in rounds}
    keys |= {"applied": first, "offer": by_kind.get("offer", first), "onboarding": by_kind.get("onboarding") or by_kind.get("hired", first)}
    return have, keys


def _resume(db: Session, cand: Candidate, data: dict) -> bool:
    from app.lifecycle.api import RESUME_DIR, RESUME_NAME
    from app.services.resume_service import ResumeError, clean_filename, extract_resume_text

    name = (data.get("profile") or {}).get("resumeFile") or ""
    if cand.resume_filename or not RESUME_NAME.match(name) or not (RESUME_DIR / name).is_file():
        return False
    blob = (RESUME_DIR / name).read_bytes()
    ext = name.rsplit(".", 1)[-1]
    cand.resume_filename = clean_filename(f"{cand.name} resume.{ext}")
    cand.resume_content_type = {"pdf": "application/pdf", "doc": "application/msword"}.get(
        ext, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    cand.resume_size, cand.resume_data, cand.resume_uploaded_at = len(blob), blob, flow.now()
    try:
        cand.resume_text = extract_resume_text(blob)
    except ResumeError:
        pass  # scanned file: the original is still kept
    return True


def _activity(db, a: Application, action: str, message: str, at: datetime | None, by: str = "system") -> None:
    row = CandidateActivity(company_id=a.company_id, candidate_id=a.candidate_id, application_id=a.id, actor_id=None,
                            actor_kind="ai" if by == "ai" else "recruiter" if by == "human" else "system",
                            action=action, message=message[:2000], details={"from": "lifecycle"})
    if at:
        row.created_at = at
    db.add(row)


def _extra_rounds(db, a: Application, data: dict, keys: dict[str, str], user: User) -> dict[str, str]:
    """Rounds that were added for this one candidate."""
    out = dict(keys)
    for r in data.get("addedRounds") or []:
        kind, auto = ROUND_KIND.get(r.get("kind"), ROUND_KIND["human"])
        key = ("x_" + flow.slug(r.get("label") or "round"))[:50]
        while key in out.values():
            key = key[:48] + "_2" if not key.endswith("_2") else key + "x"
        after = out.get(r.get("after"), keys["applied"])
        db.add(ApplicationRound(application_id=a.id, company_id=a.company_id, key=key, name=(r.get("label") or "Extra round")[:120],
                                kind=kind, after_key=after, automation=dict(auto), created_by=user.id))
        out[r.get("id")] = key
    return out


def _offer(db, a: Application, job: Job, cand: Candidate, o: LcOffer, user: User) -> None:
    salary_note = f"Compensation: {o.ctc}\n\n" if o.ctc and o.ctc not in (o.letter or "") else ""
    db.add(Offer(company_id=a.company_id, application_id=a.id, candidate_id=cand.id, job_title=o.designation or job.title,
                 joining_date=_parse_date(o.joining_date), letter=salary_note + (o.letter or ""),
                 status=OFFER_STATUS.get(o.status, "pending_approval"), created_by=user.id, sent_at=o.sent_at,
                 responded_at=o.signed_at, response_note=f"E-signed by {o.signed_name}" if o.signed_name else None))


def _onboarding(db, a: Application, ob: LcOnboarding) -> None:
    for i, item in enumerate(ob.checklist or []):
        status = "approved" if item.get("verified") else "submitted" if item.get("received") else "pending"
        db.add(OnboardingTask(
            company_id=a.company_id, application_id=a.id, candidate_id=a.candidate_id, title=str(item.get("label"))[:200],
            kind="form" if item.get("id") == "bank" else "upload", position=i, status=status,
            # the old screen only ticked a box, it never stored a file
            response="Marked as received in the previous pipeline (no file was stored)" if status != "pending" else None))


def _meeting(db, a: Application, m: dict, stage: str, user: User) -> None:
    start = _parse_date(m.get("date"))
    try:
        hh, mm = (int(x) for x in str(m.get("time")).split(":")[:2])
    except ValueError:
        return
    if start is None:
        return
    start = datetime(start.year, start.month, start.day, hh, mm, tzinfo=timezone(timedelta(hours=5, minutes=30)))
    if start < flow.now():
        return
    db.add(InterviewSchedule(
        company_id=a.company_id, application_id=a.id, stage_key=stage, kind="technical",
        mode="google_meet" if m.get("platform") == "gmeet" else "teams", title="Interview", start_at=start.astimezone(timezone.utc),
        duration_min=int(m.get("duration") or 45), interviewers=list(m.get("interviewers") or []), status="scheduled",
        created_by=user.id, notes="Imported without a link: links made by the previous pipeline did not open a real meeting. Add one."))


def run(db: Session, user: User, find_company) -> dict:
    made = {"companies": 0, "jobs": 0, "candidates": 0, "applications": 0, "skipped": 0, "resumes": 0, "no_email": []}
    for cl, rounds, people in load(db, user):
        rec = cl.recruiter or {}
        co = find_company(cl.name)
        if co is None:
            co = Company(name=cl.name[:160], industry=cl.industry, created_by=user.id, recruiter_name=rec.get("name") or user.name,
                         recruiter_email=rec.get("email") or user.email, recruiter_phone=rec.get("phone"))
            db.add(co)
            db.flush()
            made["companies"] += 1
        elif access.LEVEL[access.role_in(db, user, co) or "viewer"] < access.LEVEL["recruiter"]:
            made["skipped"] += len(people)
            continue
        stages, keys = _stages(db, co, rounds)
        rejected = next((s.key for s in stages if s.kind == "rejected"), "rejected")
        roles = (cl.prep or {}).get("roles") or {}

        def job_for(role: str, co=co, roles=roles) -> Job:
            job = db.query(Job).filter(Job.company_id == co.id, func.lower(Job.title) == role.strip().lower()).first()
            if job is None:
                skills = (roles.get(role) or {}).get("skills") or []
                if isinstance(skills, str):
                    skills = [s.strip() for s in skills.replace("\n", ",").split(",")]
                job = Job(company_id=co.id, title=role.strip()[:160], required_skills=[str(s)[:60] for s in skills if str(s).strip()][:50],
                          status="open", created_by=user.id)
                db.add(job)
                db.flush()
                made["jobs"] += 1
            return job

        for role in roles:  # open roles nobody applied to yet
            job_for(role)
        for row in people:
            if not _usable(row):
                made["no_email"].append(row.name)
                continue
            data, email, job = row.data or {}, row.email.strip().lower(), job_for(row.role)
            cand = db.query(Candidate).filter(Candidate.company_id == co.id, func.lower(Candidate.email) == email).first()
            if cand is None:
                login = db.query(User).filter(func.lower(User.email) == email).first()
                cand = Candidate(company_id=co.id, name=row.name, email=email, phone=row.phone, source=SOURCE, created_by=user.id,
                                 user_id=login.id if login and login.role == "candidate" and owns_email(db, login) else None)
                db.add(cand)
                db.flush()
                made["candidates"] += 1
            if db.query(Application.id).filter(Application.candidate_id == cand.id, Application.job_id == job.id).first():
                continue
            ob = db.get(LcOnboarding, row.id)
            joining = row.status == "active" and row.stage_id == "onboarding"
            finished = row.status == "hired" or (joining and "onboarding" not in {s.kind for s in stages})
            hired_key = next((s.key for s in stages if s.kind == "hired"), keys["onboarding"])
            a = Application(candidate_id=cand.id, job_id=job.id, company_id=co.id, current_stage=keys["applied"], source=SOURCE,
                            status="rejected" if row.status == "rejected" else "hired" if finished else "active",
                            applied_at=row.created_at)
            a.final_decision = a.status if a.status != "active" else None
            db.add(a)
            db.flush()
            where = _extra_rounds(db, a, data, keys, user)
            a.current_stage = rejected if row.status == "rejected" else hired_key if finished else where.get(row.stage_id, keys["applied"])
            db.add(StageMove(application_id=a.id, company_id=co.id, from_stage=None, to_stage=a.current_stage,
                             actor_id=user.id, actor_kind="system", note="Imported from the previous pipeline"))
            for evt in reversed(data.get("history") or []):
                _activity(db, a, "history", str(evt.get("text") or ""), _parse_iso(evt.get("at")), evt.get("by") or "system")
            labels = {r.id: r.label for r in rounds} | {r.get("id"): r.get("label") for r in data.get("addedRounds") or []}
            for rid, score in (data.get("scores") or {}).items():
                _activity(db, a, "previous_score", f"{labels.get(rid, rid)}: {score}/100 (previous pipeline)", None)
            offer = db.get(LcOffer, row.id)
            if offer:
                _offer(db, a, job, cand, offer, user)
            if ob:
                _onboarding(db, a, ob)
            if row.status == "active" and isinstance(data.get("meeting"), dict):
                _meeting(db, a, data["meeting"], a.current_stage, user)
            made["resumes"] += _resume(db, cand, data)
            made["applications"] += 1
    db.flush()
    return made
