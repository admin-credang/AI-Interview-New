from pathlib import Path

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings, SettingsConfigDict


import os


def _find_backend_env_file() -> Path:
    """v102: find backend/.env even when the code runs from another folder
    (e.g. `uvicorn app.main:app --app-dir .\\app.zip`), so SECRET_KEY,
    FRONTEND_BASE_URL, the Google TTS key etc. are always loaded."""
    here = Path(__file__).resolve()
    candidates = []
    if os.getenv("BACKEND_ENV_FILE"):
        candidates.append(Path(os.environ["BACKEND_ENV_FILE"]))
    candidates += [here.parents[1] / ".env", Path.cwd() / ".env"]
    candidates += [parent / ".env" for parent in here.parents[2:5]]
    for path in candidates:
        if path.is_file():
            return path
    return here.parents[1] / ".env"


BACKEND_ENV_FILE = _find_backend_env_file()

# also put the .env values into os.environ (os.getenv is used by the
# Google TTS / OpenAI code); variables already set in the shell win
try:
    from dotenv import load_dotenv

    load_dotenv(BACKEND_ENV_FILE, override=False)
except ImportError:  # pragma: no cover
    pass


class Settings(BaseSettings):
    # =========================================================
    # DATABASE
    # =========================================================

    database_url: str
    secret_key: str | None = None
    openai_api_key: str | None = None
    openai_evaluation_model: str = "gpt-4.1-mini"
    openai_guard_model: str | None = None
    app_info_logging: bool = True
    db_pool_pre_ping: bool = False
    db_pool_recycle: int = 1800
    db_disconnect_retries: int = 1
    stt_plausibility_check: bool = True
    max_words_per_speech_second: float = 6.0
    min_words_for_rate_check: int = 10
    min_speech_ms_for_long_text: int = 600

    @property
    def effective_openai_guard_model(self) -> str:
        return self.openai_guard_model or self.openai_evaluation_model

    # =========================================================
    # DIALOGFLOW CX
    # =========================================================

    dialogflow_project_id: str = ""
    dialogflow_location: str = ""
    dialogflow_agent_id: str = ""
    dialogflow_flow_id: str = ""

    # =========================================================
    # E-MAIL (optional - console fallback when not set)
    # =========================================================

    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_user: str | None = None
    smtp_password: str | None = None
    smtp_from: str | None = None
    smtp_use_tls: bool = True
    smtp_use_ssl: bool = False

    # HTTPS e-mail API (Brevo). Works even when the PC antivirus / firewall
    # blocks SMTP (WinError 10053). Used first when set.
    brevo_api_key: str | None = None

    # Encrypts the interviewers' mailbox App Passwords (Features -> Interviewer)
    mail_secret_key: str | None = None
    company_name: str = "The Hiring Team"

    # =========================================================
    # GMAIL OAUTH (interviewer connects their own Gmail)
    # =========================================================

    google_oauth_client_id: str | None = None
    google_oauth_client_secret: str | None = None
    # Must match the browser-facing Google Cloud redirect URI exactly.
    google_oauth_redirect_uri: str = ""
    # extra allowed browser origins (comma separated), e.g. the Vercel URL
    cors_origins: str = ""
    frontend_base_url: str = Field(
        default="",
        validation_alias=AliasChoices(
            "FRONTEND_BASE_URL",
            "FRONTEND_URL",
        ),
    )

    # =========================================================
    # SETTINGS
    # =========================================================

    model_config = SettingsConfigDict(
        env_file=BACKEND_ENV_FILE,
        extra="ignore"
    )


settings = Settings()


def _apply_local_defaults(cfg: Settings) -> None:
    """v102: on a local PC (not Vercel / production) fill the URLs that
    have one obvious value, so the dashboard works without editing .env:
    FRONTEND_BASE_URL -> http://localhost:5173 (Vite dev server)
    GOOGLE_OAUTH_REDIRECT_URI -> http://localhost:8000/google-oauth/callback
    Deployed servers must still set both explicitly."""
    deployed = bool(
        os.getenv("VERCEL", "").lower() in {"1", "true"}
        or os.getenv("VERCEL_ENV")
        or any(
            os.getenv(name, "").strip().lower() in {"prod", "production"}
            for name in ("APP_ENV", "ENVIRONMENT", "NODE_ENV")
        )
    )
    if deployed:
        return
    if not (cfg.frontend_base_url or "").strip():
        cfg.frontend_base_url = os.getenv("LOCAL_FRONTEND_URL", "http://localhost:5173")
        print(f"FRONTEND_BASE_URL not set - using {cfg.frontend_base_url} (local default)")
    if not (cfg.google_oauth_redirect_uri or "").strip():
        cfg.google_oauth_redirect_uri = "http://localhost:8000/google-oauth/callback"


_apply_local_defaults(settings)
