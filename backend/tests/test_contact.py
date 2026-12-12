"""Contact Us (separate feature): public enquiry form, honeypot, rate limit, team list."""
import uuid
from datetime import datetime, timezone
from types import SimpleNamespace

from fastapi.testclient import TestClient

from app.api.auth.auth import get_current_user
from app.contact import api as contact_api
from app.contact.models import ContactEnquiry
from app.database import get_db
from app.main import app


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
        return _Q(self.rows)

    def add(self, obj):
        obj.id = uuid.uuid4()
        obj.created_at = datetime.now(timezone.utc)
        obj.status = obj.status or "new"
        self.rows.append(obj)

    def commit(self):
        pass


def _client(db, user=None):
    contact_api._tables_ready = True
    contact_api._RATE.clear()
    app.dependency_overrides[get_db] = lambda: db
    if user:
        app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


GOOD = {"full_name": "Priya Raman", "email": "Priya@Example.com", "topic": "product", "message": "We want to try Live Guard for our campus hiring."}


def teardown_function():
    app.dependency_overrides.clear()


def test_enquiry_is_saved():
    db = _Db()
    r = _client(db).post("/contact", json=GOOD)
    assert r.status_code == 201 and r.json()["ok"]
    assert len(db.rows) == 1 and isinstance(db.rows[0], ContactEnquiry)
    assert db.rows[0].email == "priya@example.com"


def test_validation_errors():
    db = _Db()
    c = _client(db)
    assert c.post("/contact", json={**GOOD, "email": "not-an-email"}).status_code == 422
    assert c.post("/contact", json={**GOOD, "message": "hi"}).status_code == 422
    assert c.post("/contact", json={**GOOD, "topic": "spam"}).status_code == 422
    assert db.rows == []


def test_extra_fields_saved():
    db = _Db()
    r = _client(db).post("/contact", json={**GOOD, "topic": "demo", "phone": "+91 98765 43210", "team_size": "11 – 50",
                                              "interests": ["Live Interview Guard", "Hacking", "Live Interview Guard", "AI Interviewer"]})
    assert r.status_code == 201
    row = db.rows[0]
    assert row.topic == "demo" and row.phone == "+91 98765 43210" and row.team_size == "11 – 50"
    assert row.interests == "Live Interview Guard, AI Interviewer"


def test_honeypot_stores_nothing():
    db = _Db()
    r = _client(db).post("/contact", json={**GOOD, "website": "http://spam"})
    assert r.status_code == 201 and db.rows == []


def test_rate_limit():
    db = _Db()
    c = _client(db)
    codes = [c.post("/contact", json=GOOD).status_code for _ in range(6)]
    assert codes[:5] == [201] * 5 and codes[5] == 429


def test_list_needs_login_and_returns_rows():
    db = _Db()
    c = _client(db)
    c.post("/contact", json=GOOD)
    assert c.get("/contact/enquiries").status_code == 401
    c = _client(db, SimpleNamespace(id=uuid.uuid4(), role="interviewer"))
    rows = c.get("/contact/enquiries").json()
    assert rows[0]["full_name"] == "Priya Raman"


# ---------------------------------------------------------------- chatbot
from app.contact import chat as chat_mod  # noqa: E402


def _chat_client(monkeypatch, ai=None):
    chat_mod._RATE.clear()
    if ai is None:
        def boom(_msgs, _retrieval=None):
            raise RuntimeError("no key")
        monkeypatch.setattr(chat_mod, "ai_reply", boom)
    else:
        monkeypatch.setattr(chat_mod, "ai_reply", ai)
    return TestClient(app)


def test_chat_uses_ai_when_available(monkeypatch):
    seen = {}

    def fake(msgs, retrieval=None):
        seen["n"] = len(msgs)
        return "Our Professional plan is $40/month. Tap **Talk to our team** for a demo."
    c = _chat_client(monkeypatch, fake)
    r = c.post("/contact/chat", json={"messages": [{"role": "user", "content": "price?"}, {"role": "assistant", "content": "Hi"}, {"role": "user", "content": "pro plan?"}]})
    body = r.json()
    assert r.status_code == 200 and body["source"] == "ai" and seen["n"] == 3
    assert body["handoff"] is True and body["suggestions"]


def test_chat_falls_back_to_faq(monkeypatch):
    c = _chat_client(monkeypatch)
    for q, needle in [("How much does it cost?", "Starter"), ("Does it work with Zoom?", "Live Interview Guard"),
                      ("I have an interview id, how to join", "Interview ID"), ("where is your office", "Bangalore"),
                      ("tell me a joke about cats", "/contact"), ("give me your contact link", "/contact"), ("how do I sign up", "/register")]:
        body = c.post("/contact/chat", json={"messages": [{"role": "user", "content": q}]}).json()
        # offline: the best knowledge-base section ("kb") or the built-in FAQ ("faq")
        assert body["source"] in ("faq", "kb") and needle in body["reply"], (q, body["reply"])


def test_chat_validation_and_rate_limit(monkeypatch):
    c = _chat_client(monkeypatch)
    assert c.post("/contact/chat", json={"messages": []}).status_code == 422
    assert c.post("/contact/chat", json={"messages": [{"role": "system", "content": "x"}]}).status_code == 422
    codes = [c.post("/contact/chat", json={"messages": [{"role": "user", "content": "hi"}]}).status_code for _ in range(31)]
    assert codes[29] == 200 and codes[30] == 429
