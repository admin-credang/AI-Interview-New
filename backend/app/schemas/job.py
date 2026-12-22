"""v124 Phase 2: job request/response shapes."""

import re
from datetime import date, datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.models.job import EMPLOYMENT_TYPES, JOB_STATUSES
from app.schemas._recruit import clean_skills


def _years(text: str | None):
    """'2-4 Years' -> (2, 4), '3+ years' -> (3, None), 'Fresher' -> (0, 1)."""
    if not text:
        return None, None
    t = text.lower()
    if "fresher" in t:
        return 0, 1
    nums = [int(n) for n in re.findall(r"\d+", t)][:2]
    if len(nums) == 2:
        return min(nums), max(nums)
    if len(nums) == 1:
        return nums[0], (None if "+" in t else nums[0])
    return None, None


class JobIn(BaseModel):
    company_id: UUID
    title: str = Field(..., min_length=1, max_length=160)
    department: str | None = Field(None, max_length=120)
    description: str | None = Field(None, max_length=20000)
    experience_required: str | None = Field(None, max_length=60)
    employment_type: str | None = Field("Full Time", max_length=40)
    location: str | None = Field(None, max_length=200)
    required_skills: list[str] | str = Field(default_factory=list)
    open_positions: int = Field(1, ge=1, le=10000)
    salary_min: int | None = Field(None, ge=0)
    salary_max: int | None = Field(None, ge=0)
    salary_currency: str | None = Field("INR", max_length=8)
    status: str = Field("draft")
    deadline: date | None = None

    @field_validator("title")
    @classmethod
    def _title(cls, v):
        v = (v or "").strip()
        if not v:
            raise ValueError("Job title is required.")
        return v

    @field_validator("required_skills", mode="before")
    @classmethod
    def _skills(cls, v):
        return clean_skills(v)

    @field_validator("employment_type")
    @classmethod
    def _etype(cls, v):
        if v and v not in EMPLOYMENT_TYPES:
            raise ValueError(f"Employment type must be one of: {', '.join(EMPLOYMENT_TYPES)}.")
        return v

    @field_validator("status")
    @classmethod
    def _status(cls, v):
        if v not in JOB_STATUSES:
            raise ValueError(f"Status must be one of: {', '.join(JOB_STATUSES)}.")
        return v

    @model_validator(mode="after")
    def _salary(self):
        if self.salary_min is not None and self.salary_max is not None and self.salary_min > self.salary_max:
            raise ValueError("Minimum salary can't be more than the maximum.")
        return self

    def years(self):
        return _years(self.experience_required)


class JobUpdate(BaseModel):
    title: str | None = Field(None, min_length=1, max_length=160)
    department: str | None = Field(None, max_length=120)
    description: str | None = Field(None, max_length=20000)
    experience_required: str | None = Field(None, max_length=60)
    employment_type: str | None = Field(None, max_length=40)
    location: str | None = Field(None, max_length=200)
    required_skills: list[str] | str | None = None
    open_positions: int | None = Field(None, ge=1, le=10000)
    salary_min: int | None = Field(None, ge=0)
    salary_max: int | None = Field(None, ge=0)
    salary_currency: str | None = Field(None, max_length=8)
    status: str | None = None
    deadline: date | None = None

    @field_validator("required_skills", mode="before")
    @classmethod
    def _skills(cls, v):
        return None if v is None else clean_skills(v)

    @field_validator("employment_type")
    @classmethod
    def _etype(cls, v):
        if v and v not in EMPLOYMENT_TYPES:
            raise ValueError(f"Employment type must be one of: {', '.join(EMPLOYMENT_TYPES)}.")
        return v

    @field_validator("status")
    @classmethod
    def _status(cls, v):
        if v is not None and v not in JOB_STATUSES:
            raise ValueError(f"Status must be one of: {', '.join(JOB_STATUSES)}.")
        return v


class JobOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    company_id: UUID
    company_name: str | None = None
    title: str
    department: str | None = None
    description: str | None = None
    experience_required: str | None = None
    experience_min: int | None = None
    experience_max: int | None = None
    employment_type: str | None = None
    location: str | None = None
    required_skills: list = []
    open_positions: int = 1
    salary_min: int | None = None
    salary_max: int | None = None
    salary_currency: str | None = None
    status: str
    deadline: date | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None
    applications_count: int = 0
