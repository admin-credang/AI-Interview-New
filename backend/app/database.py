import os
import time
from contextvars import ContextVar
from threading import Lock

from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import DBAPIError, OperationalError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

from app.config import settings


def _normalize_database_url(url: str) -> str:
    """Make any Postgres URL work with the installed driver.

    * Neon / Supabase / Vercel Postgres give ``postgres://...`` which
      SQLAlchemy rejects.
    * SQLAlchemy 2.1 maps plain ``postgresql://`` to psycopg v3, while
      most requirements.txt files only install psycopg2-binary.
    """
    url = url.strip()

    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://"):]

    if url.startswith("postgresql://"):
        try:
            import psycopg2  # noqa: F401
            driver = "psycopg2"
        except ImportError:
            driver = "psycopg"
        url = f"postgresql+{driver}://" + url[len("postgresql://"):]

    return url


IS_SERVERLESS = bool(os.getenv("VERCEL"))

_engine_kwargs = {"pool_pre_ping": True}

# v102: Supabase TRANSACTION pooler (port 6543) does its own pooling -> no app-side pool
IS_TRANSACTION_POOLER = ":6543" in settings.database_url
if IS_SERVERLESS:
    # Every serverless instance is short lived; a big pool just exhausts
    # the database's connection limit. Use the provider's pooled URL
    # (e.g. Neon "-pooler" / Supabase pooler) + no app-side pool.
    _engine_kwargs["poolclass"] = NullPool
elif IS_TRANSACTION_POOLER:
    # v114: Supabase TRANSACTION pooler (port 6543) accepts many client
    # connections (it shares the real ones per transaction), so a normal
    # app pool works and saves a new SSL handshake on every request.
    # The interview page sends many small monitoring requests at once.
    _engine_kwargs.update(
        pool_size=int(os.getenv("DB_POOL_SIZE", "10")),
        max_overflow=int(os.getenv("DB_MAX_OVERFLOW", "30")),
        pool_timeout=15,
        pool_recycle=280,
        pool_use_lifo=True,
    )
else:
    _engine_kwargs.update(
        pool_size=10,
        max_overflow=20,
        # v96: recycle cloud/firewall idle connections before they drop.
        pool_recycle=280,
        pool_use_lifo=True,
    )

_DB_URL = _normalize_database_url(settings.database_url)

if "pooler.supabase.com" in _DB_URL and not (IS_SERVERLESS or IS_TRANSACTION_POOLER):
    # v100: the Supabase pooler closes extra connections ("SSL error:
    # unexpected eof while reading") when one app opens too many - keep
    # the pool small (the free session pooler allows only a few clients)
    _engine_kwargs.update(
        pool_size=int(os.getenv("DB_POOL_SIZE", "4")),
        max_overflow=int(os.getenv("DB_MAX_OVERFLOW", "4")),
        pool_timeout=20,
    )
    print(
        "WARNING: DATABASE_URL uses the Supabase SESSION pooler (port 5432) - it allows only a few "
        "connections, and a live interview sends many requests at once (answers, monitoring, video). "
        "Use the TRANSACTION pooler instead: same URL with port 6543 "
        "(Supabase -> Connect -> Transaction pooler)."
    )

if _DB_URL.startswith("postgresql"):
    # v96: TCP keepalives so an idle connection is not silently dropped,
    # and a short connect timeout instead of hanging
    _engine_kwargs["connect_args"] = {
        "connect_timeout": 10,
        "sslmode": "require" if "supabase" in _DB_URL and "sslmode=" not in _DB_URL else None,
        "keepalives": 1,
        "keepalives_idle": 30,
        "keepalives_interval": 10,
        "keepalives_count": 5,
    }
    _engine_kwargs["connect_args"] = {k: v for k, v in _engine_kwargs["connect_args"].items() if v is not None}

engine = create_engine(
    _DB_URL,
    **_engine_kwargs,
)

def is_db_disconnect(exc: Exception) -> bool:
    """True when the database dropped the connection (not a bad query)."""
    if getattr(exc, "connection_invalidated", False):
        return True
    text = str(exc).lower()
    return any(s in text for s in (
        "server closed the connection unexpectedly",
        "connection already closed",
        "terminating connection",
        "could not connect to server",
        "connection refused",
        "ssl connection has been closed",
        "connection timed out",
        # v102: Supabase pooler refusing / cutting a NEW connection
        # ("connection to server at ... failed: SSL error: unexpected eof while reading")
        "unexpected eof while reading",
        "ssl syscall error",
        "eof detected",
        "could not receive data from server",
        "no connection to the server",
        "max client connections reached",
        "too many clients",
        "remaining connection slots are reserved",
        "timeout expired",
        # v107: no internet / DNS down -> the database host cannot be found
        "could not translate host name",
        "name or service not known",
        "temporary failure in name resolution",
        "nodename nor servname",
        "no such host is known",
        "network is unreachable",
        "no route to host",
        "connection refused",
    )) or ("connection to server at" in text and "failed" in text)


_db_tracking_context: ContextVar[dict | None] = ContextVar(
    "db_tracking_context",
    default=None,
)
_db_tracking_lock = Lock()


def start_db_statement_tracking(request_id: str | None = None) -> None:
    if not settings.app_info_logging:
        return
    _db_tracking_context.set(
        {
            "request_id": request_id or "none",
            "count": 0,
            "elapsed_ms": 0.0,
            "statements": [],
        }
    )


def stop_db_statement_tracking() -> dict:
    tracking = _db_tracking_context.get()
    if tracking is None:
        return {"count": 0, "elapsed_ms": 0.0, "statements": []}
    _db_tracking_context.set(None)
    return tracking


@event.listens_for(engine, "before_cursor_execute")
def _before_db_cursor_execute(
    conn,
    cursor,
    statement,
    parameters,
    context,
    executemany,
):
    tracking = _db_tracking_context.get()
    if tracking is not None:
        tracking["_started_at"] = time.perf_counter()


@event.listens_for(engine, "after_cursor_execute")
def _after_db_cursor_execute(
    conn,
    cursor,
    statement,
    parameters,
    context,
    executemany,
):
    tracking = _db_tracking_context.get()
    if tracking is None:
        return
    elapsed_ms = max(
        0.0,
        (
            time.perf_counter()
            - tracking.pop("_started_at", time.perf_counter())
        )
        * 1000,
    )
    tracking["count"] += 1
    tracking["elapsed_ms"] += elapsed_ms
    tracking["statements"].append(
        {
            "statement": " ".join(statement.strip().split())[:240],
            "elapsed_ms": round(elapsed_ms, 3),
        }
    )


SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine
)


def run_with_db_disconnect_retry(operation, attempts=None):
    """Retry an operation once a stale database connection is detected."""
    max_attempts = max(
        1,
        int(
            attempts
            if attempts is not None
            else settings.db_disconnect_retries
        ),
    )
    last_error = None
    for attempt in range(max_attempts):
        try:
            return operation()
        except (OperationalError, DBAPIError) as exc:
            last_error = exc
            if not getattr(exc, "connection_invalidated", False):
                raise
            if attempt + 1 >= max_attempts:
                raise
    if last_error is not None:
        raise last_error


def get_db():
    def open_session():
        db = SessionLocal()
        if settings.db_pool_pre_ping:
            db.execute(text("SELECT 1"))
        return db

    db = (
        run_with_db_disconnect_retry(open_session)
        if settings.db_pool_pre_ping
        else SessionLocal()
    )

    try:
        yield db
    finally:
        db.close()
