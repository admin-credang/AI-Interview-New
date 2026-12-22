"""TalentFlow integration: sign-up roles, portal ownership, table setup, old-pipeline import, calendar sync."""
import base64
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import app.models.interview_configuration  # noqa: F401
from app import recruitment
from app.api import portal
from app.api.auth.auth import create_access_token, register
from app.api.recruit_import import preview, run_import
from app.lifecycle import api as lc_api
from app.lifecycle.models import LcCandidate, LcClient, LcOffer, LcOnboarding, LcRound
from app.models.application import Application
from app.models.base import Base
from app.models.candidate import Candidate, CandidateActivity
from app.models.company import Company
from app.models.job import Job
from app.models.recruit_extra import ApplicationRound
from app.models.recruit_flow import InterviewSchedule, Offer, OnboardingTask, PipelineStage
from app.models.user import User
from app.schemas.user import UserCreate
from app.services import email_ownership, recruit_flow


@pytest.fixture()
def db():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    event.listen(engine, "connect", lambda c, _r: c.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex))
    Base.metadata.create_all(engine)
    with sessionmaker(bind=engine, expire_on_commit=False)() as session:
        yield session


def person(db, email, role="candidate", **kw):
    u = User(id=uuid.uuid4(), name=email.split("@")[0].title(), email=email, role=role, **kw)
    db.add(u)
    db.commit()
    return u


# ---------------------------------------------------------------- roles

def test_nobody_can_register_as_admin(db):
    with pytest.raises(HTTPException) as exc:
        register(UserCreate(name="Eve", email="eve@example.com", password="password1", role="admin"), db)
    assert exc.value.status_code == 400
    assert register(UserCreate(name="Riya", email="riya@example.com", password="password1", role="interviewer"), db).role == "interviewer"


# ---------------------------------------------------------------- portal ownership

def recruiter_added(db, email):
    hr = person(db, "hr@acme.com", "interviewer")
    co = Company(id=uuid.uuid4(), name="Acme", created_by=hr.id)
    db.add(co)
    db.flush()
    cand = Candidate(id=uuid.uuid4(), company_id=co.id, name="Priya", email=email, created_by=hr.id)
    db.add(cand)
    db.commit()
    return cand


def test_password_account_must_confirm_its_address(db):
    cand = recruiter_added(db, "priya@mail.com")
    impostor = person(db, "priya@mail.com", password_hash="x")
    assert portal.my_candidates(db, impostor) == []
    assert cand.user_id is None

    mails = []
    with mock.patch("app.services.email_service.send_email", lambda to, s, body, **kw: (mails.append((to, body)), (True, "ok"))[1]):
        assert portal.request_verification(db, impostor)["status"] == "sent"
        with pytest.raises(HTTPException) as exc:  # no mail flooding
            portal.request_verification(db, impostor)
    assert exc.value.status_code == 429
    assert mails[0][0] == "priya@mail.com"
    token = mails[0][1].split("?verify=")[1].split()[0]

    other = person(db, "other@mail.com", password_hash="x")
    for user, bad in ((other, token), (impostor, create_access_token(str(impostor.id)))):
        with pytest.raises(HTTPException):
            email_ownership.confirm(db, user, bad)
    portal.confirm_verification(portal.VerifyIn(token=token), db, impostor)
    assert [c.id for c in portal.my_candidates(db, impostor)] == [cand.id]


@pytest.mark.parametrize("proof", [{"google_id": "g1", "password_hash": "x"}, {"password_hash": None}])
def test_google_and_invited_accounts_are_linked_directly(db, proof):
    cand = recruiter_added(db, "priya@mail.com")
    assert [c.id for c in portal.my_candidates(db, person(db, "priya@mail.com", **proof))] == [cand.id]


def test_portals_are_for_candidates_only(db):
    hr = person(db, "x@acme.com", "interviewer")
    for call in (lambda: portal.my_candidates(db, hr), lambda: lc_api.candidate_user(hr)):
        with mock.patch.object(lc_api, "ensure_tables"), pytest.raises(HTTPException) as exc:
            call()
        assert exc.value.status_code == 403


# ---------------------------------------------------------------- tables and paths

def test_tables_are_created_in_dependency_order_and_repeatable():
    engine = create_engine("sqlite://", poolclass=StaticPool)
    recruitment.create_tables(engine)
    recruitment.create_tables(engine)
    seen = set()
    for t in recruitment.tables():
        parents = {fk.column.table.name for fk in t.foreign_keys} - {"users", "interviews", t.name}
        assert parents <= seen, f"{t.name} is created before {parents - seen}"
        seen.add(t.name)


def test_every_recruitment_route_survives_the_prefix_middleware():
    from app.main import app

    paths = list(app.openapi()["paths"])
    ats = [p for p in paths if p.startswith("/api/")]
    assert len(ats) > 50
    assert [p for p in ats if not recruitment.is_recruitment_path(p)] == []
    assert not any(p.startswith("/talentflow") for p in paths)


# ---------------------------------------------------------------- old pipeline import

PDF = b"%PDF-1.4 not really readable"


