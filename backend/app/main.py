
from contextlib import asynccontextmanager

from dotenv import load_dotenv

# Load local environment variables before importing settings.
load_dotenv()

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text

from app.config import settings
from app.database import engine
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

from app.api.interview_speech import router as interview_speech_router
from app.api.interview_transcription import (
    router as interview_transcription_router,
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

# =========================================================
# APPLICATION LIFESPAN
# =========================================================

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Do not run database migrations or ALTER TABLE
    # operations during server startup.
    print("AI Interview API starting...")
    yield
    print("AI Interview API shutting down...")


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

# Explicit stable Preview branch domain.
allowed_origins.append(
    "https://ai-interview-version-b-git-merge-old-code-ai-interview10.vercel.app"
)

# Local development origins.
if not is_vercel_deployment():
    allowed_origins.extend([
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "https://localhost:5173",
        "https://127.0.0.1:5173",
        "https://10.13.212.48:5173",
        "http://10.13.212.48:5173",
    ])

# Remove duplicates and empty values.
allowed_origins = list(dict.fromkeys(
    origin for origin in allowed_origins if origin
))

print("CORS allowed origins:", allowed_origins)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_origin_regex=(
        r"https://ai-interview-version-[a-z0-9]+-ai-interview10\.vercel\.app"
    ),
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# =========================================================
# API PREFIX MIDDLEWARE
# Supports /api/health and /api/auth/login
# =========================================================

@app.middleware("http")
async def strip_api_prefix(request, call_next):
    path = request.scope["path"]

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
app.include_router(google_signin_router)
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


# =========================================================
# LIVE INTERVIEW GUARD
# =========================================================

from app.live_guard import register_live_guard

register_live_guard(app)


# =========================================================
# CONTACT US
# =========================================================

from app.contact import register_contact

register_contact(app)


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
            routes.append({
                "path": route.path,
                "methods": list(route.methods or []),
            })

    return {"dialogflow_routes": routes}


# =========================================================
# ROOT
# =========================================================

@app.get("/")
def root():
    return {
        "message": "AI Interview Agent API is running",
        "status": "healthy",
    }


# =========================================================
# HEALTH CHECK
# =========================================================

@app.get("/health")
def health():
    return {
        "status": "healthy",
        "service": "AI Interview Agent API",
    }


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
        print("Database health check failed:", str(exc))

        return {
            "status": "unhealthy",
            "database": "disconnected",
        }
