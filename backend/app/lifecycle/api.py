"""Candidate-lifecycle API (prefix /lifecycle).

The first group of routes is the contract the CandidateLifecycleAI screen already speaks
(bootstrap, clients, rounds, candidates, meetings, messages, reminders). The second group
adds the processes the server now owns: run-AI / autopilot, advance / reject, extra rounds,
evaluation + feedback, OfferGen, OnboardBot and the candidate portal.
"""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from types import SimpleNamespace
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from fastapi import File, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.auth.auth import get_current_user
from app.database import engine as db_engine, get_db
from app.models.user import User
from app.services.email_ownership import owns_email

from . import engine as lc
from .models import (
    TABLES, LcCandidate, LcClient, LcNotification, LcOffer, LcOnboarding, LcReminderLog, LcRound, LcSettings,
)

router = APIRouter(prefix="/lifecycle", tags=["Candidate lifecycle"])

RECRUITER_ROLES = {"interviewer", "admin"}
CHANNELS = {"email", "whatsapp", "sms", "inapp"}
CANDIDATE_COLUMNS = ("id", "name", "email", "phone", "role", "clientId", "stageId", "status")
SERVER_OWNED = ("offer", "onboarding")  # live in their own tables
DEFAULT_AUTOMATION = {
    "autopilot": True,
    "mockScoring": False,  # True = deterministic demo scores for AI rounds that have no real result yet
    "channels": {"email": True, "sms": False, "whatsapp": True, "inapp": True},
    "tools": {"proctoring": True, "sentiment": True, "biasGuard": True, "autoSchedule": True, "aiFeedback": True, "plagiarism": True},
}

_tables_ready = False


def ensure_tables() -> None:
    global _tables_ready
    if _tables_ready:
        return
    for table in TABLES:
        table.create(bind=db_engine, checkfirst=True)
    _tables_ready = True


def _uid() -> str:
    return uuid.uuid4().hex[:12]


def recruiter_user(user: User = Depends(get_current_user)) -> User:
    ensure_tables()
    if user.role not in RECRUITER_ROLES:
        raise HTTPException(403, "Only recruiters can use the hiring pipeline.")
    return user


def _bad(msg: str, code: int = 400):
    raise HTTPException(code, msg)


# --------------------------------------------------------------------------
# Serialisation
# --------------------------------------------------------------------------

def _round_out(r: LcRound) -> dict:
    out = {"id": r.id, "label": r.label, "kind": r.kind}
    if lc.KINDS[r.kind]["scored"]:
        out["passMark"] = r.pass_mark if r.pass_mark is not None else 60
    if r.remind is False:
        out["remind"] = False
    if r.interview_id:
        out["interviewId"] = str(r.interview_id)
    return out


def _client_out(cl: LcClient, rounds: list[LcRound]) -> dict:
    return {"id": cl.id, "name": cl.name, "industry": cl.industry, "notifyWhatsApp": cl.notify_whatsapp,
            "notifyEmail": cl.notify_email, "recruiter": cl.recruiter or {}, "prep": cl.prep,
            "rounds": [_round_out(r) for r in sorted(rounds, key=lambda x: x.position)]}


def _clients(db: Session, owner: uuid.UUID) -> dict[str, dict]:
    clients = db.query(LcClient).filter(LcClient.owner_id == owner).all()
    rounds = db.query(LcRound).filter(LcRound.client_id.in_([c.id for c in clients] or [""])).all()
    return {c.id: _client_out(c, [r for r in rounds if r.client_id == c.id]) for c in clients}


def _offer_out(o: LcOffer | None) -> dict | None:
    if not o:
        return None
    return {"status": o.status, "designation": o.designation, "ctc": o.ctc, "joiningDate": o.joining_date,
            "letter": o.letter, "sentAt": o.sent_at.isoformat() if o.sent_at else None,
            "signedAt": o.signed_at.isoformat() if o.signed_at else None, "signedName": o.signed_name}


def _onboarding_out(o: LcOnboarding | None) -> dict | None:
    if not o:
        return None
    return {"checklist": o.checklist, "welcomeKit": o.welcome_kit, "dayOnePlan": o.day_one_plan,
            "complete": o.complete, "startedAt": o.started_at.isoformat() if o.started_at else None}


def _cand_dict(db: Session, row: LcCandidate) -> dict:
    d = dict(row.data or {})
    d.update(id=row.id, name=row.name, email=row.email, phone=row.phone, role=row.role,
             clientId=row.client_id, stageId=row.stage_id, status=row.status)
    d.setdefault("scores", {})
    d.setdefault("history", [])
    d.setdefault("addedRounds", [])
    offer = _offer_out(db.get(LcOffer, row.id))
    onboarding = _onboarding_out(db.get(LcOnboarding, row.id))
    if offer:
        d["offer"] = offer
    if onboarding:
        d["onboarding"] = onboarding
    return d


def _store(row: LcCandidate, d: dict) -> None:
    row.name, row.email, row.phone, row.role = d["name"], d.get("email"), d.get("phone"), d["role"]
    row.stage_id, row.status = d["stageId"], d["status"]
    row.data = {k: v for k, v in d.items() if k not in CANDIDATE_COLUMNS and k not in SERVER_OWNED}


def _own_candidate(db: Session, user: User, cid: str) -> LcCandidate:
    row = db.get(LcCandidate, cid)
    if not row or row.owner_id != user.id:
        _bad("Candidate not found.", 404)
    return row


def _settings(db: Session, owner: uuid.UUID) -> LcSettings:
    s = db.get(LcSettings, owner)
    if not s:
        s = LcSettings(owner_id=owner, automation=DEFAULT_AUTOMATION, reminder_settings=lc.default_reminder_settings())
        try:
            with db.begin_nested():
                db.add(s)
        except IntegrityError:  # another request from the same new account created it first
            s = db.get(LcSettings, owner)
    return s


def _automation(db: Session, owner: uuid.UUID) -> dict:
    return {**DEFAULT_AUTOMATION, **(_settings(db, owner).automation or {})}


# --------------------------------------------------------------------------
# Notifications (the only place that sends)
# --------------------------------------------------------------------------

