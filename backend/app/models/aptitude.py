"""Aptitude test: one test per job, one row per time it is sent to a candidate.

Candidates never sign in. The link carries the attempt id and a signature made
with the server's secret key (app/services/aptitude.py), so nothing here is a
usable link by itself.
"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import JSON, Boolean, DateTime, ForeignKey, Integer, String, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


def _now():
    return datetime.now(timezone.utc)


def _fk(table, **kw):
    return mapped_column(UUID(as_uuid=True), ForeignKey(f"{table}.id", ondelete="CASCADE"), nullable=False, index=True, **kw)


ATTEMPT_STATUSES = ("sent", "started", "submitted", "expired", "cancelled")


class AptitudeTest(Base):
    __tablename__ = "aptitude_tests"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = _fk("companies")
    job_id: Mapped[uuid.UUID] = _fk("jobs", unique=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    duration_min: Mapped[int] = mapped_column(Integer, nullable=False, default=30)
    pass_mark: Mapped[int] = mapped_column(Integer, nullable=False, default=60)
    link_days: Mapped[int] = mapped_column(Integer, nullable=False, default=7)
    # [{id, category, text, options: [..], answer: index, explanation, source: "hr"|"ai", checked}]
    questions: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    updated_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, onupdate=_now, server_default=func.now(), nullable=False)


class AptitudeAttempt(Base):
    __tablename__ = "aptitude_attempts"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    company_id: Mapped[uuid.UUID] = _fk("companies")
    application_id: Mapped[uuid.UUID] = _fk("applications")
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="sent", index=True)
    # copied when sent: later edits to the test never change a test already sent
    questions: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    duration_min: Mapped[int] = mapped_column(Integer, nullable=False)
    pass_mark: Mapped[int] = mapped_column(Integer, nullable=False)
    answers: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)  # {question id: option index}
    score: Mapped[int | None] = mapped_column(Integer, nullable=True)  # percent
    correct: Mapped[int | None] = mapped_column(Integer, nullable=True)
    timed_out: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    sent_by: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)
    sent_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_now, server_default=func.now(), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    deadline_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    submitted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
