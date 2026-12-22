"""v127: the TalentFlow walkthrough features that v125 didn't have yet (new tables only).

  recruit_settings     per company: AI Autopilot, e-mail on/off, careers page, reminders,
                       interview preparation kit, welcome kit / Day-1 plan
  application_rounds   an extra round added for ONE candidate (pipelineFor "addedRounds")
  assignment_tasks     take-home assignments: brief + deadline -> candidate submits -> review
  round_feedback       structured feedback (strengths, weaknesses, improvements, study topics,
                       next-round tips) built from interviewer hints, optionally shared
  reminder_log         what was sent for each pending action (repeat / max count)
"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, LargeBinary, String, Text, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, deferred, mapped_column

from app.models.base import Base


def _now():
    return datetime.now(timezone.utc)


def _fk(table, nullable=False):
    return mapped_column(UUID(as_uuid=True), ForeignKey(f"{table}.id", ondelete="CASCADE"), nullable=nullable, index=True)


class RecruitSettings(Base):
    __tablename__ = "recruit_settings"

    company_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), primary_key=True)
    data: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now, nullable=False)


class ApplicationRound(Base):
    __tablename__ = "application_rounds"
    __table_args__ = (UniqueConstraint("application_id", "key", name="uq_application_round_key"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    application_id: Mapped[uuid.UUID] = _fk("applications")
    company_id: Mapped[uuid.UUID] = _fk("companies")
    key: Mapped[str] = mapped_column(String(60), nullable=False)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    kind: Mapped[str] = mapped_column(String(20), nullable=False, default="interview")
    after_key: Mapped[str] = mapped_column(String(60), nullable=False)
    automation: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)


ASSIGNMENT_STATUSES = ("sent", "submitted", "reviewed", "cancelled")


class AssignmentTask(Base):
    __tablename__ = "assignment_tasks"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    stage_key: Mapped[str | None] = mapped_column(String(60), nullable=True)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    brief: Mapped[str] = mapped_column(Text, nullable=False, default="")
    due_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="sent", index=True)
    submission_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    submission_link: Mapped[str | None] = mapped_column(String(500), nullable=True)
    file_name: Mapped[str | None] = mapped_column(String(255), nullable=True)
    file_type: Mapped[str | None] = mapped_column(String(120), nullable=True)
    file_size: Mapped[int | None] = mapped_column(Integer, nullable=True)
    file_data: Mapped[bytes | None] = deferred(mapped_column(LargeBinary, nullable=True))
    score: Mapped[int | None] = mapped_column(Integer, nullable=True)
    review_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    reviewed_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, nullable=False)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class RoundFeedback(Base):
    __tablename__ = "round_feedback"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    schedule_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True, index=True)
    assignment_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True, index=True)
    round_name: Mapped[str] = mapped_column(String(200), nullable=False)
    hints: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    feedback: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    shared_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)


class ReminderLog(Base):
    __tablename__ = "reminder_log"

    key: Mapped[str] = mapped_column(String(300), primary_key=True)
    company_id: Mapped[uuid.UUID] = _fk("companies")
    count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


EXTRA_MODELS = (RecruitSettings, ApplicationRound, AssignmentTask, RoundFeedback, ReminderLog)
