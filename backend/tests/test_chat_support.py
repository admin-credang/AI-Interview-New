"""Chatbot helpdesk features (adapted from the reference it_support_chatbot):
safety check, small talk, AI status, help guides, 👍/👎 feedback, support tickets, team listing."""
import re
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.api.auth.auth import get_current_user
from app.contact import chat as chat_mod
from app.contact import support
from app.contact.models import ChatFeedback, SupportTicket
from app.database import get_db
from app.main import app


# ---------------------------------------------------------------- fake database
class _Q:
    def __init__(self, rows):
        self.rows = rows

    def order_by(self, *a):
        return _Q(sorted(self.rows, key=lambda r: r.created_at, reverse=True))

    def limit(self, n):
        return _Q(self.rows[:n])

    def all(self):
        return list(self.rows)


class _Db:
    def __init__(self):
        self.rows = []

    def query(self, model):
        return _Q([r for r in self.rows if isinstance(r, model)])

    def add(self, obj):
        obj.id = uuid.uuid4()
        obj.created_at = datetime.now(timezone.utc)
        self.rows.append(obj)

    def commit(self):
        pass


@pytest.fixture
def db(monkeypatch):
    d = _Db()
    support._ready = True
    chat_mod._RATE.clear()
    app.dependency_overrides[get_db] = lambda: d
    yield d
    app.dependency_overrides.clear()


@pytest.fixture
def ai_calls(monkeypatch):
    calls = []

    def fake(messages, retrieval=None):
        calls.append([m.content for m in messages])
        return "AI answer"

    monkeypatch.setattr(chat_mod, "ai_reply", fake)
    chat_mod._RATE.clear()
    return calls


client = TestClient(app)


def _chat(*turns):
    msgs = []
    for i, t in enumerate(turns):
        if i:
            msgs.append({"role": "assistant", "content": "ok"})
        msgs.append({"role": "user", "content": t})
    return client.post("/contact/chat", json={"messages": msgs})


# ---------------------------------------------------------------- safety check
@pytest.mark.parametrize("text", [
    "my password is Summer@2024 and it doesn't work",
    "login fails, password: abc12345",
    "my otp is 482913",
    "here is my key sk-abcdefghijklmnopqrstuvwx",
])
def test_messages_with_secrets_are_detected(text):
    assert support.contains_secret(text)


@pytest.mark.parametrize("text", [
    "my password is not working",
    "it says my password is incorrect",
    "I forgot my password",
    "How do I reset the candidate password?",
])
def test_normal_password_questions_are_allowed(text):
    assert not support.contains_secret(text)


def test_secret_never_reaches_ai(ai_calls):
    body = _chat("my password is Hello@123 why can't I login").json()
    assert body["source"] == "safety" and body["hidden"] is True
    assert "change that password" in body["reply"]
    assert ai_calls == []  # AI was never called


def test_older_secret_is_removed_from_history(ai_calls):
    _chat("my otp is 482913", "How do I invite a candidate?")
    sent = " ".join(ai_calls[-1])
    assert "482913" not in sent and support.HIDDEN_MESSAGE in sent


# ---------------------------------------------------------------- small talk
@pytest.mark.parametrize("text,needle", [("hi", "Ava"), ("Thank you!", "welcome"), ("bye", "Have a wonderful day")])
def test_small_talk_is_instant(ai_calls, text, needle):
    body = _chat(text).json()
    assert body["source"] == "small_talk" and needle in body["reply"] and ai_calls == []


def test_answers_carry_a_ticket_category(ai_calls):
    assert _chat("How are candidate answers scored?").json()["category"] == "evaluation"
    assert _chat("Explain Python decorators").json()["category"] == "technical"


# ---------------------------------------------------------------- status and help guides
def test_status_shows_ai_mode_without_secrets(monkeypatch):
    monkeypatch.setattr(chat_mod, "_api_key", lambda: "sk-secret-value-123456789")
    body = client.get("/contact/chat/status").json()
    assert body["ai"] is True and body["model"] and "sk-secret" not in str(body)
    assert "Live Interview Guard" in body["topics"] and body["priorities"] == ["Low", "Medium", "High"]
    monkeypatch.setattr(chat_mod, "_api_key", lambda: "")
    assert client.get("/contact/chat/status").json()["ai"] is False


