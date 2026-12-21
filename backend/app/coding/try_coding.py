"""
v117: helper to TRY the coding round quickly (local testing only).

    python -m app.coding.try_coding check
        -> is ONLINECOMPILER_API_KEY working? runs print(40+2) on OnlineCompiler

    python -m app.coding.try_coding status <interview_id>
        -> coding settings + problems of that interview, and its latest sessions

    python -m app.coding.try_coding open <session_id>
        -> marks the AI questions of that (TEST) session as done, so the coding
           round can be opened directly; prints the URL to open as the candidate

    python -m app.coding.try_coding reset <session_id>
        -> deletes the coding round of that TEST session (start again)

Use it only with your own test candidate - "open" changes the session status.
"""

from __future__ import annotations

import sys


def _db():
    from app.database import SessionLocal

    return SessionLocal()


def _env_report() -> None:
    """Where is .env, and does it have the key line? (never prints the key)"""
    import re

    from app.config import BACKEND_ENV_FILE

    print(f".env file used: {BACKEND_ENV_FILE}  (exists: {BACKEND_ENV_FILE.is_file()})")
    folder = BACKEND_ENV_FILE.parent
    for extra in (".env.txt", ".env.example", "env", "app/.env"):
        if (folder / extra).exists():
            print(f"  note: there is also '{folder / extra}' - the key must be in '{BACKEND_ENV_FILE.name}'")
    if not BACKEND_ENV_FILE.is_file():
        return
    try:
        lines = BACKEND_ENV_FILE.read_text(encoding="utf-8-sig", errors="replace").splitlines()
    except OSError as exc:
        print(f"  cannot read it: {exc}")
        return
    found = False
    for n, line in enumerate(lines, 1):
        name = line.split("=", 1)[0].strip().lstrip("export ").strip()
        if re.search(r"online.?compiler", name, re.I):
            found = True
            value = line.split("=", 1)[1].strip() if "=" in line else ""
            problems = []
            if name != "ONLINECOMPILER_API_KEY":
                problems.append(f"name is '{name}' - use ONLINECOMPILER_API_KEY")
            if line.lstrip().startswith("#"):
                problems.append("the line starts with # (commented out)")
            if not value:
                problems.append("no value after =")
            print(f"  line {n}: {name} = {'*' * min(len(value), 8)}{'...' if len(value) > 8 else ''}"
                  + (f"   <- {'; '.join(problems)}" if problems else "   (looks OK)"))
    if not found:
        print("  no ONLINECOMPILER_API_KEY line in this file - add:  ONLINECOMPILER_API_KEY=your_key  and save the file")


def cmd_check() -> None:
    from app.coding import compiler_service as cs

    _env_report()
    if not cs.configured():
        print("ONLINECOMPILER_API_KEY is NOT set (see the lines above)")
        return
    print(f"Key found. Calling {cs.base_url()}/api/run-code-sync/ ...")
    try:
        result = cs.run_code("python", "print(40 + 2)", "")
    except cs.CompilerError as exc:
        print(f"FAILED: {exc.message}")
        return
    print(f"OK - output: {result['output']!r}  exit code: {result['exit_code']}  time: {result['time']}")


def cmd_status(interview_id: str) -> None:
    from app.coding.api import _questions, settings_for
    from app.coding.models import CodingRound
    from app.models.session import InterviewSession

    db = _db()
    try:
        settings = settings_for(db, interview_id)
        print(f"Coding ON: {settings['enabled']}   mode: {settings['question_mode']}   "
              f"duration: {settings['duration_min']} min   problems to give: {settings['questions_count']}")
        print(f"Languages: {', '.join(settings['languages'])}")
        bank = _questions(db, interview_id)
        print(f"Problems saved: {len(bank)}")
        for q in bank:
            hidden = sum(1 for t in (q.tests or []) if t.get("hidden"))
            print(f"  - {q.title}  ({len(q.tests or [])} tests, {hidden} hidden)")
        sessions = (
            db.query(InterviewSession)
            .filter(InterviewSession.interview_id == interview_id)
            .order_by(InterviewSession.started_at.desc().nullslast())
            .limit(5)
            .all()
        )
        print("Latest sessions:")
        for s in sessions:
            row = db.query(CodingRound).filter(CodingRound.session_id == s.id).first()
            state = "no coding yet" if row is None else ("finished" if row.finished_at else "coding started")
            print(f"  {s.id}  status={s.status}  {state}")
    finally:
        db.close()


def cmd_open(session_id: str) -> None:
    from app.config import settings as app_settings
    from app.models.session import InterviewSession

    db = _db()
    try:
        s = db.query(InterviewSession).filter(InterviewSession.id == session_id).first()
        if s is None:
            print("Session not found")
            return
        if s.status == "terminated":
            print("This session was terminated; use another test session")
            return
        s.status = "completed"
        db.commit()
        base = (app_settings.frontend_base_url or "http://localhost:5173").rstrip("/")
        print("AI questions marked as done. Log in as THAT candidate and open:")
        print(f"  {base}/interviews/{s.interview_id}/sessions/{s.id}/coding")
    finally:
        db.close()


def cmd_reset(session_id: str) -> None:
    from app.coding.models import CodingAssignment, CodingQuestion, CodingRound, CodingSubmission

    db = _db()
    try:
        db.query(CodingSubmission).filter(CodingSubmission.session_id == session_id).delete()
        db.query(CodingRound).filter(CodingRound.session_id == session_id).delete()
        db.query(CodingAssignment).filter(CodingAssignment.session_id == session_id).delete()
        db.query(CodingQuestion).filter(CodingQuestion.session_id == session_id).delete()
        db.commit()
        print("Coding round of this session removed - it can be started again.")
    finally:
        db.close()


def main(argv: list[str]) -> None:
    if not argv or argv[0] not in ("check", "status", "open", "reset"):
        print(__doc__)
        return
    if argv[0] == "check":
        cmd_check()
    elif len(argv) < 2:
        print(f"Give the id:  python -m app.coding.try_coding {argv[0]} <id>")
    else:
        from uuid import UUID

        try:
            the_id = UUID(argv[1].strip())
        except ValueError:
            print(f"'{argv[1]}' is not a valid id (it looks like d21e799e-6169-422c-a9db-5465629165de)")
            return
        {"status": cmd_status, "open": cmd_open, "reset": cmd_reset}[argv[0]](the_id)


if __name__ == "__main__":
    main(sys.argv[1:])
