"""v124 Phase 3: application request/response shapes."""

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.models.application import APPLICATION_STATUSES, FINAL_DECISIONS


class ApplicationIn(BaseModel):
    candidate_id: UUID
    job_id: UUID
    source: str | None = Field(None, max_length=60)


class ApplicationUpdate(BaseModel):
    status: str | None = None
    current_stage: str | None = Field(None, min_length=1, max_length=120)
    final_decision: str | None = None
    note: str | None = Field(None, max_length=1000)

    @field_validator("status")
    @classmethod
    def _status(cls, v):
        if v is not None and v not in APPLICATION_STATUSES:
            raise ValueError(f"Status must be one of: {', '.join(APPLICATION_STATUSES)}.")
        return v

    @field_validator("final_decision")
    @classmethod
    def _decision(cls, v):
        if v is not None and v not in FINAL_DECISIONS:
            raise ValueError(f"Decision must be one of: {', '.join(FINAL_DECISIONS)}.")
        return v


class ApplicationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    candidate_id: UUID
    candidate_name: str | None = None
    candidate_email: str | None = None
    job_id: UUID
    job_title: str | None = None
    company_id: UUID
    status: str
    current_stage: str
    final_decision: str | None = None
    match_score: int | None = None
    match_details: dict = {}
    source: str | None = None
    applied_at: datetime | None = None
    updated_at: datetime | None = None
