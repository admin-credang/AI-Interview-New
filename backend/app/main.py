
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlalchemy.exc import TimeoutError as _PoolTimeout
from app.api.interview_speech import router as interview_speech_router
from app.api.interview_transcription import router as interview_transcription_router
from app.database import engine
from app.config import settings
from app.services.url_config import is_vercel_deployment

# =========================================================
# AUTH
# =========================================================

from app.api.auth.auth import router as auth_router
from app.api.auth.google_auth import router as google_auth_router
from app.api.google_oauth import router as gmail_oauth_router
from app.api.google_signin import router as google_signin_router

# =========================================================
# DASHBOARD
# =========================================================

from app import dashboard

# =========================================================
# INTERVIEW
# =========================================================

from app.api.interviews import router as interview_router
from app.api.interview_configurations import (
    router as interview_configuration_router,
)

# =========================================================
# API MODULES
# =========================================================

from app.api import (
    answers,
    questions,
    reports,
    dialogflow_webhook,
)

# =========================================================
# INTERVIEW MONITORING
# =========================================================

from app.api.interview_monitoring import (
    router as interview_monitoring_router,
)

# =========================================================
# HIRING
# =========================================================

from app.api.hiring import router as hiring_router
from app.api.company_intro import router as company_intro_router
from app.api.candidate_resume import router as candidate_resume_router

from app.models.session_review import SessionReview
from app.models.identity_verification import IdentityVerification
from dotenv import load_dotenv
load_dotenv()

# =========================================================
# DATABASE COMPATIBILITY
# =========================================================

def initialize_database_compatibility():
    """Apply compatibility changes to an existing database."""

    try:
        SessionReview.__table__.create(
            bind=engine,
            checkfirst=True,
        )
    except Exception as exc:
        print(f"SessionReview table setup skipped: {exc}")

    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "ALTER TABLE session_reviews "
                    "ADD COLUMN IF NOT EXISTS gaze_metrics JSON"
                )
            )
    except Exception as exc:
        print(f"gaze_metrics setup skipped: {exc}")

    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "ALTER TABLE session_reviews "
                    "ADD COLUMN IF NOT EXISTS liveness JSON"
                )
            )
    except Exception as exc:
        print(f"liveness setup skipped: {exc}")

    for column in ("evidence", "voice_answers", "ai_text_check", "hr_control"):
        try:
            with engine.begin() as connection:
                connection.execute(
                    text(
                        "ALTER TABLE session_reviews "
                        f"ADD COLUMN IF NOT EXISTS {column} JSON"
                    )
                )
        except Exception as exc:
            print(f"{column} setup skipped: {exc}")

    # v107: full interview video recording (new table)
    try:
        from app.models.interview_recording import InterviewRecording

        InterviewRecording.__table__.create(bind=engine, checkfirst=True)
    except Exception as exc:
        print(f"InterviewRecording table setup skipped: {exc}")

    # v118: full answers from the interview video (new table)
    try:
        from app.services.full_transcript import TABLES as TRANSCRIPT_TABLES

        for table in TRANSCRIPT_TABLES:
            table.create(bind=engine, checkfirst=True)
    except Exception as exc:
        print(f"Full transcript table setup skipped: {exc}")

    # v112: coding assessment (new tables)
    try:
        from app.coding.models import TABLES as CODING_TABLES

        for table in CODING_TABLES:
            table.create(bind=engine, checkfirst=True)
        if engine.dialect.name == "postgresql":
            from app.coding.models import ALTERS as CODING_ALTERS

            with engine.begin() as connection:
                for statement in CODING_ALTERS:
                    connection.execute(text(statement))
    except Exception as exc:
        print(f"Coding tables setup skipped: {exc}")

    # ID card verification (new table, nothing existing is altered)
    try:
        IdentityVerification.__table__.create(
            bind=engine,
            checkfirst=True,
        )
    except Exception as exc:
        print(f"IdentityVerification table setup skipped: {exc}")

    gmail_statements = [
        """
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS gmail_email VARCHAR(255)
        """,
        """
        ALTER TABLE users
        ADD COLUMN IF NOT EXISTS gmail_refresh_token_enc TEXT
        """,
    ]

    for statement in gmail_statements:
        try:
            with engine.begin() as connection:
                connection.execute(text(statement))
        except Exception as exc:
            print(f"Gmail column setup skipped: {exc}")

    index_statements = [
        """
        CREATE INDEX IF NOT EXISTS ix_interviews_created_by
        ON interviews (created_by)
        """,
        """
        CREATE INDEX IF NOT EXISTS ix_sessions_candidate_id
        ON sessions (candidate_id)
        """,
        """
        CREATE INDEX IF NOT EXISTS ix_sessions_interview_id
        ON sessions (interview_id)
        """,
        """
        CREATE INDEX IF NOT EXISTS ix_reports_session_id
        ON reports (session_id)
        """,
        """
        CREATE INDEX IF NOT EXISTS ix_questions_session_id
        ON questions (session_id)
        """,
        """
        CREATE INDEX IF NOT EXISTS ix_answers_session_id
        ON answers (session_id)
        """,
    ]

    for statement in index_statements:
        try:
            with engine.begin() as connection:
                connection.execute(text(statement))
        except Exception as exc:
            print(f"Index setup skipped: {exc}")