def _deliver(channels: list[str], cand: dict, client: dict | None, subject: str, text: str) -> dict:
    """Send on each channel. Email uses the project's mail service; WhatsApp / SMS have no provider yet."""
    status: dict[str, str] = {}
    for ch in channels:
        if ch == "email":
            if not cand.get("email"):
                status[ch] = "skipped: no email address"
                continue
            try:
                from app.services.email_service import send_email

                ok, info = send_email(cand["email"], subject, text, from_name=(client or {}).get("name"),
                                      reply_to=((client or {}).get("recruiter") or {}).get("email") or None)
                status[ch] = "sent" if ok else f"not sent: {info}"
            except Exception as exc:  # noqa: BLE001 - sending must never break the pipeline
                status[ch] = f"not sent: {exc}"
        elif ch == "inapp":
            status[ch] = "sent"
        else:
            status[ch] = "no provider configured"
    return status


def _record_notification(db: Session, owner: uuid.UUID, cand: dict, client: dict | None, *, subject: str, text: str,
                         channels: list[str], manual: bool = False, resent_from: str | None = None,
                         round_: str | None = None) -> LcNotification:
    n = LcNotification(id=_uid(), owner_id=owner, candidate_id=cand["id"], round=round_ or cand.get("stageId"),
                       channels=channels, subject=subject, text=text, manual=manual, resent_from=resent_from,
                       delivery=_deliver(channels, cand, client, subject, text))
    db.add(n)
    return n


def _notify(db: Session, owner: uuid.UUID, cand: dict, client: dict | None, kind: str, extra: dict | None = None):
    """Automatic round-update message, following the client's WhatsApp / Email switches."""
    base = [ch for ch, on in lc.notify_channels(client).items() if on]
    if not base:
        return None
    g = _automation(db, owner)["channels"]
    channels = [*base, *[k for k in ("sms", "inapp") if g.get(k)]]
    subject, text = lc.message_for(kind, cand, client, extra)
    return _record_notification(db, owner, cand, client, subject=subject, text=text, channels=channels)


def _after_move(db: Session, owner: uuid.UUID, row: LcCandidate, d: dict, client: dict | None, before: dict) -> dict:
    """Run side effects once a candidate has moved or been closed: onboarding record, notification."""
    if d["stageId"] == "onboarding" and not db.get(LcOnboarding, row.id):
        ob = lc.new_onboarding((d.get("offer") or {}).get("joiningDate"))
        db.add(LcOnboarding(candidate_id=row.id, checklist=ob["checklist"], welcome_kit=ob["welcomeKit"],
                            day_one_plan=ob["dayOnePlan"], complete=False))
        db.flush()
        d["onboarding"] = ob
    if d["status"] != before["status"] or d["stageId"] != before["stageId"]:
        kind = d["status"] if d["status"] in ("hired", "rejected") else d["stageId"]
        _notify(db, owner, d, client, kind)
    return d


# --------------------------------------------------------------------------
# Bootstrap, clients and rounds
# --------------------------------------------------------------------------

