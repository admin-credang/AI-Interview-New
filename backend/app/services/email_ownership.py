"""Does this login own its e-mail address?

Yes when the account
  * signed in with Google (Google confirmed the address), or
  * has no password: it was created by opening an e-mailed invitation, or
  * opened the confirmation link this module sends.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from jose import JWTError, jwt
from sqlalchemy.orm import Session

from app.models.email_verification import EmailVerification

PURPOSE = "portal-email"
LINK_MINUTES = 60
RESEND_SECONDS = 60


def _email(user) -> str:
    return (getattr(user, "email", "") or "").strip().lower()


def owns_email(db: Session, user) -> bool:
    if not _email(user):
        return False
    if getattr(user, "google_id", None) or not getattr(user, "password_hash", None):
        return True
    row = db.get(EmailVerification, user.id)
    return bool(row and row.verified_at and row.email == _email(user))


def request_link(db: Session, user) -> str:
    """Send the confirmation link. Returns "sent" or a readable reason."""
    from app.api.auth.auth import ALGORITHM, SECRET_KEY
    from app.config import settings
    from app.services.recruit_flow import aware, portal_url, send_mail

    now = datetime.now(timezone.utc)
    row = db.get(EmailVerification, user.id)
    if row and row.requested_at and (now - aware(row.requested_at)).total_seconds() < RESEND_SECONDS:
        raise HTTPException(429, "We just sent a link. Please wait a minute before asking for another.")
    token = jwt.encode({"sub": str(user.id), "email": _email(user), "purpose": PURPOSE,
                        "exp": now + timedelta(minutes=LINK_MINUTES)}, SECRET_KEY, algorithm=ALGORITHM)
    status = send_mail(None, _email(user), "Confirm your e-mail address",
                       f"Hi {user.name},\n\nOpen this link while signed in to see your applications:\n\n"
                       f"{portal_url()}?verify={token}\n\nThe link works for {LINK_MINUTES} minutes. "
                       "If you didn't ask for it, ignore this e-mail.\n", from_name=settings.company_name)
    if status == "sent":
        if row is None:
            row = EmailVerification(user_id=user.id, email=_email(user))
            db.add(row)
        row.requested_at = now
        db.commit()
    return status


def confirm(db: Session, user, token: str) -> None:
    from app.api.auth.auth import ALGORITHM, SECRET_KEY

    try:
        data = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        raise HTTPException(400, "This link is not valid or has expired. Ask for a new one.") from None
    if data.get("purpose") != PURPOSE or data.get("sub") != str(user.id) or data.get("email") != _email(user):
        raise HTTPException(400, "This link belongs to another account. Sign in with that account first.")
    row = db.get(EmailVerification, user.id)
    if row is None:
        row = EmailVerification(user_id=user.id, email=_email(user))
        db.add(row)
    row.email, row.verified_at = _email(user), datetime.now(timezone.utc)
    db.commit()
