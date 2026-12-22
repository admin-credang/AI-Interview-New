"""Proof that a password account really owns its e-mail address.

Recruiters add candidates by e-mail address. Registration does not check that
the person owns the address they typed, so the portal must not hand over an
application, offer or onboarding file on a matching address alone.
A separate table keeps the shared `users` table unchanged.
"""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class EmailVerification(Base):
    __tablename__ = "recruit_email_verifications"

    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True,
    )
    email: Mapped[str] = mapped_column(String(255), nullable=False)
    requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
