"""v124 Phase 3: candidate request/response shapes."""

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas._recruit import clean_email, clean_skills, clean_url


class CandidateIn(BaseModel):
    company_id: UUID
    name: str = Field(..., min_length=1, max_length=160)
    email: str = Field(..., max_length=254)
    phone: str | None = Field(None, max_length=40)
    location: str | None = Field(None, max_length=200)
    linkedin_url: str | None = Field(None, max_length=300)
    current_title: str | None = Field(None, max_length=160)
    experience_years: float | None = Field(None, ge=0, le=60)
    skills: list[str] | str = Field(default_factory=list)
    education: list[dict] = Field(default_factory=list, max_length=20)
    summary: str | None = Field(None, max_length=5000)
    source: str | None = Field(None, max_length=60)
    job_id: UUID | None = None  # also create an application for this job

    @field_validator("name")
    @classmethod
    def _name(cls, v):
        v = (v or "").strip()
        if not v:
            raise ValueError("Candidate name is required.")
        return v

    @field_validator("email")
    @classmethod
    def _email(cls, v):
        v = clean_email(v)
        if not v:
            raise ValueError("Candidate email is required.")
        return v

    @field_validator("linkedin_url")
    @classmethod
    def _url(cls, v):
        return clean_url(v)

    @field_validator("skills", mode="before")
    @classmethod
    def _skills(cls, v):
        return clean_skills(v)


class CandidateUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=160)
    email: str | None = Field(None, max_length=254)
    phone: str | None = Field(None, max_length=40)
    location: str | None = Field(None, max_length=200)
    linkedin_url: str | None = Field(None, max_length=300)
    current_title: str | None = Field(None, max_length=160)
    experience_years: float | None = Field(None, ge=0, le=60)
    skills: list[str] | str | None = None
    education: list[dict] | None = Field(None, max_length=20)
    summary: str | None = Field(None, max_length=5000)
    source: str | None = Field(None, max_length=60)

    @field_validator("email")
    @classmethod
    def _email(cls, v):
        return clean_email(v)

    @field_validator("linkedin_url")
    @classmethod
    def _url(cls, v):
        return clean_url(v)

    @field_validator("skills", mode="before")
    @classmethod
    def _skills(cls, v):
        return None if v is None else clean_skills(v)


class CandidateOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    company_id: UUID
    company_name: str | None = None
    user_id: UUID | None = None
    name: str
    email: str
    phone: str | None = None
    location: str | None = None
    linkedin_url: str | None = None
    current_title: str | None = None
    experience_years: float | None = None
    skills: list = []
    education: list = []
    summary: str | None = None
    source: str | None = None
    resume_filename: str | None = None
    resume_size: int | None = None
    resume_parsed_by: str | None = None
    resume_uploaded_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None
    applications: list = []


class ActivityOut(BaseModel):
    id: UUID
    action: str
    message: str
    actor_kind: str
    actor_name: str | None = None
    application_id: UUID | None = None
    details: dict = {}
    created_at: datetime | None = None