@router.get("/bootstrap")
def bootstrap(user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    clients = _clients(db, user.id)
    cands = db.query(LcCandidate).filter(LcCandidate.owner_id == user.id).order_by(LcCandidate.created_at.desc()).all()
    notifs = db.query(LcNotification).filter(LcNotification.owner_id == user.id).order_by(LcNotification.at.desc()).limit(200).all()
    s = _settings(db, user.id)
    db.commit()
    return {
        "clients": list(clients.values()),
        "candidates": [_cand_dict(db, r) for r in cands],
        "reminderSettings": s.reminder_settings,
        "settings": {**DEFAULT_AUTOMATION, **(s.automation or {})},
        "notifications": [{"id": n.id, "candidateId": n.candidate_id, "manual": n.manual, "resentFrom": n.resent_from,
                           "subject": n.subject, "text": n.text, "channels": n.channels,
                           "at": n.at.isoformat() if n.at else None, "round": n.round} for n in notifs],
    }


class ClientIn(BaseModel):
    id: str | None = None
    name: str = Field(min_length=1, max_length=120)
    industry: str | None = None
    rounds: list[dict] = []
    notifyWhatsApp: bool = True
    notifyEmail: bool = True
    recruiter: dict = {}
    prep: dict | None = None


def _write_rounds(db: Session, client_id: str, rounds: list[dict]) -> None:
    db.query(LcRound).filter(LcRound.client_id == client_id).delete()
    for i, r in enumerate(rounds):
        db.add(LcRound(id=r["id"], client_id=client_id, position=i, label=r["label"].strip(), kind=r["kind"],
                       pass_mark=r.get("passMark") if lc.KINDS[r["kind"]]["scored"] else None,
                       remind=r.get("remind") is not False))


@router.post("/clients")
def create_client(body: ClientIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    cid = body.id or _uid()
    if db.get(LcClient, cid):
        _bad("A client with this id already exists.", 409)
    if db.query(LcClient).filter(LcClient.owner_id == user.id, LcClient.name.ilike(body.name.strip())).first():
        _bad(f'"{body.name.strip()}" already exists.', 409)
    err = lc.validate_rounds(body.rounds, allow_empty=True) or (lc.validate_recruiter(body.recruiter) if body.recruiter else None)
    if err:
        _bad(err)
    db.add(LcClient(id=cid, owner_id=user.id, name=body.name.strip(), industry=body.industry,
                    notify_whatsapp=body.notifyWhatsApp, notify_email=body.notifyEmail,
                    recruiter=body.recruiter or {}, prep=body.prep))
    db.flush()
    # round ids are global primary keys: namespace them by client so two companies never collide
    rounds = [{**r, "id": r["id"] if r["id"].startswith(f"{cid}-") else f"{cid}-{r['id']}"} for r in body.rounds]
    _write_rounds(db, cid, rounds)
    db.commit()
    return _clients(db, user.id)[cid]


def _own_client(db: Session, user: User, client_id: str) -> LcClient:
    cl = db.get(LcClient, client_id)
    if not cl or cl.owner_id != user.id:
        _bad("Client not found.", 404)
    return cl


class RoundsIn(BaseModel):
    rounds: list[dict]


@router.put("/clients/{client_id}/rounds")
def save_rounds(client_id: str, body: RoundsIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    _own_client(db, user, client_id)
    err = lc.validate_rounds(body.rounds, allow_empty=True)
    if err:
        _bad(err)
    for r in body.rounds:
        existing = db.get(LcRound, r["id"])
        if existing and existing.client_id != client_id:
            _bad(f'Round id "{r["id"]}" belongs to another client.', 409)
    _write_rounds(db, client_id, body.rounds)
    db.commit()
    return {"id": client_id, "rounds": _clients(db, user.id)[client_id]["rounds"]}


@router.patch("/clients/{client_id}")
def patch_client(client_id: str, patch: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    cl = _own_client(db, user, client_id)
    allowed = {"notifyWhatsApp", "notifyEmail", "recruiter", "prep"}
    if not patch or set(patch) - allowed:
        _bad("Unknown client setting.")
    for k in ("notifyWhatsApp", "notifyEmail"):
        if k in patch and not isinstance(patch[k], bool):
            _bad("notifyWhatsApp / notifyEmail must be true or false.")
    if "recruiter" in patch:
        err = lc.validate_recruiter(patch["recruiter"])
        if err:
            _bad(err)
        cl.recruiter = patch["recruiter"]
    if "prep" in patch:
        cl.prep = patch["prep"]
    if "notifyWhatsApp" in patch:
        cl.notify_whatsapp = patch["notifyWhatsApp"]
    if "notifyEmail" in patch:
        cl.notify_email = patch["notifyEmail"]
    db.commit()
    return {"id": client_id, **patch}


# --------------------------------------------------------------------------
# Automation settings
# --------------------------------------------------------------------------

@router.get("/settings")
def get_settings(user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    out = _automation(db, user.id)
    db.commit()
    return out


@router.put("/settings")
def put_settings(body: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    cur = _automation(db, user.id)
    if "autopilot" in body and not isinstance(body["autopilot"], bool):
        _bad("autopilot must be true or false.")
    new = {**cur, **{k: v for k, v in body.items() if k in DEFAULT_AUTOMATION}}
    _settings(db, user.id).automation = new
    db.commit()
    return new


# --------------------------------------------------------------------------
# Candidates
# --------------------------------------------------------------------------

def _validate_candidate(d: dict, client: dict | None, current_stage: str | None = None) -> None:
    for f in ("id", "name", "role", "clientId", "stageId"):
        if not isinstance(d.get(f), str) or not d[f].strip():
            _bad(f"Candidate {f} is required.")
    if not client:
        _bad("Choose a client for this candidate.")
    if d.get("email") and not lc._EMAIL.match(d["email"]):
        _bad("Enter a valid email address.")
    if d.get("status", "active") not in ("active", "rejected", "hired"):
        _bad("Unknown status.")
    # pipeline_for() keeps a candidate inside a round the company later removed, so judge the *target* stage
    # against the real pipeline, and only allow an off-pipeline stage when it is where they already are.
    allowed = lc.pipeline_for({**d, "stageId": "applied"}, client)
    if d["stageId"] not in allowed and d["stageId"] != current_stage:
        _bad("That stage isn't part of this candidate's process.")


@router.post("/candidates")
def create_candidate(d: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    d = {"stageId": "applied", "status": "active", "scores": {}, "history": [], "addedRounds": [], **d}
    d["id"] = d.get("id") or _uid()
    if db.get(LcCandidate, d["id"]):
        _bad("This candidate already exists.", 409)
    client = _clients(db, user.id).get(d.get("clientId"))
    _validate_candidate(d, client)
    row = LcCandidate(id=d["id"], owner_id=user.id, client_id=d["clientId"], name=d["name"], role=d["role"],
                      stage_id=d["stageId"], status=d["status"])
    _store(row, d)
    db.add(row)
    db.flush()
    if not d["history"]:
        lc.add_event(d, "Applied, application received", "ai", "applied")
    _store(row, d)
    if not d.get("imported"):  # people already on the platform get no "application received" mail
        _notify(db, user.id, d, client, "applied")
    db.commit()
    return _cand_dict(db, row)


@router.put("/candidates/{cid}")
def sync_candidate(cid: str, d: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    client = _clients(db, user.id).get(row.client_id)
    d = {**d, "id": cid, "clientId": row.client_id}  # id and company can't be changed here
    for k in SERVER_OWNED:
        d.pop(k, None)
    d.setdefault("status", row.status)
    _validate_candidate(d, client, current_stage=row.stage_id)
    _store(row, d)
    db.commit()
    return _cand_dict(db, row)


def _commit_move(db, user, row, d, client, before):
    d = _after_move(db, user.id, row, d, client, before)
    _store(row, d)
    db.commit()
    return _cand_dict(db, row)


def _score_fn_for(automation: dict, client: dict | None = None):
    def score_fn(c: dict, st: dict):
        if "resume" in str(st.get("label", "")).lower() and (c.get("profile") or {}).get("resumeFile"):
            try:
                return int(_screen_resume(c, client)["score"] or 0)
            except HTTPException:
                pass  # no skills configured or unreadable file: wait for a recruiter score
        real = ((c.get("assessments") or {}).get(c["stageId"]) or {}).get("score")
        if real is None:
            real = (c.get("scores") or {}).get(c["stageId"])
        if real is not None:
            return int(real)
        if automation.get("mockScoring"):
            h = int(hashlib.sha256(f"{c['id']}|{c['stageId']}".encode()).hexdigest(), 16)
            return 50 + h % 48
        return None
    return score_fn


@router.post("/candidates/{cid}/run-ai")
def run_ai(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    client = _clients(db, user.id).get(row.client_id)
    d = _cand_dict(db, row)
    before = {"stageId": d["stageId"], "status": d["status"]}
    d, action = lc.run_ai_step(d, client, score_fn=_score_fn_for(_automation(db, user.id), client))
    out = _commit_move(db, user, row, d, client, before)
    return {"action": action, "candidate": out}


@router.post("/autopilot/run")
def run_autopilot(user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    clients = _clients(db, user.id)
    rows = db.query(LcCandidate).filter(LcCandidate.owner_id == user.id, LcCandidate.status == "active").all()
    automation = _automation(db, user.id)
    results = []
    for row in rows:
        d = _cand_dict(db, row)
        if d not in lc.autopilot_targets([d], clients):
            continue
        before = {"stageId": d["stageId"], "status": d["status"]}
        d, action = lc.run_ai_step(d, clients.get(row.client_id), score_fn=_score_fn_for(automation, clients.get(row.client_id)))
        _commit_move(db, user, row, d, clients.get(row.client_id), before)
        results.append({"id": row.id, "name": row.name, "action": action})
    return {"processed": len(results), "results": results}


class MoveIn(BaseModel):
    note: str | None = Field(default=None, max_length=500)
    force: bool = False


@router.post("/candidates/{cid}/advance")
def advance(cid: str, body: MoveIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    if row.status != "active":
        _bad(f"This candidate is already {row.status}.", 409)
    client = _clients(db, user.id).get(row.client_id)
    d = _cand_dict(db, row)
    if not body.force:
        if d["stageId"] == "offer" and (d.get("offer") or {}).get("status") != "signed":
            _bad("The offer hasn't been e-signed yet.", 409)
        if d["stageId"] == "onboarding" and not (d.get("onboarding") or {}).get("complete"):
            _bad("Onboarding isn't complete: verify the documents and prepare the welcome kit first.", 409)
    before = {"stageId": d["stageId"], "status": d["status"]}
    d = lc.advance(d, client, note=body.note, by="human")
    return _commit_move(db, user, row, d, client, before)


@router.post("/candidates/{cid}/reject")
def reject(cid: str, body: MoveIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    if row.status != "active":
        _bad(f"This candidate is already {row.status}.", 409)
    client = _clients(db, user.id).get(row.client_id)
    d = _cand_dict(db, row)
    before = {"stageId": d["stageId"], "status": d["status"]}
    d = lc.reject(d, note=body.note, by="human")
    return _commit_move(db, user, row, d, client, before)


@router.post("/candidates/{cid}/rounds")
def add_round(cid: str, round_: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    client = _clients(db, user.id).get(row.client_id)
    d = _cand_dict(db, row)
    round_ = {**round_, "id": round_.get("id") or f"{cid}-{_uid()}"}
    err = lc.can_add_round(d, client, round_)
    if err:
        _bad(err)
    d["addedRounds"] = [*d.get("addedRounds", []), {**round_, "after": d["stageId"]}]
    lc.add_event(d, f'"{round_["label"]}" added to this candidate\'s process', "human")
    _notify(db, user.id, d, client, "roundAdded", {"round": round_["label"]})
    _store(row, d)
    db.commit()
    return _cand_dict(db, row)


# --------------------------------------------------------------------------
# Meetings, messages, communications
# --------------------------------------------------------------------------

IST = timezone(timedelta(hours=5, minutes=30))


def _real_meeting_link(db: Session, user: User, d: dict, m: dict) -> str:
    """A link somebody can really join: a pasted one, or a Google Calendar event. Never an invented URL."""
    link = str(m.get("link") or "").strip()
    if link:
        if not link.startswith("https://"):
            _bad("The meeting link must start with https://")
        return link
    if m["platform"] != "gmeet":
        _bad("Paste the Microsoft Teams link. Use Hiring > Interview Schedule for this.")
    if not d.get("email"):
        _bad("Add the candidate's email address first.")
    from app.services.recruit_flow import create_meet

    start = datetime.strptime(f"{m['date']} {m['time']}", "%Y-%m-%d %H:%M").replace(tzinfo=IST)
    url, _ = create_meet(db, user, title=f"Interview: {d['name']} ({d['role']})", description="", start=start,
                         minutes=m["duration"], attendees=[d["email"], *(m.get("interviewers") or [])])
    return url


@router.post("/candidates/{cid}/meeting")
def schedule_meeting(cid: str, m: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    err = lc.validate_meeting(m)
    if err:
        _bad(err)
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    if lc.round_info(d["stageId"], client, d).get("kind") != "human":
        _bad("Interviews can only be scheduled for human rounds.", 409)
    meeting = {**m, "link": _real_meeting_link(db, user, d, m)}
    return meeting  # the screen then saves it on the candidate (PUT) and sends the notification


@router.delete("/candidates/{cid}/meeting")
def cancel_meeting(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    _own_candidate(db, user, cid)
    return {"ok": True}


class MessageIn(BaseModel):
    channels: list[str]
    title: str = Field(min_length=1, max_length=300)
    body: str = Field(min_length=1, max_length=10000)
    kind: str | None = None
    round: str | None = None
    resentFrom: str | None = None


@router.post("/candidates/{cid}/messages")
def send_message(cid: str, m: MessageIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    if not m.channels or set(m.channels) - CHANNELS:
        _bad("Choose at least one valid channel.")
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    n = _record_notification(db, user.id, d, client, subject=m.title.strip(), text=m.body.strip(), channels=m.channels,
                             manual=True, resent_from=m.resentFrom, round_=m.round)
    db.commit()
    return {"ok": True, "id": n.id, "delivery": n.delivery}


@router.get("/candidates/{cid}/communications")
def communications(cid: str, round: str | None = Query(None), user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    q = db.query(LcNotification).filter(LcNotification.candidate_id == row.id)
    if round:
        q = q.filter(LcNotification.round == round)
    msgs = []
    for n in q.order_by(LcNotification.at.desc()).all():
        item = {"id": n.id, "sentAt": n.at.isoformat() if n.at else None, "subject": n.subject,
                "type": "resent" if n.resent_from else ("manual" if n.manual else "automatic")}
        for ch in n.channels or []:
            to = row.email if ch == "email" else row.phone if ch == "whatsapp" else None
            item[ch] = {"subject": n.subject, "body": n.text, "to": to}
        msgs.append(item)
    return {"messages": msgs}


NOTIFY_KINDS = {"applied", "rejected", "hired", "offer", "onboarding", "scheduled", "rescheduled", "meetingCancelled",
                "assignmentSent", "roundAdded", "reminder"}


class NotifyIn(BaseModel):
    kind: str
    extra: dict | None = None


@router.post("/candidates/{cid}/notify")
def notify_candidate(cid: str, body: NotifyIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    """Round-update message for a change the screen made itself (recruiter moved a stage, scheduled a meeting...)."""
    row = _own_candidate(db, user, cid)
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    if body.kind not in NOTIFY_KINDS and body.kind not in lc.pipeline_for(d, client):
        _bad("Unknown notification kind.")
    n = _notify(db, user.id, d, client, body.kind, body.extra)
    db.commit()
    return {"sent": n is not None, "delivery": n.delivery if n else None}


# --------------------------------------------------------------------------
# Evaluation and feedback
# --------------------------------------------------------------------------

class HintsIn(BaseModel):
    round: str
    hints: list[str]


@router.post("/candidates/{cid}/feedback/hints")
def feedback_from_hints(cid: str, body: HintsIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    err = lc.validate_hints(body.hints)
    if err:
        _bad(err)
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    if body.round not in lc.pipeline_for(d, client) or lc.is_locked(body.round):
        _bad("That round isn't part of this candidate's process.")
    entry = (d.get("aiFeedback") or {}).get(body.round, {})
    version = (entry.get("version") or 0) + 1
    label = lc.round_info(body.round, client, d)["label"]
    fb = lc.feedback_from_hints([h.strip() for h in body.hints], label, version)
    d["aiFeedback"] = {**(d.get("aiFeedback") or {}), body.round: {**entry, "hints": body.hints, "feedback": fb,
                                                                   "generatedAt": lc.now_iso(), "version": version}}
    _store(row, d)
    db.commit()
    return {"feedback": fb, "version": version}


class AnswerIn(BaseModel):
    question: str
    answer: str = ""
    topic: str | None = None
    concepts: list[dict] | None = None


class EvaluateIn(BaseModel):
    round: str
    answers: list[AnswerIn] = Field(min_length=1, max_length=60)
    apply: bool = True  # also decide pass/fail for the candidate's current scored round


@router.post("/candidates/{cid}/evaluate")
def evaluate(cid: str, body: EvaluateIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    st = lc.round_info(body.round, client, d)
    if lc.is_locked(body.round) or body.round not in lc.pipeline_for(d, client):
        _bad("That round isn't part of this candidate's process.")
    evals = [{**lc.evaluate_answer(a.question, a.answer, a.concepts), "question": a.question, "topic": a.topic} for a in body.answers]
    score = round(sum(e["overall"] for e in evals) / len(evals))
    fb = lc.feedback_from_answers(evals, st["label"])
    d["assessments"] = {**(d.get("assessments") or {}), body.round: {"score": score, "evals": evals, "at": lc.now_iso()}}
    d["aiFeedback"] = {**(d.get("aiFeedback") or {}), body.round: {"feedback": fb, "generatedAt": lc.now_iso(), "version": 1, "auto": True}}
    action = None
    if body.apply and d["status"] == "active" and d["stageId"] == body.round and st.get("kind") in lc.CANDIDATE_ACTION_KINDS:
        before = {"stageId": d["stageId"], "status": d["status"]}
        d, action = lc.score_round(d, client, score)
        out = _commit_move(db, user, row, d, client, before)
    else:
        d["scores"] = {**(d.get("scores") or {}), body.round: score}
        _store(row, d)
        db.commit()
        out = _cand_dict(db, row)
    return {"score": score, "action": action, "evals": evals, "feedback": fb, "candidate": out}


class ScoreIn(BaseModel):
    score: int = Field(ge=0, le=100)


@router.post("/candidates/{cid}/score")
def record_score(cid: str, body: ScoreIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    """Record the real result of the current AI / video / assignment round; pass advances, fail closes."""
    row = _own_candidate(db, user, cid)
    client = _clients(db, user.id).get(row.client_id)
    d = _cand_dict(db, row)
    if d["status"] != "active" or lc.round_info(d["stageId"], client, d).get("kind") not in lc.CANDIDATE_ACTION_KINDS:
        _bad("This candidate isn't at a scored round.", 409)
    before = {"stageId": d["stageId"], "status": d["status"]}
    d, action = lc.score_round(d, client, body.score)
    d = _after_move(db, user.id, row, d, client, before)
    # autopilot: send the brief straight away if the next round is an assignment
    if (_automation(db, user.id)["autopilot"] and d["status"] == "active"
            and lc.round_info(d["stageId"], client, d).get("kind") == "assignment"):
        d, _ = lc.run_ai_step(d, client, score_fn=lambda *_: None)
    _store(row, d)
    db.commit()
    return {"action": action, "candidate": _cand_dict(db, row)}


# --------------------------------------------------------------------------
# OfferGen
# --------------------------------------------------------------------------

class OfferIn(BaseModel):
    ctc: str = Field(min_length=1, max_length=60)
    joiningDate: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    designation: str | None = Field(default=None, max_length=120)


def _at_stage(row: LcCandidate, stage: str) -> None:
    if row.status != "active" or row.stage_id != stage:
        _bad(f"This only applies while the candidate is in {lc.LOCKED[stage]['label']}.", 409)


@router.post("/candidates/{cid}/offer")
def draft_offer(cid: str, body: OfferIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    _at_stage(row, "offer")
    existing = db.get(LcOffer, cid)
    if existing and existing.status in ("sent", "signed"):
        _bad(f"The offer is already {existing.status}.", 409)
    d = _cand_dict(db, row)
    o = lc.draft_offer(d, _clients(db, user.id).get(row.client_id), ctc=body.ctc, joining_date=body.joiningDate, designation=body.designation)
    rec = existing or LcOffer(candidate_id=cid)
    rec.status, rec.designation, rec.ctc, rec.joining_date, rec.letter = "draft", o["designation"], o["ctc"], o["joiningDate"], o["letter"]
    db.add(rec)
    lc.add_event(d, "OfferGen drafted the offer letter", "ai")
    _store(row, d)
    db.commit()
    return _offer_out(rec)


@router.post("/candidates/{cid}/offer/send")
def send_offer(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row = _own_candidate(db, user, cid)
    _at_stage(row, "offer")
    o = db.get(LcOffer, cid)
    if not o or o.status != "draft":
        _bad("Draft the offer first.", 409)
    o.status, o.sent_at = "sent", datetime.now(timezone.utc)
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    lc.add_event(d, "Offer sent to the candidate for e-signing", "human")
    _record_notification(db, user.id, d, client, subject=f"Your offer from {(client or {}).get('name', 'us')}", text=o.letter or "",
                         channels=[ch for ch, on in lc.notify_channels(client).items() if on] or ["email"])
    _store(row, d)
    db.commit()
    return _offer_out(o)


class SignIn(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    accept: bool = True


def _sign(db: Session, owner: uuid.UUID, row: LcCandidate, body: SignIn) -> dict:
    _at_stage(row, "offer")
    o = db.get(LcOffer, row.id)
    if not o or o.status != "sent":
        _bad("There is no offer waiting for a response.", 409)
    d = _cand_dict(db, row)
    client = _clients(db, owner).get(row.client_id)
    before = {"stageId": d["stageId"], "status": d["status"]}
    if not body.accept:
        o.status = "declined"
        d = lc.reject(d, note="Candidate declined the offer", by="human")
    else:
        o.status, o.signed_at, o.signed_name = "signed", datetime.now(timezone.utc), body.name.strip()
        d["offer"] = _offer_out(o)
        lc.add_event(d, f"Offer e-signed by {body.name.strip()}", "human")
        if _automation(db, owner)["autopilot"]:
            d, _ = lc.run_ai_step(d, client, score_fn=lambda *_: None)
    d = _after_move(db, owner, row, d, client, before)
    _store(row, d)
    db.commit()
    return _cand_dict(db, row)


@router.post("/candidates/{cid}/offer/sign")
def sign_offer_recruiter(cid: str, body: SignIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    """Recorded by the recruiter, e.g. a signed copy came back by email. Candidates use /portal/offer/sign."""
    return _sign(db, user.id, _own_candidate(db, user, cid), body)


# --------------------------------------------------------------------------
# OnboardBot
# --------------------------------------------------------------------------

def _onboarding_row(db: Session, user: User, cid: str) -> tuple[LcCandidate, LcOnboarding]:
    row = _own_candidate(db, user, cid)
    ob = db.get(LcOnboarding, cid)
    if not ob:
        _bad("Onboarding hasn't started for this candidate.", 409)
    return row, ob


@router.get("/candidates/{cid}/onboarding")
def get_onboarding(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    _, ob = _onboarding_row(db, user, cid)
    return _onboarding_out(ob)


class ChecklistIn(BaseModel):
    received: bool | None = None
    verified: bool | None = None


@router.patch("/candidates/{cid}/onboarding/items/{item_id}")
def update_item(cid: str, item_id: str, body: ChecklistIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row, ob = _onboarding_row(db, user, cid)
    items = [dict(i) for i in ob.checklist]
    item = next((i for i in items if i["id"] == item_id), None)
    if not item:
        _bad("Unknown checklist item.", 404)
    if body.received is not None:
        item["received"] = body.received
        if not body.received:
            item["verified"] = False
    if body.verified:
        if not item["received"]:
            _bad("Mark the document as received before verifying it.", 409)
        item["verified"] = True
    elif body.verified is False:
        item["verified"] = False
    ob.checklist = items
    ob.complete = False
    d = _cand_dict(db, row)
    d["documents"] = {"received": all(i["received"] for i in items)}
    _store(row, d)
    db.commit()
    return _onboarding_out(ob)


@router.post("/candidates/{cid}/onboarding/welcome-kit")
def prepare_welcome_kit(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    _, ob = _onboarding_row(db, user, cid)
    ob.welcome_kit = {**ob.welcome_kit, "prepared": True}
    ob.complete = False
    db.commit()
    return _onboarding_out(ob)


@router.post("/candidates/{cid}/onboarding/complete")
def complete_onboarding(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    row, ob = _onboarding_row(db, user, cid)
    state = {"checklist": ob.checklist, "welcomeKit": ob.welcome_kit}
    if not lc.onboarding_ready(state):
        _bad("Verify every document and prepare the welcome kit first.", 409)
    ob.complete, ob.completed_at = True, datetime.now(timezone.utc)
    d = _cand_dict(db, row)
    client = _clients(db, user.id).get(row.client_id)
    lc.add_event(d, "OnboardBot: documents verified, welcome kit and day-1 plan ready", "ai")
    before = {"stageId": d["stageId"], "status": d["status"]}
    if d["status"] == "active" and d["stageId"] == "onboarding" and _automation(db, user.id)["autopilot"]:
        d = lc.advance(d, client, note="Onboarding complete, marked as hired")
    d = _after_move(db, user.id, row, d, client, before)
    _store(row, d)
    db.commit()
    return _cand_dict(db, row)


# --------------------------------------------------------------------------
# Reminders (the screen polls /reminders every 30 s; due reminders go out on that poll)
# --------------------------------------------------------------------------

def _reminder_log(db: Session, owner: uuid.UUID) -> list[dict]:
    rows = db.query(LcReminderLog).filter(LcReminderLog.owner_id == owner).order_by(LcReminderLog.sent_at.desc()).limit(500).all()
    return [{"id": r.id, "key": r.key, "type": r.type, "audience": r.audience, "cid": r.candidate_id, "round": r.round,
             "title": r.title, "body": r.body, "channels": r.channels, "to": r.to, "mode": r.mode,
             "sentAt": r.sent_at.isoformat() if r.sent_at else None} for r in rows]


def _pending(db: Session, owner: uuid.UUID):
    clients = _clients(db, owner)
    rows = db.query(LcCandidate).filter(LcCandidate.owner_id == owner, LcCandidate.status == "active").all()
    cands = [_cand_dict(db, r) for r in rows]
    by_id = {c["id"]: c for c in cands}
    settings = _settings(db, owner).reminder_settings or lc.default_reminder_settings()
    log = _reminder_log(db, owner)
    now_ms = time.time() * 1000
    items = lc.compute_reminders(cands, settings, clients, now_ms)
    out = []
    for it in items:
        c = by_id[it["cid"]]
        route = lc.reminder_route(it, c, clients.get(c["clientId"]))
        out.append({**it, **lc.reminder_state(it, log, settings["types"][it["type"]], now_ms), "blocked": route["blocked"], "to": route["to"]})
    return settings, items, sorted(out, key=lambda x: x["dueAt"]), by_id, clients, log, now_ms


def _deliver_reminder(db: Session, owner: uuid.UUID, it: dict, c: dict, client: dict | None, mode: str) -> bool:
    route = lc.reminder_route(it, c, client)
    if route["blocked"]:
        return False
    title, body = lc.reminder_text(it, c)
    if it["audience"] == "candidate":
        _record_notification(db, owner, c, client, subject=title, text=body, channels=route["channels"], round_=c["stageId"])
    elif "email" in route["channels"]:
        from app.services.email_service import send_email

        for to in route["to"]:
            if "@" in to:
                try:
                    send_email(to, title, body, from_name=(client or {}).get("name"))
                except Exception:  # noqa: BLE001
                    pass
    db.add(LcReminderLog(id=_uid(), owner_id=owner, key=it["key"], type=it["type"], audience=it["audience"], candidate_id=c["id"],
                         round=it["round"], title=title, body=body, channels=route["channels"], to=route["to"], mode=mode))
    db.flush()
    return True


def _run_due(db: Session, owner: uuid.UUID) -> int:
    settings, items, pending, by_id, clients, log, now_ms = _pending(db, owner)
    if not settings.get("enabled"):
        return 0
    sent = 0
    state = {p["key"]: p for p in pending}
    for it in items:
        if state[it["key"]]["sendNow"] and _deliver_reminder(db, owner, it, by_id[it["cid"]], clients.get(by_id[it["cid"]]["clientId"]), "auto"):
            sent += 1
    return sent


@router.get("/reminders")
def get_reminders(user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    _run_due(db, user.id)
    db.commit()
    settings, items, pending, by_id, clients, log, now_ms = _pending(db, user.id)
    keys = {i["key"] for i in items}
    history = [{**h, "name": by_id.get(h["cid"], {}).get("name", ""), "roundLabel": h["round"], "resolved": h["key"] not in keys} for h in log]
    names = {r.id: r.name for r in db.query(LcCandidate).filter(LcCandidate.owner_id == user.id).all()}
    for h in history:
        h["name"] = names.get(h["cid"], h["name"])
    return {"settings": settings, "pending": pending, "history": history}


@router.put("/reminders/settings")
def put_reminder_settings(s: dict[str, Any], user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    err = lc.validate_reminder_settings(s)
    if err:
        _bad(err)
    base = lc.default_reminder_settings()
    merged = {"enabled": s["enabled"], "types": {**base["types"], **(s.get("types") or {})}}
    _settings(db, user.id).reminder_settings = merged
    db.commit()
    return merged


@router.post("/reminders/run")
def run_reminders(user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    sent = _run_due(db, user.id)
    db.commit()
    return {"sent": sent}


class SendReminderIn(BaseModel):
    key: str


@router.post("/reminders/send")
def send_reminder(body: SendReminderIn, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    settings, items, pending, by_id, clients, log, now_ms = _pending(db, user.id)
    it = next((i for i in items if i["key"] == body.key), None)
    if not it:
        _bad("That reminder isn't pending any more.", 404)
    c = by_id[it["cid"]]
    if not _deliver_reminder(db, user.id, it, c, clients.get(c["clientId"]), "manual"):
        _bad(lc.reminder_route(it, c, clients.get(c["clientId"]))["blocked"] or "Not sent.", 409)
    db.commit()
    return {"sent": 1}


# --------------------------------------------------------------------------
# Candidate portal (candidate logins)
# --------------------------------------------------------------------------

def candidate_user(user: User = Depends(get_current_user)) -> User:
    ensure_tables()
    if (user.role or "").lower() != "candidate":
        raise HTTPException(403, "The candidate portal is for candidate accounts.")
    return user


def _portal_rows(db: Session, user: User) -> list[LcCandidate]:
    rows = db.query(LcCandidate).filter(LcCandidate.user_id == user.id).all()
    if not rows and user.email and owns_email(db, user):
        rows = (db.query(LcCandidate)
                .filter(func.lower(LcCandidate.email) == user.email.strip().lower(), LcCandidate.user_id.is_(None)).all())
        for r in rows:
            r.user_id = user.id  # first visit: link the application to this login
    return rows


@router.get("/portal/jobs")
def portal_jobs(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Roles a candidate can apply for: every company's prep-kit roles. No recruiter data is exposed."""
    ensure_tables()
    out = []
    for cl in db.query(LcClient).all():
        for role in ((cl.prep or {}).get("roles") or {}):
            out.append({"clientId": cl.id, "company": cl.name, "role": role})
    return out


RESUME_DIR = Path(__file__).resolve().parents[2] / "resumes"
RESUME_NAME = re.compile(r"^[0-9a-f]{32}\.(pdf|doc|docx)$")
RESUME_MAX = 5 * 1024 * 1024


@router.post("/portal/resume")
def upload_resume(file: UploadFile = File(...), user: User = Depends(get_current_user)):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in (".pdf", ".doc", ".docx"):
        _bad("Upload a PDF or Word resume.")
    data = file.file.read(RESUME_MAX + 1)
    if not data or len(data) > RESUME_MAX:
        _bad("The resume must be between 1 byte and 5 MB.")
    if not data.startswith((b"%PDF-", b"PK", b"\xd0\xcf\x11\xe0")):
        _bad("That file isn't a real PDF or Word document.")
    RESUME_DIR.mkdir(exist_ok=True)
    name = uuid.uuid4().hex + ext
    (RESUME_DIR / name).write_bytes(data)
    return {"resumeFile": name}


@router.get("/candidates/{cid}/resume")
def download_resume(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    d = _cand_dict(db, _own_candidate(db, user, cid))
    name = (d.get("profile") or {}).get("resumeFile") or ""
    if not RESUME_NAME.match(name) or not (RESUME_DIR / name).is_file():
        _bad("No resume file was uploaded for this candidate.", 404)
    return FileResponse(RESUME_DIR / name, filename="resume" + Path(name).suffix)


def _screen_resume(d: dict, client: dict | None) -> dict:
    """Compare the uploaded resume with the role's skills. Raises HTTPException when it can't."""
    from app.services.resume_parsing import match, parse_profile
    from app.services.resume_service import extract_resume_text

    name = (d.get("profile") or {}).get("resumeFile") or ""
    if not RESUME_NAME.match(name) or not (RESUME_DIR / name).is_file():
        _bad("No resume file was uploaded for this candidate.", 404)
    skills = (((client or {}).get("prep") or {}).get("roles") or {}).get(d["role"], {}).get("skills") or []
    if isinstance(skills, str):
        skills = re.split(r"[,\n]", skills)
    skills = [s.strip() for s in skills if str(s).strip()]
    if not skills:
        _bad("Add the required skills for this role in Client Settings first.", 409)
    try:
        text = extract_resume_text((RESUME_DIR / name).read_bytes())
    except Exception as exc:  # unreadable or scanned file
        _bad(f"Couldn't read the resume: {exc}")
    facts, engine = parse_profile(text)
    score, detail = match(SimpleNamespace(required_skills=skills, experience_min=None, experience_max=None),
                          SimpleNamespace(skills=facts.get("skills"), experience_years=facts.get("experience_years")), text)
    result = {"score": score, "matched": detail["matched"], "missing": detail["missing"], "engine": engine, "at": lc.now_iso()}
    d["profile"] = {**(d.get("profile") or {}), "screening": result}
    return result


@router.post("/candidates/{cid}/screen")
def screen_resume(cid: str, user: User = Depends(recruiter_user), db: Session = Depends(get_db)):
    """Manual screening button. Advisory only: it never moves or rejects anyone."""
    row = _own_candidate(db, user, cid)
    d = _cand_dict(db, row)
    result = _screen_resume(d, _clients(db, user.id).get(row.client_id))
    _store(row, d)
    db.commit()
    return result


class ApplyIn(BaseModel):
    clientId: str
    role: str = Field(min_length=1, max_length=120)
    name: str = Field(min_length=1, max_length=120)
    email: str
    phone: str | None = None
    resumeFile: str | None = Field(default=None, max_length=200)


@router.post("/portal/apply")
def portal_apply(body: ApplyIn, user: User = Depends(candidate_user), db: Session = Depends(get_db)):
    ensure_tables()
    cl = db.get(LcClient, body.clientId)
    if not cl or body.role not in ((cl.prep or {}).get("roles") or {}):
        _bad("That role isn't open.", 404)
    email = (user.email or "").strip().lower()  # always the login's own address, never one typed in the form
    if not lc._EMAIL.match(email):
        _bad("Enter a valid email address.")
    if db.query(LcCandidate).filter(LcCandidate.client_id == cl.id, LcCandidate.role == body.role,
                                    func.lower(LcCandidate.email) == email).first():
        _bad("You have already applied for this role.", 409)
    clients = _clients(db, cl.owner_id)
    d = {"id": _uid(), "name": body.name.strip(), "role": body.role, "clientId": cl.id, "email": email, "phone": body.phone,
         "stageId": "applied", "status": "active", "scores": {}, "addedRounds": [], "history": [],
         "profile": {"resumeFile": body.resumeFile}}
    lc.add_event(d, f'Applied via candidate portal{", resume " + body.resumeFile + " uploaded" if body.resumeFile else ""}', "ai", "applied")
    row = LcCandidate(id=d["id"], owner_id=cl.owner_id, client_id=cl.id, user_id=user.id, name=d["name"], role=d["role"],
                      stage_id="applied", status="active")
    _store(row, d)
    db.add(row)
    db.flush()
    _notify(db, cl.owner_id, d, clients.get(cl.id), "applied")
    if _automation(db, cl.owner_id)["autopilot"]:
        before = {"stageId": "applied", "status": "active"}
        d, _ = lc.run_ai_step(d, clients.get(cl.id), score_fn=_score_fn_for(_automation(db, cl.owner_id), clients.get(cl.id)))
        d = _after_move(db, cl.owner_id, row, d, clients.get(cl.id), before)
        _store(row, d)
    db.commit()
    return {"id": row.id, "stageId": row.stage_id}


def _portal_view(db: Session, row: LcCandidate) -> dict:
    d = _cand_dict(db, row)
    cl = _clients(db, row.owner_id).get(row.client_id)
    pipeline = lc.pipeline_for(d, cl)
    prep = dict((cl or {}).get("prep") or {})
    if not prep.get("shareInterviewers"):
        prep.pop("interviewers", None)  # only shared when the company allows it
    prep["roles"] = {row.role: (prep.get("roles") or {}).get(row.role)} if (prep.get("roles") or {}).get(row.role) else {}
    idx = pipeline.index(d["stageId"]) if d["stageId"] in pipeline else 0
    return {
        "id": row.id, "company": (cl or {}).get("name"), "role": row.role, "status": row.status, "stageId": d["stageId"],
        "steps": [{"id": s, "label": lc.round_info(s, cl, d)["label"],
                   "state": "done" if (i < idx or row.status == "hired") else "current" if i == idx else "upcoming"}
                  for i, s in enumerate(pipeline)],
        "meeting": d.get("meeting"), "assignment": d.get("assignment"), "offer": d.get("offer"),
        "onboarding": d.get("onboarding"), "prep": prep,
        "feedback": {r: v.get("feedback") for r, v in (d.get("aiFeedback") or {}).items() if v.get("shared") or v.get("emails")},
    }


@router.get("/portal/me")
def portal_me(user: User = Depends(candidate_user), db: Session = Depends(get_db)):
    ensure_tables()
    rows = _portal_rows(db, user)
    db.commit()
    return [_portal_view(db, r) for r in rows]


@router.post("/portal/applications/{cid}/offer/sign")
def portal_sign(cid: str, body: SignIn, user: User = Depends(candidate_user), db: Session = Depends(get_db)):
    ensure_tables()
    row = next((r for r in _portal_rows(db, user) if r.id == cid), None)
    if not row:
        _bad("Application not found.", 404)
    _sign(db, row.owner_id, row, body)
    return _portal_view(db, row)


class DocIn(BaseModel):
    itemId: str


@router.post("/portal/applications/{cid}/documents")
def portal_document(cid: str, body: DocIn, user: User = Depends(candidate_user), db: Session = Depends(get_db)):
    """Candidate marks a joining document as submitted; the recruiter verifies it."""
    ensure_tables()
    row = next((r for r in _portal_rows(db, user) if r.id == cid), None)
    ob = db.get(LcOnboarding, cid) if row else None
    if not row or not ob:
        _bad("Onboarding hasn't started.", 409)
    items = [dict(i) for i in ob.checklist]
    item = next((i for i in items if i["id"] == body.itemId), None)
    if not item:
        _bad("Unknown document.", 404)
    item["received"] = True
    ob.checklist = items
    d = _cand_dict(db, row)
    d["documents"] = {"received": all(i["received"] for i in items)}
    _store(row, d)
    db.commit()
    return _portal_view(db, row)
