"""
v120: CODING TEST from Live Interview Guard.

During a live (Meet / Zoom / Teams) interview the interviewer clicks
"Send coding test". The candidate gets the SAME coding round as the AI
interview: invitation e-mail + link -> log in -> lobby (entire-screen share,
camera) -> CodePad (full screen, copy / paste blocked, leaving the test
counted with a screen photo, auto-submit) -> report.

How: one hidden "coding-only" interview is created per Live Guard interview
(extra_config.coding_only = True). It uses all the existing machinery
(invitation, session, recording, screen check, coding round, report) and the
Live Guard screen shows the candidate's code live.

  GET  /live-guard/coding/sources                       interviews whose problems can be used
  POST /live-guard/interviews/{id}/coding-test          create / update + invite
  GET  /live-guard/interviews/{id}/coding-test          live status, code, results, events
  POST /live-guard/coding/quick                         v121: console opened WITHOUT ?pi (plain dashboard
                                                        page): find / create the Live Guard record by e-mail
"""

from __future__ import annotations

import re
import secrets
import uuid
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import DateTime, ForeignKey, func
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.orm import Mapped, Session, mapped_column
from sqlalchemy.orm.attributes import flag_modified

from app.api.auth.auth import get_current_user
from app.coding import compiler_service as cs
from app.database import get_db
from app.live_guard import team
from app.live_guard.models import LiveGuardInterview
from app.models.base import Base
from app.models.user import User

MAX_TRANSCRIPT = 12000