def test_browse_help_guides():
    guides = client.get("/contact/chat/guides").json()
    assert len(guides) >= 40 and {"id", "title", "heading", "category"} <= set(guides[0])
    invite = next(g for g in guides if g["heading"] == "How do I invite a candidate?")
    one = client.get(f"/contact/chat/guides/{invite['id']}").json()
    assert "Interview Controls" in one["text"] and one["reply"].startswith("**How do I invite")
    assert client.get("/contact/chat/guides/nope-99").status_code == 404


# ---------------------------------------------------------------- feedback
def test_feedback_is_saved(db):
    r = client.post("/contact/chat/feedback", json={"helpful": False, "question": "How are answers scored?",
                                                    "answer": "x" * 3000, "source": "ai",
                                                    "sections": ["How are answers scored?"]})
    assert r.status_code == 201
    row = db.rows[0]
    assert isinstance(row, ChatFeedback) and row.rating == "not_helpful" and row.source == "ai"
    assert len(row.answer) == 2000 and row.sections == "How are answers scored?"


def test_feedback_never_stores_a_password(db):
    client.post("/contact/chat/feedback", json={"helpful": True, "question": "my password is Abc@12345"})
    assert db.rows[0].question == support.HIDDEN_MESSAGE


# ---------------------------------------------------------------- support tickets
GOOD = {"name": "Priya Raman", "email": "Priya@Example.com", "category": "reports", "priority": "High",
        "description": "The PDF report does not download for one candidate.",
        "conversation": "You: report not downloading\nAva: ...\nYou: my otp is 482913"}


def test_ticket_is_created_with_id(db):
    r = client.post("/contact/chat/tickets", json=GOOD)
    body = r.json()
    assert r.status_code == 201 and re.fullmatch(r"TKT-\d{8}-[0-9A-F]{4}", body["ticket_id"])
    assert body["category"] == "Reports & monitoring" and body["priority"] == "High" and body["status"] == "Open"
    row = db.rows[0]
    assert isinstance(row, SupportTicket) and row.email == "priya@example.com"
    assert "482913" not in row.conversation and support.HIDDEN_MESSAGE in row.conversation


@pytest.mark.parametrize("change,msg", [
    ({"name": ""}, "name"), ({"email": "nope"}, "email"), ({"description": "short"}, "10 characters"),
    ({"category": "spam"}, "category"), ({"priority": "Urgent"}, "priority"),
    ({"description": "cannot log in, my password is Abc@12345"}, "password"),
])
def test_ticket_validation(db, change, msg):
    r = client.post("/contact/chat/tickets", json={**GOOD, **change})
    assert r.status_code == 422 and any(msg in e for e in r.json()["detail"]) and db.rows == []


def test_ticket_honeypot_and_rate_limit(db):
    assert client.post("/contact/chat/tickets", json={**GOOD, "website": "x"}).status_code == 201 and db.rows == []
    codes = [client.post("/contact/chat/tickets", json=GOOD).status_code for _ in range(6)]
    assert codes[:5] == [201] * 5 and codes[5] == 429


def test_team_can_list_tickets_and_feedback(db):
    client.post("/contact/chat/tickets", json=GOOD)
    client.post("/contact/chat/feedback", json={"helpful": True, "question": "q", "answer": "a"})
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(role="candidate")
    assert client.get("/contact/chat/tickets").status_code == 403
    app.dependency_overrides[get_current_user] = lambda: SimpleNamespace(role="interviewer")
    tickets = client.get("/contact/chat/tickets").json()
    assert tickets[0]["name"] == "Priya Raman" and tickets[0]["category"] == "Reports & monitoring"
    csv_text = client.get("/contact/chat/tickets?format=csv").text
    assert csv_text.startswith("ticket_id,created_at,name") and "Priya Raman" in csv_text
    assert client.get("/contact/chat/feedback").json()[0]["rating"] == "helpful"


def test_listing_needs_login(db):
    assert client.get("/contact/chat/tickets").status_code == 401
