import uuid
from datetime import datetime

from sqlalchemy import (
    DateTime,
    ForeignKey,
    Integer,
    JSON,
    LargeBinary,
    String,
    func,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class IdentityVerification(Base):
    """
    ID card check the candidate does in the lobby, BEFORE the interview
    session exists. It is linked to the session when the session is
    created (session_id).

    NEW table - created automatically at startup (see main.py), so no
    existing table is altered.

    status:
        verified  - ID card and live photo match
        review    - could not be decided automatically, interviewer checks
        mismatch  - face or name on the card does not match
        failed    - not an ID card / no face in the live photo
    """

    __tablename__ = "identity_verifications"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        primary_key=True,
        default=uuid.uuid4,
    )

    interview_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("interviews.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )

    candidate_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )

    session_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("sessions.id", ondelete="SET NULL"),
        nullable=True,
        index=True,
    )

    status: Mapped[str] = mapped_column(
        String(20),
        nullable=False,
        default="review",
    )

    # how many times the candidate submitted photos for this interview
    attempts: Mapped[int] = mapped_column(
        Integer,
        nullable=False,
        default=1,
    )

    # what the check found (document type, name on card, face match ...)
    result: Mapped[dict | None] = mapped_column(
        JSON,
        nullable=True,
    )

    # small JPEG photos, shown to the interviewer only
    id_image: Mapped[bytes | None] = mapped_column(
        LargeBinary,
        nullable=True,
    )

    selfie_image: Mapped[bytes | None] = mapped_column(
        LargeBinary,
        nullable=True,
    )

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
    )

    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )
