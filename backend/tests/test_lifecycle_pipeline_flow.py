"""One candidate through every round type, from portal application to Hired."""
from tests.test_lifecycle_api import CANDIDATE, RECRUITER, client, make_company, state  # noqa: F401

ROUNDS = [
    {"id": "screen", "label": "AI test", "kind": "ai", "passMark": 60},
    {"id": "task", "label": "Take-home", "kind": "assignment", "passMark": 60},
    {"id": "hr", "label": "HR round", "kind": "human"},
]


def _apply(c):
    make_company(c, rounds=ROUNDS)
    state["user"] = CANDIDATE
    r = c.post("/lifecycle/portal/apply", json={"clientId": "acme", "role": "Frontend Engineer", "name": "Priya Raman",
                                                "email": "priya@mail.com", "phone": "+91 99999 99999"})
    assert r.status_code == 200, r.text
    state["user"] = RECRUITER
    return r.json()["id"]


def _ok(r):
    assert r.status_code == 200, r.text
    return r.json()


def test_apply_to_hired(client):
    url = f"/lifecycle/candidates/{_apply(client)}"
    assert _ok(client.post(f"{url}/score", json={"score": 80}))["candidate"]["stageId"].endswith("task")
    assert _ok(client.post(f"{url}/score", json={"score": 75}))["candidate"]["stageId"].endswith("hr")
    assert client.post(f"{url}/score", json={"score": 90}).status_code == 409  # human round: no score
    assert _ok(client.post(f"{url}/advance", json={}))["stageId"] == "offer"
    _ok(client.post(f"{url}/offer", json={"ctc": "8 LPA", "joiningDate": "2027-02-01"}))
    _ok(client.post(f"{url}/offer/send"))
    assert _ok(client.post(f"{url}/offer/sign", json={"name": "Priya Raman"}))["stageId"] == "onboarding"
    for item in _ok(client.get(f"{url}/onboarding"))["checklist"]:
        _ok(client.patch(f"{url}/onboarding/items/{item['id']}", json={"received": True, "verified": True}))
    _ok(client.post(f"{url}/onboarding/welcome-kit"))
    _ok(client.post(f"{url}/onboarding/complete"))
    assert _ok(client.get("/lifecycle/bootstrap"))["candidates"][0]["status"] == "hired"


def test_low_score_closes_application(client):
    url = f"/lifecycle/candidates/{_apply(client)}"
    out = _ok(client.post(f"{url}/score", json={"score": 20}))
    assert out["action"] == "rejected" and out["candidate"]["status"] == "rejected"


def test_resume_upload_and_download(client, monkeypatch, tmp_path):
    from app.lifecycle import api as lc_api
    monkeypatch.setattr(lc_api, "RESUME_DIR", tmp_path)
    make_company(client, rounds=ROUNDS)
    assert client.post("/lifecycle/portal/resume", files={"file": ("x.exe", b"x")}).status_code == 400
    name = _ok(client.post("/lifecycle/portal/resume", files={"file": ("cv.pdf", b"%PDF-1")}))["resumeFile"]
    cand = _ok(client.post("/lifecycle/candidates", json={"name": "A B", "role": "Frontend Engineer", "clientId": "acme",
                                                          "profile": {"resumeFile": name}, "imported": True}))
    assert client.get(f"/lifecycle/candidates/{cand['id']}/resume").content == b"%PDF-1"
    assert not client.sent


def test_resume_screening_is_advisory(client, monkeypatch, tmp_path):
    from app.lifecycle import api as lc_api
    from app.services import resume_parsing, resume_service
    monkeypatch.setattr(lc_api, "RESUME_DIR", tmp_path)
    monkeypatch.setattr(resume_parsing, "parse_ai", lambda text: None)  # no OpenAI call in tests
    monkeypatch.setattr(resume_service, "extract_resume_text", lambda data: "React developer")
    make_company(client, rounds=ROUNDS, prep={"roles": {"Frontend Engineer": {"skills": ["React", "Docker"]}}})
    name = _ok(client.post("/lifecycle/portal/resume", files={"file": ("cv.pdf", b"%PDF-1")}))["resumeFile"]
    cand = _ok(client.post("/lifecycle/candidates", json={"name": "A B", "role": "Frontend Engineer", "clientId": "acme",
                                                          "profile": {"resumeFile": name}}))
    out = _ok(client.post(f"/lifecycle/candidates/{cand['id']}/screen"))
    assert out["matched"] == ["React"] and out["missing"] == ["Docker"]
    after = _ok(client.get("/lifecycle/bootstrap"))["candidates"][0]
    assert after["stageId"] == "applied" and after["status"] == "active"


def test_resume_round_scores_itself_and_moves_on(client, monkeypatch, tmp_path):
    from app.lifecycle import api as lc_api
    from app.services import resume_parsing, resume_service
    monkeypatch.setattr(lc_api, "RESUME_DIR", tmp_path)
    monkeypatch.setattr(resume_parsing, "parse_ai", lambda text: None)
    monkeypatch.setattr(resume_service, "extract_resume_text", lambda data: "React and Docker developer")
    rounds = [{"id": "res", "label": "Resume Screening", "kind": "ai", "passMark": 50}, {"id": "hr", "label": "HR round", "kind": "human"}]
    make_company(client, rounds=rounds, prep={"roles": {"Frontend Engineer": {"skills": ["React", "Docker"]}}})
    name = _ok(client.post("/lifecycle/portal/resume", files={"file": ("cv.pdf", b"%PDF-1")}))["resumeFile"]
    cand = _ok(client.post("/lifecycle/candidates", json={"name": "A B", "role": "Frontend Engineer", "clientId": "acme",
                                                          "profile": {"resumeFile": name}}))
    url = f"/lifecycle/candidates/{cand['id']}"
    assert _ok(client.post(f"{url}/run-ai"))["candidate"]["stageId"].endswith("res")   # applied -> resume round
    out = _ok(client.post(f"{url}/run-ai"))                                           # resume scored from the file
    assert out["action"] == "advanced" and out["candidate"]["stageId"].endswith("hr")
