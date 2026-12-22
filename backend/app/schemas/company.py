"""v124 Phase 1: company request/response shapes."""

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas._recruit import clean_email, clean_url


class CompanyIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    logo_url: str | None = Field(None, max_length=500)
    email: str | None = Field(None, max_length=254)
    website: str | None = Field(None, max_length=300)
    industry: str | None = Field(None, max_length=120)
    description: str | None = Field(None, max_length=5000)
    location: str | None = Field(None, max_length=200)
    recruiter_name: str | None = Field(None, max_length=120)
    recruiter_email: str | None = Field(None, max_length=254)
    recruiter_phone: str | None = Field(None, max_length=40)

    @field_validator("name")
    @classmethod
    def _name(cls, v):
        v = (v or "").strip()
        if not v:
            raise ValueError("Company name is required.")
        return v

    @field_validator("email", "recruiter_email")
    @classmethod
    def _email(cls, v):
        return clean_email(v)

    @field_validator("website", "logo_url")
    @classmethod
    def _url(cls, v):
        return clean_url(v)


class CompanyUpdate(CompanyIn):
    name: str | None = Field(None, min_length=1, max_length=160)

    @field_validator("name")
    @classmethod
    def _name(cls, v):
        if v is None:
            return v
        v = v.strip()
        if not v:
            raise ValueError("Company name can't be empty.")
        return v


class CompanyOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    name: str
    logo_url: str | None = None
    email: str | None = None
    website: str | None = None
    industry: str | None = None
    description: str | None = None
    location: str | None = None
    recruiter_name: str | None = None
    recruiter_email: str | None = None
    recruiter_phone: str | None = None
    created_by: UUID
    archived_at: datetime | None = None
    created_at: datetime | None = None
    updated_at: datetime | None = None
    my_role: str | None = None
    jobs_count: int = 0
    open_jobs: int = 0
    candidates_count: int = 0


class MemberIn(BaseModel):
    email: str = Field(..., max_length=254)
    role: str = Field("recruiter", pattern="^(owner|recruiter|viewer)$")

    @field_validator("email")
    @classmethod
    def _email(cls, v):
        v = clean_email(v)
        if not v:
            raise ValueError("Enter the person's email.")
        return v


class MemberOut(BaseModel):
    user_id: UUID
    name: str | None = None
    email: str
    role: str
