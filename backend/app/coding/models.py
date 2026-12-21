"""
v112: CODING ASSESSMENT tables (new - created at startup, nothing existing
is altered).

coding_questions    the interviewer's coding problems for ONE interview,
                    with sample (visible) and hidden test cases
coding_rounds       one row per candidate session: when the coding round
                    started / finished (the server keeps the time limit)
coding_submissions  every "Submit" of a candidate: code, language, verdict,
                    score, tests passed, and how much was pasted
"""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, JSON, Numeric, String, Text, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class CodingQuestion(Base):
    __tablename__ = "coding_questions"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    interview_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("interviews.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    difficulty: Mapped[str] = mapped_column(String(20), nullable=False, default="medium")
    # {"python": "def solve():\n ...", "java": "..."}
    starter_code: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    # [{"input": "2 3", "expected_output": "5", "hidden": false, "weight": 1}]
    tests: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    checker: Mapped[str] = mapped_column(String(20), nullable=False, default="trim")
    time_limit: Mapped[int] = mapped_column(Integer, nullable=False, default=2)
    # v115: "hr" = the interviewer's problem bank; "ai" = made by AI for ONE candidate
    source: Mapped[str | None] = mapped_column(String(20), nullable=True, default="hr")
    session_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False,
    )


class CodingRound(Base):
    __tablename__ = "coding_rounds"

    session_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True,
    )
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    deadline_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finish_reason: Mapped[str | None] = mapped_column(String(40), nullable=True)
    runs: Mapped[int] = mapped_column(Integer, nullable=False, default=0)


class CodingSubmission(Base):
    __tablename__ = "coding_submissions"

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sessions.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    question_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("coding_questions.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    language: Mapped[str] = mapped_column(String(20), nullable=False)
    code: Mapped[str] = mapped_column(Text, nullable=False)
    verdict: Mapped[str] = mapped_column(String(40), nullable=False, default="pending")
    score: Mapped[float] = mapped_column(Numeric(6, 2), nullable=False, default=0)
    passed: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    total: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # per-test verdicts (hidden tests: verdict only), compile error, timings
    result: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    auto: Mapped[int] = mapped_column(Integer, nullable=False, default=0)  # 1 = sent when the time ran out
    pastes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    paste_chars: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    seconds_spent: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    submitted_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class CodingAssignment(Base):
    """
    v115: which problems ONE candidate gets and why (chosen by AI from the
    candidate's interview answers), plus the server-side auto-saved code.
    One row per session -> the same attempt can never be started twice.
    """

    __tablename__ = "coding_assignments"

    session_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True,
    )
    mode: Mapped[str] = mapped_column(String(20), nullable=False, default="fixed")
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="preparing")  # preparing | ready | failed
    question_ids: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    reasons: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)   # question id -> why
    profile: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)   # level, skills seen in answers
    drafts: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)    # question id -> {language, code, at}
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False,
    )


TABLES = (CodingQuestion.__table__, CodingRound.__table__, CodingSubmission.__table__, CodingAssignment.__table__)

# v115: columns added to a table that already exists (Postgres)
ALTERS = (
    "ALTER TABLE coding_questions ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'hr'",
    "ALTER TABLE coding_questions ADD COLUMN IF NOT EXISTS session_id UUID",
)
