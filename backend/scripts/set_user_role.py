"""Change the role of an EXISTING account (the only way to make an admin).

Run from the backend folder, with the same .env the server uses:

    python scripts/set_user_role.py someone@company.com admin
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("email")
    p.add_argument("role", choices=["candidate", "interviewer", "admin"])
    args = p.parse_args()

    from sqlalchemy import func

    from app.database import SessionLocal
    from app.models.user import User

    with SessionLocal() as db:
        user = db.query(User).filter(func.lower(User.email) == args.email.strip().lower()).first()
        if user is None:
            print("No account with that e-mail. The person must sign up first.")
            return 1
        old, user.role = user.role, args.role
        db.commit()
        print(f"{user.email}: {old} -> {args.role}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