@pytest.fixture()
def old(db, tmp_path):
    hr = person(db, "riya@acme.com", "interviewer")
    db.add(LcClient(id="acme", owner_id=hr.id, name="Acme Fintech", industry="Fintech", recruiter={"name": "Riya", "email": "riya@acme.com"},
                    prep={"roles": {"Frontend Engineer": {"skills": "React, CSS"}, "Designer": {}}}))
    for i, (rid, label, kind, mark) in enumerate((("r1", "Aptitude test", "ai", 65), ("r2", "AI video", "aiVideo", 70), ("r3", "Tech panel", "human", None))):
        db.add(LcRound(id=rid, client_id="acme", position=i, label=label, kind=kind, pass_mark=mark))
    name = "a" * 32 + ".pdf"
    (tmp_path / name).write_bytes(PDF)
    tomorrow = (datetime.now(timezone.utc) + timedelta(days=2)).strftime("%Y-%m-%d")

    def cand(cid, email, stage, status="active", **data):
        db.add(LcCandidate(id=cid, owner_id=hr.id, client_id="acme", name=cid.title(), email=email, role="Frontend Engineer",
                           stage_id=stage, status=status, data=data))
    cand("asha", "asha@x.com", "r2", scores={"r1": 81}, profile={"resumeFile": name},
         history=[{"text": "Moved to AI video", "by": "ai", "at": "2026-12-01T10:00:00+00:00"}, {"text": "Applied", "by": "ai", "at": "2026-11-30T10:00:00+00:00"}])
    cand("bala", "bala@x.com", "offer")
    cand("chitra", "chitra@x.com", "onboarding")
    cand("dev", "dev@x.com", "r1", "rejected")
    cand("esha", None, "applied")
    cand("farah", "farah@x.com", "extra", addedRounds=[{"id": "extra", "label": "Culture chat", "kind": "human", "after": "r3"}],
         meeting={"platform": "gmeet", "date": tomorrow, "time": "10:30", "duration": 45, "link": "https://meet.google.com/abc-defg-hij"})
    db.flush()
    db.add(LcOffer(candidate_id="bala", status="sent", designation="Senior Engineer", ctc="18 LPA", joining_date="2027-02-01", letter="Dear Bala"))
    db.add(LcOffer(candidate_id="chitra", status="signed", ctc="12 LPA", signed_name="Chitra", letter="Dear Chitra"))
    db.add(LcOnboarding(candidate_id="chitra", checklist=[{"id": "id_proof", "label": "ID proof", "received": True, "verified": True},
                                                          {"id": "bank", "label": "Bank details", "received": True, "verified": False},
                                                          {"id": "edu", "label": "Education", "received": False, "verified": False}]))
    db.commit()
    with mock.patch.object(lc_api, "RESUME_DIR", tmp_path):
        yield hr


def test_import_keeps_everything_and_never_duplicates(db, old):
    before = [(c.id, c.stage_id, c.status, dict(c.data)) for c in db.query(LcCandidate).all()]
    pv = preview(db, old)
    assert (pv["totals"]["companies"], pv["totals"]["candidates"], pv["no_email"]) == (1, 5, ["Esha"])
    with mock.patch("app.services.email_service.send_email", side_effect=AssertionError("import must not e-mail")):
        made = run_import(db, old)
        again = run_import(db, old)
    assert (made["companies"], made["jobs"], made["candidates"], made["applications"], made["resumes"]) == (1, 2, 5, 5, 1)
    assert made["no_email"] == ["Esha"]
    assert {again[k] for k in ("companies", "jobs", "candidates", "applications", "resumes")} == {0}
    assert [(c.id, c.stage_id, c.status, dict(c.data)) for c in db.query(LcCandidate).all()] == before

    stages = [s.name for s in db.query(PipelineStage).order_by(PipelineStage.position).all()]
    assert stages == ["Applied", "Aptitude test", "AI video", "Tech panel", "Offer", "Onboarding", "Hired", "Closed"]
    apps = {c.name: a for a, c in db.query(Application, Candidate).join(Candidate, Candidate.id == Application.candidate_id).all()}
    assert {n: (a.current_stage, a.status) for n, a in apps.items()} == {
        "Asha": ("ai_video", "active"), "Bala": ("offer", "active"), "Chitra": ("onboarding", "active"),
        "Dev": ("rejected", "rejected"), "Farah": ("x_culture_chat", "active")}
    assert db.query(Job).filter(Job.title == "Frontend Engineer").one().required_skills == ["React", "CSS"]
    assert db.query(ApplicationRound).one().after_key == "tech_panel"

    asha = db.query(Candidate).filter(Candidate.name == "Asha").one()
    assert asha.resume_data == PDF
    log = [x.message for x in db.query(CandidateActivity).filter(CandidateActivity.candidate_id == asha.id).all()]
    assert {"Applied", "Moved to AI video", "Aptitude test: 81/100 (previous pipeline)"} <= set(log)
    offers = {o.job_title: o for o in db.query(Offer).all()}
    assert offers["Senior Engineer"].status == "sent" and "18 LPA" in offers["Senior Engineer"].letter
    assert offers["Frontend Engineer"].status == "accepted"
    assert [t.status for t in db.query(OnboardingTask).order_by(OnboardingTask.position)] == ["approved", "submitted", "pending"]
    meeting = db.query(InterviewSchedule).one()  # placeholder link is not carried over
    assert meeting.meeting_link is None and recruit_flow.aware(meeting.start_at).strftime("%H:%M") == "05:00"


