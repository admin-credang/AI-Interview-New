import os

from sqlalchemy import create_engine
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

if IS_SERVERLESS or IS_TRANSACTION_POOLER:
    # Every serverless instance is short lived; a big pool just exhausts
    # the database's connection limit. Use the provider's pooled URL
    # (e.g. Neon "-pooler" / Supabase pooler) + no app-side pool.
    _engine_kwargs["poolclass"] = NullPool
else:
    _engine_kwargs.update(
        pool_size=10,
        max_overflow=20,
        # v96: recycle before the usual 5-minute idle cut of cloud
        # databases / firewalls / NAT ("server closed the connection
        # unexpectedly"), and reuse the most recent connection first
        pool_recycle=280,
        pool_use_lifo=True,
    )

_DB_URL = _normalize_database_url(settings.database_url)

if "pooler.supabase.com" in _DB_URL and not (IS_SERVERLESS or IS_TRANSACTION_POOLER):
    # v100: the Supabase pooler closes extra connections ("SSL error:
    # unexpected eof while reading") when one app opens too many - keep
    # the pool small (the free session pooler allows only a few clients)
    _engine_kwargs.update(pool_size=4, max_overflow=4, pool_timeout=20)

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
    )) or ("connection to server at" in text and "failed" in text)

SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine
)


def get_db():
    db = SessionLocal()

    try:
        yield db
    finally:
        db.close()
