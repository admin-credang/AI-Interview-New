"""Create every table the app needs in an EMPTY LOCAL PostgreSQL database.

database/schema.sql is older than the code (it misses users.google_id,
questions.session_id, interview_configurations ...), so use this for a new
local database. It only creates missing tables. It never changes or deletes
anything, and it refuses to touch a database that isn't on this computer.

From the backend folder:

    python scripts/init_local_database.py
"""
import importlib
import pkgutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

LOCAL = {"localhost", "127.0.0.1", "::1", "", None}


def main() -> int:
    from app.config import BACKEND_ENV_FILE
    from app.database import engine

    if engine.url.host not in LOCAL:
        print(f"STOPPED: DATABASE_URL points to {engine.url.host}, not to this computer. Nothing was changed.")
        print(f"Set a local DATABASE_URL in {BACKEND_ENV_FILE} first.")
        return 1

    import app.main  # noqa: F401 - loads every feature's models
    import app.models
    from app.models.base import Base

    for m in pkgutil.iter_modules(app.models.__path__):
        importlib.import_module(f"app.models.{m.name}")
    from sqlalchemy import inspect

    before = set(inspect(engine).get_table_names())
    if "users" in before and "google_id" not in {c["name"] for c in inspect(engine).get_columns("users")}:
        print("STOPPED: this database was made from the old schema.sql. Create a new empty database and try again.")
        return 1
    Base.metadata.create_all(engine)
    print(f"Ready: {len(set(inspect(engine).get_table_names()) - before)} tables created in '{engine.url.database}'.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