class LiveGuardCoding(Base):
    __tablename__ = "live_guard_coding"

    lg_interview_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("live_guard_interviews.id", ondelete="CASCADE"), primary_key=True,
    )
    interview_id: Mapped[uuid.UUID] = mapped_column(
        PGUUID(as_uuid=True), ForeignKey("interviews.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False,
    )


TABLES = (LiveGuardCoding.__table__,)
_tables_ready = {"done": False}


def ensure_coding_tables(db: Session = Depends(get_db)):
    if not _tables_ready["done"]:
        try:
            for table in TABLES:
                table.create(bind=db.get_bind(), checkfirst=True)
            _tables_ready["done"] = True
        except Exception as exc:  # noqa: BLE001
            print(f"live_guard_coding table setup skipped: {exc}")


router = APIRouter(prefix="/live-guard", tags=["Live Interview Guard - coding test"],
                   dependencies=[Depends(ensure_coding_tables)])


def _hiring(user: User = Depends(get_current_user)) -> User:
    if (user.role or "").lower() not in ("interviewer", "admin"):
        raise HTTPException(403, "Only interviewers can use Live Interview Guard")
    return user


def _own_lg(db: Session, lg_id: UUID, user: User) -> LiveGuardInterview:
    row = db.query(LiveGuardInterview).filter(LiveGuardInterview.id == lg_id).first()
    if not row or (user.role != "admin" and row.created_by != user.id and not team.can_open(db, row.id, user)):
        raise HTTPException(404, "Interview not found.")
    return row


def is_coding_only(configuration) -> bool:
    return bool(((configuration.extra_config or {}) if configuration else {}).get("coding_only"))


class QuickBody(BaseModel):
    candidate_name: str = Field("", max_length=200)
    candidate_email: str = Field(..., max_length=320)
    role: str | None = Field(None, max_length=200)
    platform: str | None = Field(None, max_length=20)


EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


@router.post("/coding/quick")
def quick_record(body: QuickBody, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    """v121: the console on the dashboard page has no scheduled interview (?pi).
    Use the candidate name / e-mail typed in the console: reuse this interviewer's
    latest Live Guard record for that e-mail (made in the last 12 hours), else make one.
    No meeting invite is sent here - only the coding test invitation later."""
    email = (body.candidate_email or "").strip().lower()
    if not EMAIL_RE.match(email):
        raise HTTPException(400, "Type the candidate's e-mail in the console first (Candidate e-mail box).")
    since = datetime.now(timezone.utc).timestamp() - 12 * 3600
    rows = (
        db.query(LiveGuardInterview)
        .filter(LiveGuardInterview.created_by == user.id, func.lower(LiveGuardInterview.candidate_email) == email)
        .order_by(LiveGuardInterview.created_at.desc())
        .limit(1)
        .all()
    )
    row = rows[0] if rows else None
    if row is not None and row.created_at is not None:
        made = row.created_at if row.created_at.tzinfo else row.created_at.replace(tzinfo=timezone.utc)
        if made.timestamp() < since:
            row = None
    if row is None:
        platform = (body.platform or "meet").lower()
        row = LiveGuardInterview(
            created_by=user.id,
            candidate_name=(body.candidate_name or "").strip() or email.split("@")[0],
            candidate_email=email,
            role=(body.role or "").strip() or None,
            platform=platform if platform in ("meet", "zoom", "teams") else "meet",
            duration_min=60,
            candidate_token=secrets.token_urlsafe(24),
            invite_status="Started from the console (coding test only)",
        )
        db.add(row)
    else:
        if body.candidate_name and body.candidate_name.strip():
            row.candidate_name = body.candidate_name.strip()
        if body.role and body.role.strip():
            row.role = body.role.strip()
    db.commit()
    db.refresh(row)
    return {"id": str(row.id), "candidate_name": row.candidate_name, "candidate_email": row.candidate_email}


# =========================================================
# sources: the interviewer's interviews that have coding problems
# =========================================================

@router.get("/coding/sources")
def coding_sources(db: Session = Depends(get_db), user: User = Depends(_hiring)):
    from app.coding.api import _questions
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration

    rows = db.query(Interview).filter(Interview.created_by == user.id).order_by(Interview.created_at.desc()).limit(100).all()
    out = []
    for interview in rows:
        configuration = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == interview.id).first()
        if is_coding_only(configuration):
            continue
        problems = [q for q in _questions(db, interview.id) if q.tests]
        if problems:
            out.append({"id": str(interview.id), "title": interview.title, "problems": len(problems),
                        "titles": [q.title for q in problems[:5]]})
    return {"sources": out, "languages": cs.languages_catalog(), "runner_ready": cs.configured()}


# =========================================================
# create / update + invite
# =========================================================

class CodingTestBody(BaseModel):
    duration_min: int = Field(30, ge=5, le=180)
    questions_count: int = Field(1, ge=1, le=10)
    languages: list[str] = Field(default_factory=lambda: list(cs.DEFAULT_LANGUAGES), max_length=80)
    question_mode: str = Field("ai_pick", pattern="^(fixed|ai_pick|ai_generate)$")
    source_interview_id: UUID | None = None
    transcript: str | None = Field(None, max_length=200_000)
    send_email: bool = True
    block_paste: bool = True
    block_copy_question: bool = True
    require_fullscreen: bool = True
    max_tab_leaves: int = Field(3, ge=0, le=20)


def _link_row(db: Session, lg_id) -> LiveGuardCoding | None:
    return db.query(LiveGuardCoding).filter(LiveGuardCoding.lg_interview_id == lg_id).first()


def _copy_problems(db: Session, user: User, source_id, target_id) -> int:
    from app.coding.api import _questions
    from app.coding.models import CodingQuestion, CodingSubmission
    from app.models.interview import Interview

    source = db.query(Interview).filter(Interview.id == source_id).first()
    if source is None or (user.role != "admin" and source.created_by != user.id):
        raise HTTPException(404, "The interview to take the problems from was not found")
    # replace the old copies that no candidate answered yet
    for old in _questions(db, target_id):
        if not db.query(CodingSubmission).filter(CodingSubmission.question_id == old.id).count():
            db.delete(old)
    db.flush()
    copied = 0
    for n, q in enumerate([q for q in _questions(db, source_id) if q.tests]):
        db.add(CodingQuestion(
            id=uuid.uuid4(), interview_id=target_id, position=n, title=q.title, description=q.description,
            difficulty=q.difficulty, starter_code=dict(q.starter_code or {}), tests=list(q.tests or []),
            checker=q.checker, time_limit=q.time_limit, source="hr",
        ))
        copied += 1
    return copied


@router.post("/interviews/{lg_id}/coding-test")
def send_coding_test(
    lg_id: UUID,
    body: CodingTestBody,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    user: User = Depends(_hiring),
):
    from app.api.hiring import CandidateIn, InviteRequest, _configured_frontend_base_url, invite_candidates
    from app.coding.api import _questions
    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration
    from app.services.url_config import build_invite_url

    lg = _own_lg(db, lg_id, user)
    link = _link_row(db, lg.id)
    role = ((lg.role or "").strip() or "Coding test")[:120]
    if link is None:
        interview = Interview(
            id=uuid.uuid4(),
            title=f"Coding test - {lg.candidate_name} ({role})"[:250],
            description="Coding round sent from Live Interview Guard",
            created_by=user.id,
            duration=body.duration_min + 15,
            status="active",
        )
        db.add(interview)
        db.flush()
        configuration = InterviewConfiguration(
            id=uuid.uuid4(), interview_id=interview.id, construct_from_answers=False,
            difficulty="medium", knowledge_expectation="intermediate", extra_config={},
        )
        db.add(configuration)
        link = LiveGuardCoding(lg_interview_id=lg.id, interview_id=interview.id)
        db.add(link)
        db.flush()
    else:
        interview = db.query(Interview).filter(Interview.id == link.interview_id).first()
        configuration = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == link.interview_id).first()
        if interview is None or configuration is None:
            raise HTTPException(409, "The coding test of this interview was deleted - delete the Live Guard interview link and try again")
        interview.duration = body.duration_min + 15

    if body.source_interview_id:
        _copy_problems(db, user, body.source_interview_id, interview.id)
    db.flush()
    bank = [q for q in _questions(db, interview.id) if q.tests]
    if body.question_mode != "ai_generate" and not bank:
        db.rollback()
        raise HTTPException(400, "Choose the interview to take the coding problems from, or choose 'AI creates problems'")
    if body.question_mode == "ai_pick" and len(bank) <= body.questions_count:
        mode = "fixed"  # nothing to choose from
    else:
        mode = body.question_mode

    languages = [l for l in body.languages if cs.known_language(l)] or list(cs.DEFAULT_LANGUAGES)
    extra = dict(configuration.extra_config or {})
    extra["coding_only"] = True
    # v121: the interviewer already sees the candidate in the live meeting (Live Guard has its own ID
    # check), so the lobby ID card step is OFF for this coding test unless the interviewer switches it on
    extra["features"] = {"id_verification": False, **(extra.get("features") or {})}
    extra["live_guard_id"] = str(lg.id)
    extra["job"] = {**(extra.get("job") or {}), "role": role}
    if body.transcript:
        extra["live_guard_transcript"] = body.transcript[-MAX_TRANSCRIPT:]
    extra["coding"] = {
        "enabled": True,
        "languages": languages,
        "duration_min": body.duration_min,
        "questions_count": body.questions_count,
        "auto_evaluate": True,
        "hidden_tests": True,
        "custom_input": True,
        "question_mode": mode,
        "block_paste": body.block_paste,
        "block_copy_question": body.block_copy_question,
        "require_fullscreen": body.require_fullscreen,
        "max_tab_leaves": body.max_tab_leaves,
    }
    configuration.extra_config = extra
    flag_modified(configuration, "extra_config")
    db.commit()

    result = invite_candidates(
        interview.id,
        InviteRequest(candidates=[CandidateIn(name=lg.candidate_name, email=lg.candidate_email)],
                      send_email=body.send_email, role=role),
        background_tasks,
        db,
        user,
    )
    db.refresh(configuration)
    record = ((configuration.extra_config or {}).get("invitations") or {}).get(lg.candidate_email.strip().lower()) or {}
    personal = build_invite_url(_configured_frontend_base_url(), record["code"]) if record.get("code") else result.get("link")
    return {
        "interview_id": str(interview.id),
        "link": personal,
        "invite_code": record.get("code"),
        "email_sent": bool(result.get("email_sent")),
        "link_warning": result.get("link_warning"),
        "mode": mode,
        "problems": len(bank),
    }


# =========================================================
# live status for the Live Guard screen
# =========================================================

def _candidate_session(db: Session, interview_id, email: str):
    from app.models.session import InterviewSession

    candidate = db.query(User).filter(func.lower(User.email) == (email or "").strip().lower()).first()
    if candidate is None:
        return None
    return (
        db.query(InterviewSession)
        .filter(InterviewSession.interview_id == interview_id, InterviewSession.candidate_id == candidate.id)
        .order_by(InterviewSession.started_at.desc().nullslast())
        .first()
    )


@router.get("/interviews/{lg_id}/coding-test")
def coding_test_status(lg_id: UUID, db: Session = Depends(get_db), user: User = Depends(_hiring)):
    from app.api.hiring import _configured_frontend_base_url
    from app.coding.api import _assignment, _remaining, _round, settings_for, summary_for_report
    from app.services.url_config import build_invite_url
    from app.models.interview_configuration import InterviewConfiguration

    lg = _own_lg(db, lg_id, user)
    link = _link_row(db, lg.id)
    if link is None:
        return {"exists": False}
    configuration = db.query(InterviewConfiguration).filter(InterviewConfiguration.interview_id == link.interview_id).first()
    record = (((configuration.extra_config or {}) if configuration else {}).get("invitations") or {}).get(
        lg.candidate_email.strip().lower()) or {}
    base = _configured_frontend_base_url()
    invite_link = build_invite_url(base, record["code"]) if record.get("code") else None
    session = _candidate_session(db, link.interview_id, lg.candidate_email)
    out = {
        "exists": True,
        "interview_id": str(link.interview_id),
        "link": invite_link,
        "settings": settings_for(db, link.interview_id),
        "state": "invited" if not record.get("opened_at") else "opened",
        "session_id": None,
    }
    if session is None:
        return out
    row = _round(db, session.id)
    out["session_id"] = str(session.id)
    out["report_url"] = f"{base}/dashboard/candidates/{session.id}"
    out["state"] = ("finished" if row and row.finished_at else "coding" if row and row.started_at else
                    "ended" if session.status == "terminated" else "in_lobby")
    out["remaining_s"] = _remaining(row) if row and not row.finished_at else None
    summary = summary_for_report(db, session.id, link.interview_id) or {}
    assignment = _assignment(db, session.id)
    drafts = (assignment.drafts or {}) if assignment else {}
    live = []
    for item in summary.get("questions") or []:
        draft = drafts.get(item["question_id"]) or {}
        best = item.get("best") or {}
        live.append({
            "title": item["title"],
            "difficulty": item["difficulty"],
            "why": item.get("why"),
            "language": cs.language_label(draft.get("language")) if draft.get("language") else item.get("language_label"),
            "code": draft.get("code") or best.get("code") or "",
            "saved_at": draft.get("at"),
            "attempts": item["attempts"],
            "passed": item["passed"],
            "total": item["total"],
            "score": item["score"],
            "status": item["status"],
            "tests": [{"n": t.get("n"), "hidden": t.get("hidden"), "verdict": t.get("verdict")}
                      for t in ((best.get("result") or {}).get("tests") or [])],
        })
    out["coding"] = {k: summary.get(k) for k in ("score", "status", "finish_reason", "time_used_s", "duration_min",
                                                 "runs", "integrity", "mode", "profile")}
    out["problems"] = live
    return out
