"""Candidate lifecycle API: companies, rounds, pipeline, offer, onboarding, reminders, portal."""
import os
import uuid
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.auth.auth import get_current_user
from app.database import get_db
from app.lifecycle import api as lc_api
from app.lifecycle.models import TABLES

RECRUITER = SimpleNamespace(id=uuid.uuid4(), role="interviewer", email="riya@acme.com", name="Riya")
OTHER_RECRUITER = SimpleNamespace(id=uuid.uuid4(), role="interviewer", email="other@x.com", name="Other")
CANDIDATE = SimpleNamespace(id=uuid.uuid4(), role="candidate", email="priya@mail.com", name="Priya Raman")
state = {"user": RECRUITER}


@pytest.fixture()
def client(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    for t in TABLES:
        t.create(bind=engine, checkfirst=True)
    Session = sessionmaker(bind=engine, autoflush=True)
    monkeypatch.setattr(lc_api, "db_engine", engine)
    monkeypatch.setattr(lc_api, "_tables_ready", True)

    def _db():
        db = Session()
        try:
            yield db
        finally:
            db.close()

    sent = []
    import app.services.email_service as email_service
    monkeypatch.setattr(email_service, "send_email", lambda to, subject, body, **kw: (sent.append((to, subject)) or (True, "sent")))

    app = FastAPI()
    app.include_router(lc_api.router)
    app.dependency_overrides[get_db] = _db
    app.dependency_overrides[get_current_user] = lambda: state["user"]
    state["user"] = RECRUITER
    c = TestClient(app)
    c.sent = sent
    return c


ROUNDS = [
    {"id": "screen", "label": "Resume screening", "kind": "ai", "passMark": 65, "remind": False},
    {"id": "tech", "label": "Technical round", "kind": "human"},
]


def make_company(c, rounds=ROUNDS, prep=None):
    body = {"id": "acme", "name": "Acme Fintech", "industry": "Fintech", "rounds": rounds,
            "recruiter": {"name": "Riya", "email": "riya@acme.com", "phone": "+91 98765 43210"},
            "prep": prep or {"roles": {"Frontend Engineer": {"skills": ["React"]}}, "shareInterviewers": False,
                             "interviewers": ["Secret Panelist"]}}
    r = c.post("/lifecycle/clients", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def make_candidate(c, **kw):
    body = {"name": "Priya Raman", "role": "Frontend Engineer", "clientId": "acme", "email": "priya@mail.com", "phone": "+91 99999 99999", **kw}
    r = c.post("/lifecycle/candidates", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_only_recruiters_reach_the_pipeline(client):
    state["user"] = CANDIDATE
    assert client.get("/lifecycle/bootstrap").status_code == 403


def test_company_rounds_are_namespaced_validated_and_replaceable(client):
    co = make_company(client)
    assert [r["id"] for r in co["rounds"]] == ["acme-screen", "acme-tech"]
    assert client.post("/lifecycle/clients", json={"id": "z", "name": "acme fintech"}).status_code == 409
    bad = client.put("/lifecycle/clients/acme/rounds", json={"rounds": [{"id": "x", "label": "Offer", "kind": "human"}]})
    assert bad.status_code == 400 and "fixed stage" in bad.json()["detail"]
    ok = client.put("/lifecycle/clients/acme/rounds", json={"rounds": [{"id": "acme-hr", "label": "HR round", "kind": "human"}]})
    assert [r["label"] for r in ok.json()["rounds"]] == ["HR round"]


def test_a_recruiter_cannot_touch_another_recruiters_data(client):
    make_company(client)
    cid = make_candidate(client)["id"]
    state["user"] = OTHER_RECRUITER
    assert client.post(f"/lifecycle/candidates/{cid}/run-ai").status_code == 404
    assert client.put("/lifecycle/clients/acme/rounds", json={"rounds": []}).status_code == 404
    assert client.get("/lifecycle/bootstrap").json()["candidates"] == []


def test_ai_round_waits_for_a_real_result_then_decides_by_pass_mark(client):
    make_company(client)
    cid = make_candidate(client)["id"]
    r = client.post(f"/lifecycle/candidates/{cid}/run-ai").json()
    assert (r["action"], r["candidate"]["stageId"]) == ("advanced", "acme-screen")  # Applied -> first round
    r = client.post(f"/lifecycle/candidates/{cid}/run-ai").json()
    assert r["action"] == "waiting"  # no score recorded: the server never invents one
    ev = client.post(f"/lifecycle/candidates/{cid}/evaluate", json={"round": "acme-screen", "answers": [
        {"question": "How do you speed up a slow SQL query?", "answer": "I add an index because it avoids a full scan, for example on user_id.",
         "concepts": [{"name": "indexes", "syn": ["index"]}]}]}).json()
    assert ev["score"] >= 65 and ev["action"] == "advanced"
    assert ev["candidate"]["stageId"] == "acme-tech" and ev["candidate"]["scores"]["acme-screen"] == ev["score"]
    assert ev["feedback"]["strengths"]


def test_failing_the_pass_mark_closes_the_application_and_notifies(client):
    make_company(client)
    cid = make_candidate(client, stageId="acme-screen")["id"]
    ev = client.post(f"/lifecycle/candidates/{cid}/evaluate", json={"round": "acme-screen", "answers": [
        {"question": "Explain indexing", "answer": "Maybe, I think, not sure.", "concepts": [{"name": "indexes", "syn": ["index"]}]}]}).json()
    assert ev["action"] == "rejected" and ev["candidate"]["status"] == "rejected"
    assert any("priya@mail.com" == to for to, _ in client.sent)


def test_offer_must_be_signed_and_onboarding_completed_before_hired(client):
    make_company(client, rounds=[])
    cid = make_candidate(client, stageId="offer")["id"]
    assert client.post(f"/lifecycle/candidates/{cid}/advance", json={}).status_code == 409  # no offer signed
    assert client.post(f"/lifecycle/candidates/{cid}/offer/send").status_code == 409        # not drafted
    offer = client.post(f"/lifecycle/candidates/{cid}/offer", json={"ctc": "18 LPA", "joiningDate": "2027-02-01"}).json()
    assert offer["status"] == "draft" and "Priya Raman" in offer["letter"] and "18 LPA" in offer["letter"]
    assert client.post(f"/lifecycle/candidates/{cid}/offer/send").json()["status"] == "sent"
    signed = client.post(f"/lifecycle/candidates/{cid}/offer/sign", json={"name": "Priya Raman"}).json()
    assert signed["offer"]["status"] == "signed"
    assert signed["stageId"] == "onboarding" and signed["onboarding"]["complete"] is False  # autopilot moved it on

    assert client.post(f"/lifecycle/candidates/{cid}/onboarding/complete").status_code == 409
    items = client.get(f"/lifecycle/candidates/{cid}/onboarding").json()["checklist"]
    for it in items:
        assert client.patch(f"/lifecycle/candidates/{cid}/onboarding/items/{it['id']}", json={"verified": True}).status_code == 409
        client.patch(f"/lifecycle/candidates/{cid}/onboarding/items/{it['id']}", json={"received": True})
        client.patch(f"/lifecycle/candidates/{cid}/onboarding/items/{it['id']}", json={"verified": True})
    assert client.post(f"/lifecycle/candidates/{cid}/onboarding/complete").status_code == 409  # no welcome kit yet
    client.post(f"/lifecycle/candidates/{cid}/onboarding/welcome-kit")
    done = client.post(f"/lifecycle/candidates/{cid}/onboarding/complete").json()
    assert done["status"] == "hired"


def test_declining_the_offer_closes_the_application(client):
    make_company(client, rounds=[])
    cid = make_candidate(client, stageId="offer")["id"]
    client.post(f"/lifecycle/candidates/{cid}/offer", json={"ctc": "10 LPA", "joiningDate": "2027-02-01"})
    client.post(f"/lifecycle/candidates/{cid}/offer/send")
    out = client.post(f"/lifecycle/candidates/{cid}/offer/sign", json={"name": "Priya Raman", "accept": False}).json()
    assert out["status"] == "rejected"


def test_extra_round_for_one_candidate_only(client):
    make_company(client)
    a, b = make_candidate(client)["id"], make_candidate(client, name="Arjun", email="a@mail.com")["id"]
    r = client.post(f"/lifecycle/candidates/{a}/rounds", json={"label": "Panel round", "kind": "human"})
    assert r.status_code == 200 and r.json()["addedRounds"][0]["label"] == "Panel round"
    assert client.post(f"/lifecycle/candidates/{a}/rounds", json={"label": "panel round", "kind": "human"}).status_code == 400
    assert client.get("/lifecycle/bootstrap").json()["candidates"][0]["id"] in (a, b)
    other = next(x for x in client.get("/lifecycle/bootstrap").json()["candidates"] if x["id"] == b)
    assert other["addedRounds"] == []


def test_sync_rejects_a_stage_outside_the_pipeline_and_ignores_server_owned_fields(client):
    make_company(client)
    cid = make_candidate(client)["id"]
    cand = client.get("/lifecycle/bootstrap").json()["candidates"][0]
    assert client.put(f"/lifecycle/candidates/{cid}", json={**cand, "stageId": "nonsense"}).status_code == 400
    ok = client.put(f"/lifecycle/candidates/{cid}", json={**cand, "offer": {"status": "signed"}, "clientId": "hijack"}).json()
    assert ok["clientId"] == "acme" and "offer" not in ok


def test_hints_to_structured_feedback_and_validation(client):
    make_company(client)
    cid = make_candidate(client, stageId="acme-tech")["id"]
    assert client.post(f"/lifecycle/candidates/{cid}/feedback/hints", json={"round": "acme-tech", "hints": []}).status_code == 400
    out = client.post(f"/lifecycle/candidates/{cid}/feedback/hints", json={"round": "acme-tech", "hints": ["Strong communication", "Weak in system design"]}).json()
    assert out["feedback"]["weaknesses"] and out["feedback"]["strengths"] and out["version"] == 1


def test_messages_are_recorded_and_listed_per_round(client):
    make_company(client)
    cid = make_candidate(client)["id"]
    assert client.post(f"/lifecycle/candidates/{cid}/messages", json={"channels": ["fax"], "title": "Hi", "body": "x"}).status_code == 400
    r = client.post(f"/lifecycle/candidates/{cid}/messages", json={"channels": ["email", "whatsapp"], "title": "Hello", "body": "Welcome", "round": "applied"})
    assert r.json()["delivery"]["email"] == "sent" and r.json()["delivery"]["whatsapp"] == "no provider configured"
    msgs = client.get(f"/lifecycle/candidates/{cid}/communications", params={"round": "applied"}).json()["messages"]
    assert any(m["type"] == "manual" and m["email"]["to"] == "priya@mail.com" for m in msgs)


def test_company_can_switch_off_candidate_notifications(client):
    make_company(client)
    client.patch("/lifecycle/clients/acme", json={"notifyWhatsApp": False, "notifyEmail": False})
    cid = make_candidate(client)["id"]
    assert client.get(f"/lifecycle/candidates/{cid}/communications").json()["messages"] == []
    assert client.sent == []


def test_reminders_are_listed_sent_once_per_schedule_and_logged(client):
    make_company(client)
    cid = make_candidate(client)["id"]
    client.put("/lifecycle/reminders/settings", json={"enabled": True, "types": {"review": {"on": True, "dueAfter": 0, "lead": 0, "every": 24, "max": 2}}})
    data = client.get("/lifecycle/reminders").json()
    assert data["history"] and data["history"][0]["type"] == "review"  # due immediately, sent by the poll
    again = client.get("/lifecycle/reminders").json()
    assert len(again["history"]) == 1  # not repeated before the interval
    assert any(to == "riya@acme.com" for to, _ in client.sent)
    bad = client.put("/lifecycle/reminders/settings", json={"enabled": True, "types": {"review": {"on": True, "dueAfter": 0, "lead": 0, "every": 24, "max": 99}}})
    assert bad.status_code == 400


def test_autopilot_run_processes_only_ai_run_stages(client):
    make_company(client)
    make_candidate(client)                       # at Applied
    make_candidate(client, name="B", email="b@mail.com", stageId="acme-tech")  # human round
    out = client.post("/lifecycle/autopilot/run").json()
    assert out["processed"] == 1 and out["results"][0]["action"] == "advanced"


def test_portal_apply_progress_and_privacy(client):
    make_company(client)
    state["user"] = CANDIDATE
    jobs = client.get("/lifecycle/portal/jobs").json()
    assert {"clientId": "acme", "company": "Acme Fintech", "role": "Frontend Engineer"} in jobs
    body = {"clientId": "acme", "role": "Frontend Engineer", "name": "Priya Raman", "email": "priya@mail.com", "resumeFile": "cv.pdf"}
    assert client.post("/lifecycle/portal/apply", json={**body, "role": "CEO"}).status_code == 404
    assert client.post("/lifecycle/portal/apply", json=body).status_code == 200
    assert client.post("/lifecycle/portal/apply", json=body).status_code == 409  # one application per role
    me = client.get("/lifecycle/portal/me").json()
    assert len(me) == 1 and me[0]["company"] == "Acme Fintech"
    assert me[0]["stageId"] == "acme-screen"  # autopilot moved it past Applied
    assert [s["state"] for s in me[0]["steps"]][:2] == ["done", "current"]
    assert "interviewers" not in me[0]["prep"]  # the company didn't allow sharing interviewers
    # recruiter side sees it
    state["user"] = RECRUITER
    assert client.get("/lifecycle/bootstrap").json()["candidates"][0]["email"] == "priya@mail.com"


def test_screen_driven_changes_can_still_notify_through_the_server(client):
    make_company(client)
    cid = make_candidate(client)["id"]
    n = len(client.sent)
    ok = client.post(f"/lifecycle/candidates/{cid}/notify", json={"kind": "scheduled", "extra": {"round": "Technical round", "slot": "Mon 10:00", "platform": "Google Meet", "link": "https://meet.google.com/a-b-c"}}).json()
    assert ok["sent"] is True and len(client.sent) == n + 1
    assert client.post(f"/lifecycle/candidates/{cid}/notify", json={"kind": "bogus"}).status_code == 400
    client.patch("/lifecycle/clients/acme", json={"notifyWhatsApp": False, "notifyEmail": False})
    assert client.post(f"/lifecycle/candidates/{cid}/notify", json={"kind": "rejected"}).json()["sent"] is False
