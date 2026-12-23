"""v126: bring the data the recruiter ALREADY has into the recruitment pipeline.

  GET  /api/recruit-import/preview   what would be imported (nothing is written)
  POST /api/recruit-import           import it (safe to run again - nothing is duplicated)

Sources (read only - the original records are never changed or deleted):
  * AI interviews you created  -> Company (from the interview's job "company", else
    the platform company name) + Job (role, skills, location, experience), linked to
    the interview so the AI Interview stage can send it.
  * People invited to / who took those interviews -> Candidate + Application in the
    "AI Interview" stage. Finished interviews bring their AI score back through the
    normal sync, so AI Inbox suggests the next step.
  * TalentFlow AI clients / candidates (real ones, not the sample data) -> Company /
    Job / Candidate in the matching stage.

  * The previous pipeline (/lifecycle, lc_* tables) -> see app/services/lifecycle_import.py

Live Guard coding-only tests are skipped. No e-mails are sent during import.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.models.application import Application
from app.models.candidate import Candidate
from app.models.company import Company
from app.models.job import EMPLOYMENT_TYPES, Job
from app.models.recruit_flow import InterviewSchedule, StageMove
from app.models.user import User
from app.services import company_access as access
from app.services.email_ownership import owns_email
from app.services import recruit_flow as flow
from app.services import lifecycle_import
from app.services import resume_parsing

router = APIRouter(prefix="/api/recruit-import", tags=["Recruitment import"])


def _years(text):
    try:
        from app.schemas.job import _years as parse
        return parse(text)
    except Exception:  # noqa: BLE001
        return None, None


def _emp(v: str | None) -> str | None:
    v = (v or "").strip().lower().replace("-", " ")
    return next((t for t in EMPLOYMENT_TYPES if t.lower() == v), None)


def _skills(v) -> list:
    if isinstance(v, str):
        v = [x.strip() for x in v.split(",")]
    out = []
    for s in v or []:
        s = str(s).strip()[:60]
        if s and s.lower() not in {x.lower() for x in out}:
            out.append(s)
    return out[:50]


# ---------------------------------------------------------------- collect (read only)

def _collect(db: Session, user: User) -> dict:
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration
    from app.models.session import InterviewSession

    try:
        from app.config import settings
        default_company = (settings.company_name or "").strip() or "My Company"
    except Exception:  # noqa: BLE001
        default_company = "My Company"

    companies: dict = {}   # lower(name) -> {"name", "industry", "jobs": {key: job}}

    def company(name, **extra):
        name = (name or "").strip() or default_company
        c = companies.setdefault(name.lower(), {"name": name[:160], "jobs": {}, **extra})
        for k, v in extra.items():
            c.setdefault(k, v)
        return c

    # 1) AI interviews
    q = db.query(Interview)
    if (user.role or "") != "admin":
        q = q.filter(Interview.created_by == user.id)
    for iv in q.all():
        cfg = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == iv.id).first()
        extra = (cfg.extra_config or {}) if cfg else {}
        if extra.get("coding_only"):
            continue
        j = extra.get("job") or {}
        c = company(j.get("company"))
        people = {}
        for email, rec in (extra.get("invitations") or {}).items():
            email = (email or "").strip().lower()
            if flow.EMAIL_RE.match(email):
                people[email] = {"name": (rec or {}).get("name") or email.split("@")[0], "email": email,
                                 "phone": (rec or {}).get("phone")}
        for s in db.query(InterviewSession).filter(InterviewSession.interview_id == iv.id).all():
            u = db.query(User).filter(User.id == s.candidate_id).first()
            if u and flow.EMAIL_RE.match(u.email or ""):
                p = people.setdefault(u.email.lower(), {"name": u.name or u.email.split("@")[0], "email": u.email.lower(), "phone": None})
                p["took"] = True
        c["jobs"][f"iv:{iv.id}"] = {
            "title": (j.get("role") or iv.title or "AI interview")[:160], "interview_id": iv.id,
            "skills": _skills(j.get("skills")), "location": j.get("location") or None,
            "experience": j.get("experience") or None, "employment_type": _emp(j.get("employment_type")),
            "description": j.get("responsibilities") or iv.description or None, "source": "AI interview",
            "stage": "ai_interview", "people": list(people.values()),
        }

    # 2) TalentFlow AI (real records only)
    try:
        from app.talentflow.api import TalentflowRecord

        rows = db.query(TalentflowRecord).filter(TalentflowRecord.owner_id == user.id).all()
    except Exception:  # noqa: BLE001 - table may not exist yet
        db.rollback()
        rows = []
    clients = {r.rec_id: r.data or {} for r in rows if r.kind == "client" and not (r.data or {}).get("sample")}
    for r in rows:
        d = r.data or {}
        if r.kind != "candidate" or d.get("sample"):
            continue
        email = (d.get("email") or "").strip().lower()
        if not flow.EMAIL_RE.match(email):
            continue
        cl = clients.get(d.get("clientId")) or {}
        c = company(cl.get("name") or d.get("client"), industry=cl.get("industry"))
        role = (d.get("role") or "Open role").strip()[:160]
        job = c["jobs"].setdefault(f"tf:{role.lower()}", {
            "title": role, "interview_id": None, "skills": [], "location": d.get("location"), "experience": None,
            "employment_type": None, "description": None, "source": "TalentFlow", "stage": None, "people": [],
        })
        stage_id = str(d.get("stageId") or "applied").lower()
        status = d.get("status") or "active"
        stage = ("hired" if status == "hired" else "rejected" if status == "rejected" else
                 "offer" if "offer" in stage_id else "hired" if "onboard" in stage_id else
                 "ai_interview" if ("video" in stage_id or "ai" == stage_id) else
                 "technical" if "tech" in stage_id else "hr" if stage_id.endswith("hr") or "-hr" in stage_id else
                 "applied" if stage_id == "applied" else "screening")
        job["people"].append({"name": d.get("name") or email, "email": email, "phone": d.get("phone"),
                              "skills": _skills(d.get("skills")), "experience_years": d.get("experienceYears"),
                              "stage": stage})
    return companies


def _existing_company(db, user, name) -> Company | None:
    ids = access.my_company_ids(db, user)
    return (db.query(Company).filter(Company.id.in_(ids or [None]), func.lower(Company.name) == name.lower()).first()
            if ids else None)


@router.get("/preview")
def preview(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    access.require_recruiter(user)
    data = _collect(db, user)
    out, totals = [], {"companies": 0, "jobs": 0, "candidates": 0, "new_companies": 0}
    for c in data.values():
        exists = _existing_company(db, user, c["name"]) is not None
        jobs = [{"title": j["title"], "source": j["source"], "candidates": len(j["people"])} for j in c["jobs"].values()]
        out.append({"name": c["name"], "exists": exists, "jobs": jobs})
        totals["companies"] += 1
        totals["new_companies"] += 0 if exists else 1
        totals["jobs"] += len(jobs)
        totals["candidates"] += len({p["email"] for j in c["jobs"].values() for p in j["people"]})
    emails = {p["email"] for c in data.values() for j in c["jobs"].values() for p in j["people"]}
    no_email = []
    for old in lifecycle_import.preview(db, user, lambda name: _existing_company(db, user, name) is not None):
        no_email += old.pop("no_email")
        new = old.pop("emails") - emails
        emails |= new
        same = next((c for c in out if c["name"].lower() == old["name"].lower()), None)
        if same:
            same["jobs"] += old["jobs"]
        else:
            out.append(old)
            totals["companies"] += 1
            totals["new_companies"] += 0 if old["exists"] else 1
        totals["jobs"] += len(old["jobs"])
        totals["candidates"] += len(new)
    return {"totals": totals, "companies": out, "no_email": no_email}


@router.post("")
def run_import(db: Session = Depends(get_db), user: User = Depends(get_current_user)):
    access.require_recruiter(user)
    data = _collect(db, user)
    made = {"companies": 0, "jobs": 0, "candidates": 0, "applications": 0, "skipped": 0}
    for c in data.values():
        co = _existing_company(db, user, c["name"])
        if co is None:
            co = Company(name=c["name"], industry=c.get("industry"), created_by=user.id,
                         recruiter_name=user.name, recruiter_email=user.email)
            db.add(co)
            db.flush()
            made["companies"] += 1
        elif access.LEVEL[access.role_in(db, user, co) or "viewer"] < access.LEVEL["recruiter"]:
            made["skipped"] += sum(len(j["people"]) for j in c["jobs"].values())
            continue
        stages = flow.company_stages(db, co.id)
        keys = {s.key for s in stages}
        for j in c["jobs"].values():
            q = db.query(Job).filter(Job.company_id == co.id)
            job = (q.filter(Job.interview_id == j["interview_id"]).first() if j["interview_id"]
                   else q.filter(func.lower(Job.title) == j["title"].lower()).first())
            if job is None:
                lo, hi = _years(j["experience"])
                job = Job(company_id=co.id, title=j["title"], description=j["description"], location=j["location"],
                          experience_required=j["experience"], experience_min=lo, experience_max=hi,
                          employment_type=j["employment_type"], required_skills=j["skills"], status="open",
                          interview_id=j["interview_id"], created_by=user.id)
                db.add(job)
                db.flush()
                made["jobs"] += 1
            for p in j["people"]:
                cand = db.query(Candidate).filter(Candidate.company_id == co.id,
                                                  func.lower(Candidate.email) == p["email"]).first()
                if cand is None:
                    person = db.query(User).filter(func.lower(User.email) == p["email"]).first()
                    cand = Candidate(company_id=co.id, name=str(p["name"])[:160], email=p["email"],
                                     phone=(str(p["phone"])[:40] if p.get("phone") else None),
                                     skills=p.get("skills") or [], source=j["source"],
                                     experience_years=p.get("experience_years") if isinstance(p.get("experience_years"), (int, float)) else None,
                                     user_id=person.id if person and person.role == "candidate" and owns_email(db, person) else None,
                                     created_by=user.id)
                    db.add(cand)
                    db.flush()
                    made["candidates"] += 1
                if db.query(Application.id).filter(Application.candidate_id == cand.id, Application.job_id == job.id).first():
                    continue
                stage = p.get("stage") or j["stage"] or "applied"
                if stage not in keys:
                    stage = flow.first_stage(stages).key
                kind = (flow.stage_of(stages, stage).kind if flow.stage_of(stages, stage) else "applied")
                # no resume / skills yet -> no match score (a number here would be misleading)
                score, details = resume_parsing.match(job, cand, None) if cand.skills else (None, {})
                a = Application(candidate_id=cand.id, job_id=job.id, company_id=co.id, current_stage=stage,
                                status="hired" if kind == "hired" else "rejected" if kind == "rejected" else "active",
                                final_decision="hired" if kind == "hired" else "rejected" if kind == "rejected" else None,
                                match_score=score, match_details=details, source=j["source"])
                db.add(a)
                db.flush()
                db.add(StageMove(application_id=a.id, company_id=co.id, from_stage=None, to_stage=stage,
                                 actor_id=user.id, actor_kind="system", note=f"Imported from {j['source']}"))
                access.log(db, company_id=co.id, candidate_id=cand.id, application_id=a.id, actor=user,
                           actor_kind="system", action="imported",
                           message=f"Imported from {j['source']}: {job.title} · stage {stage.replace('_', ' ')}")
                if j["interview_id"]:
                    from app.models.interview import Interview

                    # status comes from the existing interview engine on the next sync; dated like the interview
                    # itself, because only sessions started after an invitation count as its result
                    db.add(InterviewSchedule(company_id=co.id, application_id=a.id, stage_key=stage, kind="ai_interview",
                                             mode="ai", title=f"AI interview: {job.title}", status="invited",
                                             interview_id=j["interview_id"], created_by=user.id, duration_min=30,
                                             created_at=db.query(Interview.created_at).filter(Interview.id == j["interview_id"]).scalar()))
                elif kind == "applied":
                    flow.screen(db, a)
                made["applications"] += 1
    old = lifecycle_import.run(db, user, lambda name: _existing_company(db, user, name))
    for k in ("companies", "jobs", "candidates", "applications", "skipped"):
        made[k] += old[k]
    made.update(resumes=old["resumes"], no_email=old["no_email"])
    db.flush()
    try:
        flow.sync_ai(db, access.my_company_ids(db, user))
    except Exception as exc:  # noqa: BLE001
        print("import: AI sync skipped:", exc)
    db.commit()
    return {"ok": True, **made}