# =========================================================
# APPLICATION LIFESPAN
# =========================================================

def wait_for_database(tries: int = 5, pause_s: float = 2.0) -> bool:
    """Allow the local server to start when the database is temporarily unavailable."""
    import time as _time

    for attempt in range(1, tries + 1):
        try:
            with engine.connect() as connection:
                connection.execute(text("SELECT 1"))
            return True
        except Exception as exc:  # noqa: BLE001
            print(
                f"Database not reachable yet (try {attempt}/{tries}): "
                f"{str(exc).splitlines()[0]}"
            )
            engine.dispose()
            if attempt < tries:
                _time.sleep(pause_s)
    print(
        "Database still not reachable - the server starts anyway "
        "and reconnects on the first request."
    )
    return False


@asynccontextmanager
async def lifespan(app: FastAPI):
    if wait_for_database():
        initialize_database_compatibility()
    # v117: a wrong OPENAI_EVALUATION_MODEL made every answer check fail (NotFoundError)
    try:
        from app.services.model_check import check_models_in_background

        check_models_in_background()
    except Exception as exc:  # noqa: BLE001
        print(f"OpenAI model check skipped: {exc}")
    yield


# =========================================================
# FASTAPI APPLICATION
# =========================================================

app = FastAPI(
    title="AI Interview Agent API",
    version="1.0.0",
    lifespan=lifespan,
)


# =========================================================
# CORS CONFIGURATION
# =========================================================

frontend_url = (
    getattr(settings, "frontend_base_url", "") or ""
).strip().rstrip("/")

configured_origins = (
    getattr(settings, "cors_origins", "") or ""
)

allowed_origins = []

if frontend_url:
    allowed_origins.append(frontend_url)

allowed_origins.extend(
    origin.strip().rstrip("/")
    for origin in configured_origins.split(",")
    if origin.strip()
)

# Vite's default local development origins are allowed only outside Vercel.
if not is_vercel_deployment():
    allowed_origins.extend(
        [
            "http://localhost:5173",
            "http://127.0.0.1:5173",
            "https://localhost:5173",
            "https://127.0.0.1:5173",
            "https://10.13.212.48:5173",
            "http://10.13.212.48:5173",
        ]
    )

# Remove duplicate origins
allowed_origins = list(dict.fromkeys(allowed_origins))

print("CORS allowed origins:", allowed_origins)

# v108: say where interview videos go, so a missing video is easy to explain
try:
    from app.services.recording_storage import get_storage as _rec_storage

    _st = _rec_storage()
    print("Interview video recording storage:",
          f"Supabase bucket '{_st.bucket}'" if _st.name == "supabase" else f"local folder {_st.root}")
