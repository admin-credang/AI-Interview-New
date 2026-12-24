"""Sends due reminders by itself, also when nobody has the app open.

  * a normal server (uvicorn): one background thread, every 10 minutes
  * serverless (Vercel): no thread can live there, so a scheduler calls
    GET /api/cron/hiring with "Authorization: Bearer <CRON_SECRET>"

Several servers may run this at once: every reminder is claimed in the database
before it is sent (reminders_engine.claim), so it still goes out once.
HIRING_AUTOMATION=0 in .env switches the thread off.
"""

from __future__ import annotations

import os
import threading
from datetime import datetime, timezone

from app.models.company import Company
from app.models.user import User

EVERY_SECONDS = 600
FIRST_AFTER_SECONDS = 20  # let the server finish starting

_stop = threading.Event()
_thread: threading.Thread | None = None
last: dict = {"at": None, "sent": 0, "ok": None}


def run_once() -> dict:
    """One round over all companies. A problem in one company never stops the others."""
    from app.database import SessionLocal
    from app.services import recruit_flow as flow
    from app.services import reminders_engine

    sent, ok = 0, True
    db = SessionLocal()
    try:
        ids = db.query(Company.id, Company.created_by).filter(Company.archived_at.is_(None)).all()
        for cid, owner_id in ids:
            for step in ("results", "reminders"):
                try:
                    if step == "results":  # finished AI interviews, aptitude tests whose time is over
                        flow.sync_ai(db, [cid])
                    else:
                        # from the owner's mailbox, like the e-mails they send by hand; replies reach them
                        sent += reminders_engine.send_due(db, [cid], db.get(User, owner_id) if owner_id else None)
                    db.commit()
                except Exception as exc:  # noqa: BLE001
                    db.rollback()
                    ok = False
                    print(f"Hiring automation: {step} skipped for company {cid}: {type(exc).__name__}: {str(exc).splitlines()[0][:200] if str(exc) else ''}")
    except Exception as exc:  # noqa: BLE001 - database away: try again next time
        db.rollback()
        ok = False
        print(f"Hiring automation: {type(exc).__name__}")
    finally:
        db.close()
    last.update(at=datetime.now(timezone.utc), sent=sent, ok=ok)
    if sent:
        print(f"Hiring automation: {sent} reminder(s) sent")
    return dict(last)


def running() -> bool:
    return _thread is not None and _thread.is_alive()


def start() -> None:
    global _thread
    if running() or os.getenv("HIRING_AUTOMATION", "1").strip().lower() in ("0", "false", "off") or os.getenv("VERCEL"):
        return
    _stop.clear()

    def loop():
        wait = FIRST_AFTER_SECONDS
        while not _stop.wait(wait):
            run_once()
            wait = EVERY_SECONDS

    _thread = threading.Thread(target=loop, name="hiring-automation", daemon=True)
    _thread.start()
    print("Hiring automation: reminders are checked every 10 minutes.")


def stop() -> None:
    _stop.set()
