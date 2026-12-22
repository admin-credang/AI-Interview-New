"""Candidate-lifecycle tables (new; created at startup, nothing existing is altered).

lc_clients          a company the recruiter hires for (notify switches, recruiter contact, prep kit)
lc_rounds           that company's interview rounds, in order (type + pass mark)
lc_candidates       one row per candidate; the full journey document lives in `data`
lc_notifications    every message sent to a candidate (email / WhatsApp / ...)
lc_settings         per-recruiter AI automation (autopilot) and reminder settings
lc_reminder_log     every reminder that was actually sent
lc_offers           OfferGen: drafted -> sent -> signed
lc_onboarding       OnboardBot: document checklist, welcome kit, day-1 plan
"""

import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, JSON, String, Text, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


def _now():
    return mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class LcClient(Base):
    __tablename__ = "lc_clients"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    industry: Mapped[str | None] = mapped_column(String(80), nullable=True)
    notify_whatsapp: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    notify_email: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    recruiter: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    prep: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = _now()


class LcRound(Base):
    __tablename__ = "lc_rounds"

    id: Mapped[str] = mapped_column(String(128), primary_key=True)
    client_id: Mapped[str] = mapped_column(String(64), ForeignKey("lc_clients.id", ondelete="CASCADE"), nullable=False, index=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    label: Mapped[str] = mapped_column(String(60), nullable=False)
    kind: Mapped[str] = mapped_column(String(20), nullable=False)
    pass_mark: Mapped[int | None] = mapped_column(Integer, nullable=True)
    remind: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    # an AI video round can point at an interview built in the existing AI Interview module
    interview_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)


class LcCandidate(Base):
    __tablename__ = "lc_candidates"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    client_id: Mapped[str] = mapped_column(String(64), ForeignKey("lc_clients.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True, index=True)  # candidate's login, if any
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    email: Mapped[str | None] = mapped_column(String(255), nullable=True, index=True)
    phone: Mapped[str | None] = mapped_column(String(32), nullable=True)
    role: Mapped[str] = mapped_column(String(120), nullable=False)
    stage_id: Mapped[str] = mapped_column(String(128), nullable=False, default="applied")
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="active")  # active | rejected | hired
    data: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    created_at: Mapped[datetime] = _now()
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)


class LcNotification(Base):
    __tablename__ = "lc_notifications"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    candidate_id: Mapped[str] = mapped_column(String(64), ForeignKey("lc_candidates.id", ondelete="CASCADE"), nullable=False, index=True)
    round: Mapped[str | None] = mapped_column(String(128), nullable=True)
    channels: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    subject: Mapped[str] = mapped_column(String(300), nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    manual: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    resent_from: Mapped[str | None] = mapped_column(String(64), nullable=True)
    delivery: Mapped[dict | None] = mapped_column(JSON, nullable=True)  # {"email": "sent", "whatsapp": "mock"}
    at: Mapped[datetime] = _now()


class LcSettings(Base):
    __tablename__ = "lc_settings"

    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    automation: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    reminder_settings: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)


class LcReminderLog(Base):
    __tablename__ = "lc_reminder_log"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    key: Mapped[str] = mapped_column(String(300), nullable=False, index=True)
    type: Mapped[str] = mapped_column(String(20), nullable=False)
    audience: Mapped[str] = mapped_column(String(12), nullable=False)
    candidate_id: Mapped[str] = mapped_column(String(64), nullable=False)
    round: Mapped[str | None] = mapped_column(String(128), nullable=True)
    title: Mapped[str] = mapped_column(String(300), nullable=False)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    channels: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    to: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    mode: Mapped[str] = mapped_column(String(10), nullable=False, default="auto")
    sent_at: Mapped[datetime] = _now()


class LcOffer(Base):
    __tablename__ = "lc_offers"

    candidate_id: Mapped[str] = mapped_column(String(64), ForeignKey("lc_candidates.id", ondelete="CASCADE"), primary_key=True)
    status: Mapped[str] = mapped_column(String(12), nullable=False, default="draft")  # draft | sent | signed | declined
    designation: Mapped[str | None] = mapped_column(String(120), nullable=True)
    ctc: Mapped[str | None] = mapped_column(String(60), nullable=True)
    joining_date: Mapped[str | None] = mapped_column(String(10), nullable=True)
    letter: Mapped[str | None] = mapped_column(Text, nullable=True)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    signed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    signed_name: Mapped[str | None] = mapped_column(String(120), nullable=True)


class LcOnboarding(Base):
    __tablename__ = "lc_onboarding"

    candidate_id: Mapped[str] = mapped_column(String(64), ForeignKey("lc_candidates.id", ondelete="CASCADE"), primary_key=True)
    checklist: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    welcome_kit: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    day_one_plan: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    complete: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    started_at: Mapped[datetime] = _now()
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


TABLES = (
    LcClient.__table__, LcRound.__table__, LcCandidate.__table__, LcNotification.__table__,
    LcSettings.__table__, LcReminderLog.__table__, LcOffer.__table__, LcOnboarding.__table__,
)