except Exception as _exc:  # noqa: BLE001
    print(f"Interview video recording storage not ready: {_exc}")

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    # v112: the CodePad reads Retry-After ("wait a moment") and downloads read the file name
    expose_headers=["Retry-After", "Content-Disposition"],
)


# =========================================================
# API PREFIX MIDDLEWARE
# Supports /api/health and /api/auth/login
# =========================================================

# =========================================================
# v96: DATABASE CONNECTION DROPPED
# "server closed the connection unexpectedly" -> the broken connection
# is thrown away by the pool and the browser gets a clean 503 (with
# CORS headers) that it retries once automatically, instead of a crash.
# =========================================================

import time as _time

_DB_RESET = {"at": 0.0, "logged": 0.0, "busy_logged": 0.0}


@app.exception_handler(_PoolTimeout)
async def database_pool_full(request: Request, exc: _PoolTimeout):
    """v114: every database connection of the app is in use - ask the browser to retry."""
    now = _time.monotonic()
    if now - _DB_RESET["busy_logged"] > 10:
        _DB_RESET["busy_logged"] = now
        print(f"DATABASE BUSY ({request.method} {request.url.path}): all pool connections are in use. "
              "Use the Supabase transaction pooler (port 6543) or raise DB_POOL_SIZE.")
    return JSONResponse(
        status_code=503,
        content={"detail": "The server is busy. Please try again.", "code": "db_busy"},
        headers={"Retry-After": "2"},
    )


@app.exception_handler(OperationalError)
async def database_connection_lost(request: Request, exc: OperationalError):
    from app.database import engine as _engine, is_db_disconnect

    if not is_db_disconnect(exc):
        raise exc
    # v114: reset the pool at most once every 20 s. Disposing it on EVERY
    # error also killed the connections other requests were using, so one
    # dropped connection turned into a storm of 503s (answers not saved).
    # pool_pre_ping already throws away a single broken connection.
    now = _time.monotonic()
    if now - _DB_RESET["at"] > 20:
        _DB_RESET["at"] = now
        try:
            _engine.dispose()
        except Exception:  # noqa: BLE001
            pass
    reason = " ".join(str(getattr(exc, "orig", exc) or exc).split())[:220]
    if now - _DB_RESET["logged"] > 10:
        _DB_RESET["logged"] = now
        print(f"DATABASE ERROR reason: {reason}")
    text = str(getattr(exc, "orig", exc) or exc).lower()
    offline = any(s in text for s in (
        "could not translate host name", "name or service not known",
        "temporary failure in name resolution", "no such host is known",
        "nodename nor servname", "network is unreachable", "no route to host",
    ))
    if offline:
        # v107: one clear line instead of a long traceback
        print(f"DATABASE UNREACHABLE ({request.method} {request.url.path}): the database host "
              "cannot be found - check this computer's internet / DNS connection.")
        return JSONResponse(
            status_code=503,
            content={
                "detail": "Cannot reach the database server. Check the internet connection and try again.",
                "code": "db_offline",
            },
            headers={"Retry-After": "5"},
        )
    print(f"Database connection was reset ({request.method} {request.url.path}) - the request can be retried.")
    return JSONResponse(
        status_code=503,
        content={"detail": "The database connection was reset. Please try again.", "code": "db_reconnect"},
        headers={"Retry-After": "1"},
    )

@app.middleware("http")
async def strip_api_prefix(request, call_next):
    path = request.scope["path"]

    recruitment_prefixes = (
        "/api/companies", "/api/jobs", "/api/candidates",
        "/api/applications", "/api/pipeline", "/api/ai-inbox",
        "/api/portal", "/api/recruit-notifications", "/api/recruit-reports", "/api/recruit-", "/api/schedules",
        "/api/offers", "/api/onboarding", "/api/reminders",
        "/api/assignments", "/api/round-feedback", "/api/recruit-settings",
    )
    is_recruitment_path = any(
        path == prefix or path.startswith(prefix + "/")
        for prefix in recruitment_prefixes
    )

    if not is_recruitment_path:
        if path == "/api":
            request.scope["path"] = "/"
        elif path.startswith("/api/"):
            request.scope["path"] = path[4:]

    return await call_next(request)


