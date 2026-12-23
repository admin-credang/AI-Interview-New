"""Does this login own its e-mail address?

Yes when the account
  * signed in with Google (Google confirmed the address), or
  * has no password: it was created by opening an e-mailed invitation, or
  * has a confirmed address on record.
"""

from __future__ import annotations

from sqlalchemy.orm import Session

from app.models.email_verification import EmailVerification


def _email(user) -> str:
    return (getattr(user, "email", "") or "").strip().lower()


def owns_email(db: Session, user) -> bool:
    if not _email(user):
        return False
    if getattr(user, "google_id", None) or not getattr(user, "password_hash", None):
        return True
    row = db.get(EmailVerification, user.id)
    return bool(row and row.verified_at and row.email == _email(user))