# ---------------------------------------------------------------- calendar

def test_reschedule_moves_the_calendar_event_or_changes_nothing(db):
    from app.live_guard import google_calendar

    row = InterviewSchedule(id=uuid.uuid4(), calendar_event_id="ev1", created_by=uuid.uuid4(), duration_min=30,
                            start_at=datetime(2027, 1, 5, 9, tzinfo=timezone.utc))
    with mock.patch.object(recruit_flow, "_calendar_token", return_value="rt") as token, \
         mock.patch.object(google_calendar, "update_event") as update:
        recruit_flow.move_meet(db, row, ["a@x.com", "panel@x.com"])
        token.assert_called_once_with(db, row.created_by)  # the calendar of whoever scheduled it
        assert update.call_args.kwargs["end"] == datetime(2027, 1, 5, 9, 30, tzinfo=timezone.utc)
        assert update.call_args.kwargs["attendees"] == ["a@x.com", "panel@x.com"]
        update.side_effect = google_calendar.CalendarError("expired")
        with pytest.raises(HTTPException) as exc:
            recruit_flow.move_meet(db, row, ["a@x.com"])
    assert exc.value.status_code == 502


def test_old_pipeline_never_invents_a_meeting_link(db):
    d = {"name": "A", "role": "R", "email": "a@x.com"}
    m = {"platform": "gmeet", "date": "2027-01-05", "time": "10:00", "duration": 30}
    hr = person(db, "r@acme.com", "interviewer")
    with pytest.raises(HTTPException) as exc:  # Google isn't connected
        lc_api._real_meeting_link(db, hr, d, m)
    assert "Connect Google" in exc.value.detail
    with pytest.raises(HTTPException):
        lc_api._real_meeting_link(db, hr, d, {**m, "platform": "teams"})
    assert lc_api._real_meeting_link(db, hr, d, {**m, "link": "https://teams.example/x"}) == "https://teams.example/x"


def test_apply_cannot_overwrite_a_profile_owned_by_someone_else(db):
    cand = recruiter_added(db, "priya@mail.com")
    job = Job(id=uuid.uuid4(), company_id=cand.company_id, title="Dev", status="open", required_skills=[], created_by=cand.created_by)
    db.add(job)
    db.commit()
    body = portal.ApplyIn(job_id=job.id, filename="cv.pdf", content_base64=base64.b64encode(PDF).decode())
    with mock.patch.object(portal.extra, "settings_for", return_value={"careers_page": True}), pytest.raises(HTTPException) as exc:
        portal.apply(body, db, person(db, "priya@mail.com", password_hash="x"))
    assert exc.value.status_code == 403
    assert db.get(Candidate, cand.id).resume_filename is None


# ---------------------------------------------------------------- resumes straight into the pipeline

def test_resume_becomes_a_scored_candidate_once(db):
    from app.api import pipeline
    from app.services import resume_parsing, resume_service

    cand = recruiter_added(db, "someone@mail.com")
    hr = db.get(User, cand.created_by)
    job = Job(id=uuid.uuid4(), company_id=cand.company_id, title="Dev", status="open", required_skills=["Python", "Go"], created_by=hr.id)
    db.add(job)
    db.commit()
    text = {"value": "Asha Rao\nasha@mail.com\nPython developer, 3 years"}
    body = pipeline.ResumeIntakeIn(filename="asha.pdf", content_base64=base64.b64encode(PDF).decode())
    with mock.patch.object(resume_service, "extract_resume_text", lambda _d: text["value"]), \
         mock.patch("app.api.candidates.extract_resume_text", lambda _d: text["value"]), \
         mock.patch.object(resume_parsing, "parse_ai", return_value=None):
        out = pipeline.add_resume(job.id, body, db, hr)
        assert (out["name"], out["email"], out["match_score"]) == ("Asha Rao", "asha@mail.com", 50)
        assert out["match_details"]["missing"] == ["Go"]
        with pytest.raises(HTTPException) as exc:
            pipeline.add_resume(job.id, body, db, hr)
        assert exc.value.status_code == 409

        text["value"] = "Resume without contact details, Python"
        with pytest.raises(HTTPException) as exc:
            pipeline.add_resume(job.id, body, db, hr)
        assert exc.value.status_code == 422 and "e-mail" in exc.value.detail
        assert pipeline.add_resume(job.id, body.model_copy(update={"email": "typed@mail.com"}), db, hr)["email"] == "typed@mail.com"

        with pytest.raises(HTTPException) as exc:  # another recruiter's job
            pipeline.add_resume(job.id, body, db, person(db, "rival@x.com", "interviewer"))
        assert exc.value.status_code == 404
