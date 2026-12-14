"""Helpdesk features around the chatbot (adapted from the reference it_support_chatbot).

  * Safety check   - messages that contain a password / OTP / PIN are never processed or sent to the AI
  * Small talk     - "hi", "thanks", "bye" get an instant reply (no AI call)
  * Feedback       - 👍 / 👎 on every answer, saved in its own table (chat_feedback)
  * Support tickets- when the bot could not help, the visitor raises a ticket (support_tickets) with an ID
                     like TKT-20261202-4F2A, a category, a priority and the recent chat attached
  * Help guides    - the knowledge-base sections can be browsed without typing (no AI quota used)

Plain functions (no FastAPI) so they are easy to test; the endpoints are in chat.py.
"""

from __future__ import annotations

import re
import threading
import uuid
from datetime import datetime

# ---------------------------------------------------------------- safety check
# Words that can follow "password is ..." in a normal problem description.
_NORMAL_WORDS = {"not", "wrong", "incorrect", "invalid", "expired", "correct", "right", "too", "still", "locked",
                 "being", "rejected", "showing", "the", "a", "working", "forgotten", "lost", "weak", "required",
                 "reset", "changed", "saved", "case", "no", "never", "always", "accepted", "sent", "received",
                 "coming", "mandatory", "needed", "asked"}
_SECRET_ASSIGN = re.compile(r"\b(password|passwd|pwd|passcode|otp|pin)\s*[:=]\s*\S+", re.I)
_SECRET_IS = re.compile(r"\b(?:password|passcode|otp|pin)\s+is\s+[\"']?(\S+)", re.I)
_API_KEY = re.compile(r"\b(sk-[A-Za-z0-9_\-]{16,}|AIza[0-9A-Za-z_\-]{20,})")

SAFETY_REPLY = (
    "For your safety, I did not process that message, because it appears to contain a password, OTP or key.\n"
    "- Please **change that password** now, since it has been typed into a chat.\n"
    "- You may ask your question again **without** the secret, for example: \"my password is not accepted on the "
    "login page\". Our team will never ask for your password.")
HIDDEN_MESSAGE = "🔒 (message hidden - it contained a password)"


def contains_secret(text: str) -> bool:
    """Rough check for 'my password is Hello@123', 'otp: 482913' or pasted API keys."""
    text = text or ""
    if _SECRET_ASSIGN.search(text) or _API_KEY.search(text):
        return True
    match = _SECRET_IS.search(text)
    return bool(match and match.group(1).lower().strip(".,!?") not in _NORMAL_WORDS)


# ---------------------------------------------------------------- small talk
_GREETINGS = {"hi", "hii", "hello", "hey", "hai", "vanakkam", "namaste", "good morning", "good afternoon",
              "good evening", "hi ava", "hello ava", "hey ava"}
_THANKS = {"thanks", "thank you", "thx", "ok thanks", "thank you so much", "great thanks", "thanks ava", "nandri",
           "dhanyavad", "tq", "ty"}
_BYES = {"bye", "goodbye", "see you", "bye ava", "exit", "quit", "good night"}


def small_talk(text: str) -> str | None:
    t = re.sub(r"[^\w\s]", "", (text or "").lower()).strip()
    t = re.sub(r"\s+", " ", t)
    if t in _GREETINGS:
        return ("Hello, and thank you for reaching out. I am Ava, the virtual assistant of AI Interview. I would be "
                "glad to help with how AI Interview works, our plans and demos, or any technical question such as "
                "Python, React or SQL. How may I assist you today?")
    if t in _THANKS:
        return "You are most welcome. Please let me know if there is anything else I may help you with."
    if t in _BYES:
        return "Thank you for visiting AI Interview. Have a wonderful day, and feel free to return any time."
    return None


# ---------------------------------------------------------------- ticket categories / priorities
# knowledge-base category (front matter) -> ticket category shown to the visitor
CATEGORIES = {
    "account": "Account & login",
    "workflow": "Creating interviews & invitations",
    "candidate": "Candidate interview experience",
    "evaluation": "Questions & scoring",
    "dashboard": "Dashboard",
    "reports": "Reports & monitoring",
    "live_guard": "Live Interview Guard",
    "settings": "Modules & e-mail",
    "company": "Plans, billing & demos",
    "technical": "Technical issue",
    "other": "Other",
}
PRIORITIES = ["Low", "Medium", "High"]
_EMAIL = re.compile(r"^[\w.+-]+@[\w-]+(\.[\w-]+)+$")


def category_for(kb_category: str | None) -> str:
    """Ticket category that fits the knowledge section an answer came from."""
    if kb_category == "overview":
        return "account"
    return kb_category if kb_category in CATEGORIES else "other"


def validate_ticket(name: str, email: str, description: str, category: str, priority: str) -> list[str]:
    """Return the problems with the form; an empty list means it is valid."""
    errors = []
    if len((name or "").strip()) < 2:
        errors.append("Please enter your name.")
    if not _EMAIL.match((email or "").strip()):
        errors.append("Please enter a valid email address.")
    desc = (description or "").strip()
    if len(desc) < 10:
        errors.append("Please describe the problem in at least 10 characters.")
    elif len(desc) > 2000:
        errors.append("Please keep the description under 2000 characters.")
    if category not in CATEGORIES:
        errors.append("Please choose a category.")
    if priority not in PRIORITIES:
        errors.append("Please choose a priority (Low, Medium or High).")
    if contains_secret(desc):  # same safety rule as the chat: never store passwords
        errors.append("The description seems to contain a password or code. Please remove it - our team will "
                      "never need it.")
    return errors


def new_ticket_id() -> str:
    """e.g. TKT-20261202-4F2A"""
    return f"TKT-{datetime.now():%Y%m%d}-{uuid.uuid4().hex[:4].upper()}"


def clean_conversation(text: str) -> str:
    """Recent chat attached to a ticket - secrets removed, size limited."""
    lines = [HIDDEN_MESSAGE if contains_secret(ln) else ln for ln in (text or "").splitlines()]
    return "\n".join(lines)[-3000:]


# ---------------------------------------------------------------- own tables (created once)
_ready = False
_ready_lock = threading.Lock()


def ensure_tables() -> None:
    """Creates chat_feedback and support_tickets once. Nothing else in the database is changed."""
    global _ready
    if _ready:
        return
    with _ready_lock:
        if _ready:
            return
        try:
            from app.database import engine

            from .models import ChatFeedback, SupportTicket

            ChatFeedback.__table__.create(bind=engine, checkfirst=True)
            SupportTicket.__table__.create(bind=engine, checkfirst=True)
            _ready = True
        except Exception as exc:  # the request itself will report a DB problem
            print(f"Chat support: table setup skipped: {exc}")
