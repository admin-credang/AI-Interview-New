import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, JSON, String, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class InterviewRecording(Base):
    """
    v107: full interview video recording.

    One row = one continuous recording ("segment") of a session. A page
    refresh in the middle of an interview starts a NEW segment, so a session
    can have more than one. The video itself is NOT in the database: it is
    stored as numbered chunks (10 s each) in private storage (Supabase
    Storage or a local folder, see app/services/recording_storage.py).

    NEW table - created automatically at startup (main.py).

    status:
        recording   - chunks are arriving
        paused      - the interviewer paused the recording
        complete    - finished and every chunk arrived
        incomplete  - finished but some chunks are missing
        interrupted - (computed) no new chunk for a while and never finished
                      (browser closed / network lost)
    """

    __tablename__ = "interview_recordings"

    id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), primary_key=True, default=uuid.uuid4
    )
    session_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("sessions.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    segment: Mapped[str] = mapped_column(String(40), nullable=False)
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="recording")
    storage: Mapped[str] = mapped_column(String(20), nullable=False, default="local")
    mime: Mapped[str] = mapped_column(String(80), nullable=False, default="video/webm")
    audio: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    chunks: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    last_seq: Mapped[int | None] = mapped_column(Integer, nullable=True)
    bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    timeline: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
