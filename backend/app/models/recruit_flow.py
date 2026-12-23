"""v125: recruitment pipeline (Phases 4-9) - new tables only.

  pipeline_stages        company default stages (job_id NULL) or a job's own stages
  stage_moves            every stage change of an application (history / audit)
  ai_suggestions         AI proposals a recruiter must approve (never auto-reject / auto-offer)
  interview_schedules    AI interview invitations + scheduled live rounds + feedback
  recruit_notifications  in-app notifications (recruiters and candidates) + e-mail status
  offers                 offer letters with approval -> send -> candidate accept / decline
  onboarding_tasks       joining checklist the hiring team completes
"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import (JSON, Boolean, DateTime, ForeignKey, Integer, LargeBinary, String, Text,
                        UniqueConstraint, func)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, deferred, mapped_column

from app.models.base import Base


def _now():
    return datetime.now(timezone.utc)


def _uuid_pk():
    return mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)


def _fk(table, nullable=False, ondelete="CASCADE"):
    return mapped_column(UUID(as_uuid=True), ForeignKey(f"{table}.id", ondelete=ondelete), nullable=nullable, index=True)


STAGE_KINDS = ("applied", "screening", "ai_interview", "interview", "assignment", "offer", "onboarding", "hired", "rejected", "other")
STAGE_ACTIONS = ("none", "send_ai_interview", "schedule_interview", "send_assignment", "send_email", "create_offer")


class PipelineStage(Base):
    __tablename__ = "pipeline_stages"
    __table_args__ = (UniqueConstraint("company_id", "job_id", "key", name="uq_pipeline_stage_key"),)

    id: Mapped[uuid.UUID] = _uuid_pk()
    company_id: Mapped[uuid.UUID] = _fk("companies")
    job_id: Mapped[uuid.UUID | None] = _fk("jobs", nullable=True)
    key: Mapped[str] = mapped_column(String(60), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    kind: Mapped[str] = mapped_column(String(20), nullable=False, default="other")
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    color: Mapped[str | None] = mapped_column(String(20), nullable=True)
    # {"action", "interview_id", "require_approval", "pass_score", "notify_candidate",
    #  "email_subject", "email_body", "auto_advance_score"}
    automation: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class StageMove(Base):
    __tablename__ = "stage_moves"

    id: Mapped[uuid.UUID] = _uuid_pk()
    application_id: Mapped[uuid.UUID] = _fk("applications")
    company_id: Mapped[uuid.UUID] = _fk("companies")
    from_stage: Mapped[str | None] = mapped_column(String(60), nullable=True)
    to_stage: Mapped[str] = mapped_column(String(60), nullable=False)
    actor_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    actor_kind: Mapped[str] = mapped_column(String(20), nullable=False, default="recruiter")
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False, index=True)


SUGGESTION_KINDS = ("advance", "reject", "review", "send_ai_interview", "schedule_interview", "create_offer")


class AISuggestion(Base):
    __tablename__ = "ai_suggestions"

    id: Mapped[uuid.UUID] = _uuid_pk()
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    kind: Mapped[str] = mapped_column(String(30), nullable=False)
    source: Mapped[str] = mapped_column(String(30), nullable=False, default="screening")
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False, default="")
    payload: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="pending", index=True)  # pending|approved|dismissed
    decided_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)


SCHEDULE_KINDS = ("ai_interview", "technical", "hr", "coding", "managerial", "other")
SCHEDULE_MODES = ("ai", "google_meet", "zoom", "teams", "phone", "in_person")
SCHEDULE_STATUSES = ("invited", "scheduled", "in_progress", "completed", "cancelled", "no_show")


class InterviewSchedule(Base):
    __tablename__ = "interview_schedules"

    id: Mapped[uuid.UUID] = _uuid_pk()
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    stage_key: Mapped[str | None] = mapped_column(String(60), nullable=True)
    kind: Mapped[str] = mapped_column(String(20), nullable=False, default="technical")
    mode: Mapped[str] = mapped_column(String(20), nullable=False, default="google_meet")
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    start_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, index=True)
    duration_min: Mapped[int] = mapped_column(Integer, nullable=False, default=45)
    meeting_link: Mapped[str | None] = mapped_column(String(500), nullable=True)
    location: Mapped[str | None] = mapped_column(String(300), nullable=True)
    calendar_event_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    interviewers: Mapped[list] = mapped_column(JSON, nullable=False, default=list)  # e-mails
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="scheduled", index=True)
    # what runs this round here: the AI interview (kind "ai_interview") or, for a live round, its Live Guard interview
    interview_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    invite_code: Mapped[str | None] = mapped_column(String(120), nullable=True)
    session_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    ai_score: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # feedback
    rating: Mapped[int | None] = mapped_column(Integer, nullable=True)
    recommendation: Mapped[str | None] = mapped_column(String(20), nullable=True)
    feedback: Mapped[str | None] = mapped_column(Text, nullable=True)
    feedback_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    reminder_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now, nullable=False)


class RecruitNotification(Base):
    __tablename__ = "recruit_notifications"

    id: Mapped[uuid.UUID] = _uuid_pk()
    company_id: Mapped[uuid.UUID | None] = _fk("companies", nullable=True)
    user_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True, index=True)  # recruiter
    candidate_id: Mapped[uuid.UUID | None] = _fk("candidates", nullable=True)  # e-mail sent to a candidate
    kind: Mapped[str] = mapped_column(String(40), nullable=False, default="info")
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False, default="")
    link: Mapped[str | None] = mapped_column(String(500), nullable=True)
    email_status: Mapped[str | None] = mapped_column(String(200), nullable=True)
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False, index=True)


OFFER_STATUSES = ("draft", "pending_approval", "approved", "sent", "accepted", "declined", "withdrawn", "expired")


class Offer(Base):
    __tablename__ = "offers"

    id: Mapped[uuid.UUID] = _uuid_pk()
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    candidate_id: Mapped[uuid.UUID] = _fk("candidates")
    job_title: Mapped[str] = mapped_column(String(200), nullable=False)
    salary: Mapped[int | None] = mapped_column(Integer, nullable=True)
    currency: Mapped[str] = mapped_column(String(10), nullable=False, default="INR")
    joining_date: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    location: Mapped[str | None] = mapped_column(String(200), nullable=True)
    letter: Mapped[str] = mapped_column(Text, nullable=False, default="")
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="draft", index=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    approved_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    responded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    response_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now, nullable=False)


TASK_KINDS = ("upload", "form", "acknowledge")
TASK_STATUSES = ("pending", "submitted", "approved", "rejected")


class OnboardingTask(Base):
    __tablename__ = "onboarding_tasks"

    id: Mapped[uuid.UUID] = _uuid_pk()
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    candidate_id: Mapped[uuid.UUID] = _fk("candidates")
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    kind: Mapped[str] = mapped_column(String(20), nullable=False, default="upload")
    required: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    due_date: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="pending")
    response: Mapped[str | None] = mapped_column(Text, nullable=True)
    file_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    file_type: Mapped[str | None] = mapped_column(String(120), nullable=True)
    file_size: Mapped[int | None] = mapped_column(Integer, nullable=True)
    file_data: Mapped[bytes | None] = deferred(mapped_column(LargeBinary, nullable=True))
    review_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    reviewed_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)


ALL_MODELS = (PipelineStage, StageMove, AISuggestion, InterviewSchedule, RecruitNotification, Offer, OnboardingTask)
