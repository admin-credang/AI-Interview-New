"""TalentFlow recruitment (ATS): one place for its routers, URL prefixes and tables.

Canonical recruitment backend: /api/companies, /api/jobs, /api/candidates,
/api/applications, /api/pipeline ... The older /lifecycle API stays mounted only
so existing records remain readable until they are imported
(POST /api/recruit-import). /talentflow is NOT mounted: it was a prototype, and
its table is only read by the import.
"""

from __future__ import annotations

from fastapi import FastAPI

# Paths that keep their "/api" (main.py strips it from every other route).
API_PREFIXES = (
    "/api/companies", "/api/jobs", "/api/candidates", "/api/applications",
    "/api/pipeline", "/api/ai-inbox", "/api/schedules",
    "/api/offers", "/api/onboarding", "/api/reminders", "/api/assignments",
    "/api/round-feedback", "/api/recruit-notifications", "/api/recruit-reports",
    "/api/recruit-settings", "/api/recruit-import",
    "/api/aptitude", "/api/aptitude-test", "/api/cron",
)


def is_recruitment_path(path: str) -> bool:
    return any(path == p or path.startswith(p + "/") for p in API_PREFIXES)


def tables() -> list:
    """Every recruitment table, parents before children."""
    from app.models.application import Application
    from app.models.aptitude import AptitudeAttempt, AptitudeTest
    from app.models.candidate import Candidate, CandidateActivity
    from app.models.company import Company, CompanyMember
    from app.models.email_verification import EmailVerification
    from app.models.job import Job
    from app.models.recruit_extra import (ApplicationRound, AssignmentTask, RecruitSettings, ReminderLog, RoundFeedback)
    from app.models.recruit_flow import ALL_MODELS

    models = (Company, CompanyMember, Job, Candidate, Application, CandidateActivity, *ALL_MODELS,
              RecruitSettings, ApplicationRound, AssignmentTask, RoundFeedback, ReminderLog, EmailVerification,
              AptitudeTest, AptitudeAttempt)
    return [m.__table__ for m in models]


def create_tables(engine) -> None:
    """Additive and safe to repeat: only creates tables that don't exist yet."""
    for table in tables():
        table.create(bind=engine, checkfirst=True)


def register_recruitment(app: FastAPI) -> None:
    from app.api import applications, aptitude, candidates, companies, jobs, pipeline, recruit_extra, recruit_import
    from app.api import recruit_ops as ops

    for router in (
        companies.router, jobs.router, candidates.router, applications.router, pipeline.router, pipeline.ai_router,
        recruit_extra.router, recruit_import.router, ops.schedules_router, ops.notifications_router,
        ops.offers_router, ops.onboarding_router, ops.reports_router, aptitude.router,
    ):
        app.include_router(router)
