"""v124 Phase 3: job applications (candidate x job).

Kept apart from the candidate profile because one candidate can apply to
many jobs. current_stage starts at "applied"; Phase 4 (dynamic pipeline)
moves it through the job's interview rounds.
"""

import uuid
from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, Integer, String, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base

# active = in the process | on_hold | needs_review = recruiter must decide
APPLICATION_STATUSES = ("active", "on_hold", "needs_review", "rejected", "withdrawn", "hired")
FINAL_DECISIONS = ("hired", "rejected", "withdrawn")


class Application(Base):
    __tablename__ = "applications"
    __table_args__ = (UniqueConstraint("candidate_id", "job_id", name="uq_application_candidate_job"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    candidate_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("candidates.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    job_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    company_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("companies.id", ondelete="CASCADE"), nullable=False, index=True,
    )
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="active", index=True)
    current_stage: Mapped[str] = mapped_column(String(120), nullable=False, default="applied")
    final_decision: Mapped[str | None] = mapped_column(String(20), nullable=True)
    match_score: Mapped[int | None] = mapped_column(Integer, nullable=True)
    match_details: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict)
    source: Mapped[str | None] = mapped_column(String(60), nullable=True)
    applied_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False,
    )