# =========================================================
# AUTH ROUTES
# =========================================================

app.include_router(auth_router)
app.include_router(google_auth_router)
app.include_router(google_signin_router)  # must be before gmail_oauth_router
app.include_router(gmail_oauth_router)


# =========================================================
# DASHBOARD ROUTES
# =========================================================

app.include_router(dashboard.router)


# =========================================================
# INTERVIEW ROUTES
# =========================================================

app.include_router(interview_router)
app.include_router(interview_configuration_router)
app.include_router(company_intro_router)
app.include_router(interview_speech_router)
app.include_router(interview_transcription_router)

# =========================================================
# INTERVIEW PROCESS ROUTES
# =========================================================

app.include_router(answers.router)
app.include_router(questions.router)
app.include_router(reports.router)


# =========================================================
# DIALOGFLOW ROUTES
# =========================================================

app.include_router(dialogflow_webhook.router)


# =========================================================
# INTERVIEW MONITORING ROUTES
# =========================================================

app.include_router(interview_monitoring_router)


# =========================================================
# HIRING ROUTES
# =========================================================

app.include_router(hiring_router)
app.include_router(candidate_resume_router)

# v107: full interview video recording + HR live controls
from app.api.interview_recording import router as interview_recording_router
app.include_router(interview_recording_router)

# v112: coding assessment (CodePad + OnlineCompiler.io)
from app.coding.api import router as coding_router
app.include_router(coding_router)

# Live Interview Guard (separate feature: app/live_guard/)
from app.live_guard import register_live_guard
register_live_guard(app)

# Contact Us (separate feature: app/contact/)
from app.contact import register_contact
register_contact(app)

# Candidate Lifecycle: pipeline, offer, onboarding, portal (separate feature: app/lifecycle/)
from app.lifecycle import register_lifecycle
register_lifecycle(app)
# TalentFlow Recruitment API routers
from app.api.companies import router as companies_router
from app.api.jobs import router as jobs_router
from app.api.candidates import router as candidates_router
from app.api.applications import router as applications_router
from app.api.pipeline import router as recruitment_pipeline_router
from app.api.pipeline import ai_router as recruitment_ai_router
from app.api.portal import router as candidate_portal_router
from app.api.recruit_extra import router as recruit_extra_router
from app.api.recruit_import import router as recruit_import_router
from app.api.recruit_ops import (
    schedules_router,
    notifications_router,
    offers_router,
    onboarding_router,
    reports_router,
)

for recruitment_router in (
    companies_router,
    jobs_router,
    candidates_router,
    applications_router,
    recruitment_pipeline_router,
    recruitment_ai_router,
    candidate_portal_router,
    recruit_extra_router,
    recruit_import_router,
    schedules_router,
    notifications_router,
    offers_router,
    onboarding_router,
    reports_router,
):
    app.include_router(recruitment_router)


# =========================================================
# DEBUG DIALOGFLOW ROUTES
# =========================================================

@app.get("/debug/dialogflow-routes")
def debug_dialogflow_routes():
    routes = []

    for route in app.routes:
        if (
            hasattr(route, "path")
            and "/dialogflow" in route.path
        ):
            routes.append(
                {
                    "path": route.path,
                    "methods": list(route.methods or []),
                }
            )

    return {"dialogflow_routes": routes}


# =========================================================
# ROOT
# =========================================================

@app.get("/")
def root():
    return {
        "message": "AI Interview Agent API is running"
    }


# =========================================================
# HEALTH CHECK
# =========================================================

@app.get("/health")
def health():
    return {"status": "healthy"}


# =========================================================
# DATABASE HEALTH CHECK
# =========================================================

@app.get("/health/database")
def database_health():
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT 1"))

        return {
            "status": "healthy",
            "database": "connected",
        }

    except Exception as exc:
        print(f"Database health check failed: {exc}")

        return {
            "status": "unhealthy",
            "database": "disconnected",
        }
