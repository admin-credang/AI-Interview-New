"""Candidate-lifecycle engine: pure functions, no database and no HTTP.

Python port of the rules in CandidateLifecycleAI.jsx so the server enforces the
same pipeline as the screen:

    Applied  ->  [company rounds + per-candidate extra rounds]  ->  Offer  ->  Onboarding  ->  Hired

Everything here takes and returns plain dicts, so it is easy to unit-test.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

# --------------------------------------------------------------------------
# Stages and round kinds
# --------------------------------------------------------------------------

LOCKED = {
    "applied": {"id": "applied", "label": "Applied", "kind": "locked", "tool": "IntakeBot"},
    "offer": {"id": "offer", "label": "Offer", "kind": "locked", "tool": "OfferGen"},
    "onboarding": {"id": "onboarding", "label": "Onboarding", "kind": "locked", "tool": "OnboardBot"},
}
START = ["applied"]
END = ["offer", "onboarding"]

KINDS = {
    "human": {"label": "Human interview", "tool": "Interview panel + AI notes", "scored": False},
    "ai": {"label": "AI-evaluated test", "tool": "AI evaluator", "scored": True},
    "aiVideo": {"label": "AI video interview", "tool": "InterviewAI", "scored": True},
    "assignment": {"label": "Take-home assignment", "tool": "TakeHome AI", "scored": True},
}
CANDIDATE_ACTION_KINDS = ("ai", "aiVideo", "assignment")
AI_RUN_KINDS = ("ai", "assignment")  # rounds the autopilot may run on its own
MAX_LABEL = 60
MAX_HINTS = 8

_EMAIL = re.compile(r"^[^\s@]+@[^\s@]+\.[^\s@]+$")
_PHONE = re.compile(r"^\+?[0-9][0-9 \-]{7,16}$")


def is_locked(stage_id: str | None) -> bool:
    return stage_id in LOCKED


def _norm(text: str | None) -> str:
    return (text or "").strip().lower()


# --------------------------------------------------------------------------
# Validation (same messages as the screen)
# --------------------------------------------------------------------------

def validate_round(r: dict) -> str | None:
    if not isinstance(r, dict) or not isinstance(r.get("id"), str) or not r["id"]:
        return "Each round needs an id."
    if r["id"] in LOCKED:
        return f'"{r["id"]}" is reserved.'
    label = (r.get("label") or "").strip()
    if not label:
        return "Round name can't be empty."
    if len(label) > MAX_LABEL:
        return f"Round name must be {MAX_LABEL} characters or fewer."
    if _norm(label) in LOCKED:
        return f'"{label}" is already a fixed stage.'
    kind = KINDS.get(r.get("kind"))
    if not kind:
        return f'Choose how "{label}" is run.'
    if kind["scored"]:
        pm = r.get("passMark")
        if isinstance(pm, bool) or not isinstance(pm, (int, float)) or pm < 0 or pm > 100:
            return f'Pass mark for "{label}" must be 0–100.'
    if "remind" in r and r["remind"] is not None and not isinstance(r["remind"], bool):
        return f'Reminder setting for "{label}" must be on or off.'
    return None


def validate_rounds(rounds, allow_empty: bool = False) -> str | None:
    if not isinstance(rounds, list):
        return "Rounds must be a list."
    if not allow_empty and not rounds:
        return "Add at least one interview round."
    for r in rounds:
        err = validate_round(r)
        if err:
            return err
    if len({r["id"] for r in rounds}) != len(rounds):
        return "Duplicate round ids."
    seen: set[str] = set()
    for r in rounds:
        key = _norm(r["label"])
        if key in seen:
            return f'"{r["label"]}" is listed twice.'
        seen.add(key)
    return None


def validate_recruiter(rc) -> str | None:
    if not isinstance(rc, dict):
        return "Recruiter details are missing."
    if len(rc.get("name") or "") > 80:
        return "Recruiter name must be 80 characters or fewer."
    if rc.get("email") and not _EMAIL.match(rc["email"]):
        return "Enter a valid recruiter email."
    if rc.get("phone") and not _PHONE.match(rc["phone"]):
        return "Enter a valid recruiter phone number, e.g. +91 98765 43210."
    return None


def validate_meeting(m) -> str | None:
    if not isinstance(m, dict):
        return "Meeting details are missing."
    if m.get("platform") not in ("gmeet", "teams"):
        return "Choose Google Meet or Microsoft Teams."
    try:
        datetime.strptime(m.get("date", ""), "%Y-%m-%d")
        datetime.strptime(m.get("time", ""), "%H:%M")
    except ValueError:
        return "Choose a valid date and time."
    if m.get("duration") not in (30, 45, 60, 90):
        return "Choose a duration of 30, 45, 60 or 90 minutes."
    for email in m.get("interviewers") or []:
        if not _EMAIL.match(email):
            return f"{email} is not a valid interviewer email."
    return None


def validate_hints(hints: list[str]) -> str | None:
    if not hints:
        return "Add at least one hint about the candidate's performance."
    if len(hints) > MAX_HINTS:
        return f"Use at most {MAX_HINTS} hints."
    if any(len(h.strip()) < 3 for h in hints):
        return "Each hint needs at least 3 characters."
    if any(len(h) > 160 for h in hints):
        return "Keep each hint short (160 characters or fewer)."
    if len({h.strip().lower() for h in hints}) != len(hints):
        return "Each hint should be different."
    return None


# --------------------------------------------------------------------------
# Pipeline
# --------------------------------------------------------------------------

def pipeline_for(candidate: dict, client: dict | None) -> list[str]:
    """Applied + the company's rounds (+ rounds added only for this candidate) + Offer + Onboarding."""
    mid = [r["id"] for r in (client or {}).get("rounds", [])]
    for added in candidate.get("addedRounds") or []:
        rid, after = added.get("id"), added.get("after")
        if rid in mid:
            continue
        if after == "applied":
            mid.insert(0, rid)
        elif after in mid:
            mid.insert(mid.index(after) + 1, rid)
        else:
            mid.append(rid)
    stage = candidate.get("stageId")
    if stage and not is_locked(stage) and stage not in mid:
        mid.append(stage)
    return [*START, *mid, *END]


def round_info(stage_id: str, client: dict | None, candidate: dict | None = None) -> dict:
    if stage_id in LOCKED:
        return LOCKED[stage_id]
    for r in (client or {}).get("rounds", []):
        if r["id"] == stage_id:
            return r
    for r in (candidate or {}).get("addedRounds") or []:
        if r.get("id") == stage_id:
            return r
    return {"id": stage_id, "label": "Removed round", "kind": "human"}


def next_stage(candidate: dict, client: dict | None) -> str | None:
    """The stage after the current one, or None when the candidate is at the last stage."""
    p = pipeline_for(candidate, client)
    try:
        i = p.index(candidate["stageId"])
    except ValueError:
        return None
    return p[i + 1] if i + 1 < len(p) else None


def can_add_round(candidate: dict, client: dict | None, round_: dict) -> str | None:
    if candidate.get("stageId") in END:
        return "Can't add rounds after the offer stage."
    err = validate_round(round_)
    if err:
        return err
    labels = {_norm(round_info(s, client, candidate).get("label")) for s in pipeline_for(candidate, client)}
    if _norm(round_["label"]) in labels:
        return f'"{round_["label"]}" is already in this candidate\'s process.'
    return None


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def add_event(c: dict, text: str, by: str = "ai", round_: str | None = None, to: str | None = None) -> dict:
    ist = datetime.now(timezone.utc).astimezone(timezone(timedelta(hours=5, minutes=30)))
    evt = {"t": ist.strftime("%b %d, %H:%M").replace(" 0", " "), "at": now_iso(), "text": text, "by": by,
           "round": round_ or c.get("stageId")}
    if to:
        evt["to"] = to
    c["history"] = [evt, *(c.get("history") or [])]
    return c


def advance(c: dict, client: dict | None, *, note: str | None = None, by: str = "ai",
            score_key: str | None = None, score: int | None = None) -> dict:
    """Move to the next stage. At the last stage (Onboarding) the candidate becomes Hired."""
    prev = c["stageId"]
    nxt = next_stage(c, client)
    last = nxt is None
    c["stageId"] = prev if last else nxt
    c["scheduled"], c["meeting"], c["assignment"] = None, None, None
    if last:
        c["status"] = "hired"
    if score_key is not None:
        c["scores"] = {**(c.get("scores") or {}), score_key: score}
    label = round_info(c["stageId"], client, c)["label"]
    return add_event(c, note or ("Onboarding complete, marked as hired" if last else f"Moved to {label}"),
                     by, round_=prev, to=None if last else c["stageId"])


def reject(c: dict, *, note: str | None = None, by: str = "ai",
           score_key: str | None = None, score: int | None = None) -> dict:
    c["status"] = "rejected"
    if score_key is not None:
        c["scores"] = {**(c.get("scores") or {}), score_key: score}
    return add_event(c, note or "Application closed", by)


def score_round(c: dict, client: dict | None, score: int) -> tuple[dict, str]:
    """Apply a score to the candidate's current scored round: advance when it meets the pass mark, otherwise close."""
    st = round_info(c["stageId"], client, c)
    threshold = st.get("passMark", 60)
    tool = KINDS.get(st.get("kind"), {}).get("tool", "AI evaluator")
    if score >= threshold:
        return advance(c, client, score_key=c["stageId"], score=score,
                       note=f"{tool} scored {st['label']} {score}/100, above the pass mark of {threshold}. Auto-advanced."), "advanced"
    return reject(c, score_key=c["stageId"], score=score,
                  note=f"{tool} scored {st['label']} {score}/100, below the pass mark of {threshold}. Closed with feedback."), "rejected"


def send_assignment(c: dict, client: dict | None, *, due_days: int = 3) -> dict:
    due = datetime.now(timezone.utc).replace(hour=18, minute=29, second=0, microsecond=0)  # 23:59 IST
    due = due.fromtimestamp(due.timestamp() + due_days * 86400, tz=timezone.utc)
    label = round_info(c["stageId"], client, c)["label"]
    c["assignment"] = {"sent": True, "due": due.strftime("%a, %d %b"), "dueAt": due.isoformat()}
    return add_event(c, f"TakeHome AI sent the {label} brief (due {c['assignment']['due']})")


def run_ai_step(c: dict, client: dict | None, *, score_fn) -> tuple[dict, str]:
    """One AI step for the candidate's current stage. Returns (candidate, action).

    score_fn(candidate, round_info) -> int | None is injected so tests are deterministic and
    production can plug in a real evaluator. None means "no result yet": the candidate waits.
    action: advanced | rejected | assignmentSent | waiting | skipped
    """
    if c.get("status") != "active":
        return c, "skipped"
    stage = c["stageId"]
    st = round_info(stage, client, c)
    if stage == "applied":
        return advance(c, client, note="IntakeBot registered the application and resume."), "advanced"
    if st.get("kind") == "assignment":
        if not (c.get("assignment") or {}).get("sent"):
            return send_assignment(c, client), "assignmentSent"
        score = score_fn(c, st)
        return (c, "waiting") if score is None else score_round(c, client, score)
    if st.get("kind") == "ai":
        score = score_fn(c, st)
        return (c, "waiting") if score is None else score_round(c, client, score)
    if stage == "offer":
        if (c.get("offer") or {}).get("status") != "signed":
            return c, "waiting"
        return advance(c, client, note="Candidate e-signed the offer via OfferGen"), "advanced"
    if stage == "onboarding":
        ob = c.get("onboarding") or {}
        if ob and not ob.get("complete"):
            return c, "waiting"
        return advance(c, client, note="OnboardBot: all documents verified, welcome kit and day-1 plan ready"), "advanced"
    return c, "waiting"  # human and AI-video rounds wait for the interviewer / the candidate


def autopilot_targets(candidates: list[dict], clients: dict[str, dict]) -> list[dict]:
    out = []
    for c in candidates:
        if c.get("status") != "active":
            continue
        st = round_info(c["stageId"], clients.get(c.get("clientId")), c)
        if is_locked(c["stageId"]) or st.get("kind") in AI_RUN_KINDS:
            out.append(c)
    return out


# --------------------------------------------------------------------------
# Offer and onboarding (the OfferGen / OnboardBot workflows)
# --------------------------------------------------------------------------

DEFAULT_ONBOARDING_ITEMS = [
    ("id_proof", "ID proof"),
    ("address_proof", "Address proof"),
    ("education", "Education certificates"),
    ("employment", "Previous employment letters"),
    ("bank", "Bank details for payroll"),
]


def draft_offer(c: dict, client: dict | None, *, ctc: str, joining_date: str, designation: str | None = None) -> dict:
    company = (client or {}).get("name", "the company")
    title = designation or c.get("role", "the role")
    letter = (
        f"Dear {c.get('name', 'Candidate')},\n\n"
        f"We are delighted to offer you the position of {title} at {company}.\n"
        f"Annual compensation: {ctc}.\nProposed joining date: {joining_date}.\n\n"
        "This offer is subject to successful document verification. Please review it and e-sign "
        "to accept.\n\nWarm regards,\n"
        f"{((client or {}).get('recruiter') or {}).get('name') or 'The recruitment team'}, {company}"
    )
    return {"status": "draft", "designation": title, "ctc": ctc, "joiningDate": joining_date,
            "letter": letter, "draftedAt": now_iso()}


def new_onboarding(joining_date: str | None = None) -> dict:
    return {
        "checklist": [{"id": i, "label": label, "received": False, "verified": False} for i, label in DEFAULT_ONBOARDING_ITEMS],
        "welcomeKit": {"prepared": False, "items": ["Laptop and accessories", "Welcome email", "Team introduction"]},
        "dayOnePlan": {"date": joining_date, "agenda": ["Welcome and orientation", "IT setup", "Meet your team", "First-week goals"]},
        "complete": False,
        "startedAt": now_iso(),
    }


def onboarding_ready(ob: dict) -> bool:
    return (all(i["verified"] for i in ob["checklist"]) and bool(ob["welcomeKit"]["prepared"]))


# --------------------------------------------------------------------------
# Evaluation and feedback: concept correctness, relevance, clarity (never length)
# --------------------------------------------------------------------------

_STOP = set(
    "the a an and or of to in on for with what how why when is are do does you your would could should "
    "it this that be as at by from about tell me describe explain can which".split()
)


def _words(text: str) -> list[str]:
    return re.findall(r"[a-z0-9%]+", (text or "").lower())


def _content_words(text: str) -> list[str]:
    return [w for w in _words(text) if len(w) > 2 and w not in _STOP]


def evaluate_answer(question: str, answer: str, concepts: list[dict] | None = None) -> dict:
    """Score one answer. concepts = [{"name": str, "syn": [str, ...]}, ...] the answer is expected to cover."""
    answer = answer or ""
    if not answer.strip():
        return {"concept": 0, "relevance": 0, "clarity": 0, "overall": 0, "covered": [],
                "missed": [c["name"] for c in concepts or []], "issues": ["no answer"]}
    low = f" {answer.lower()} "
    concept, covered, missed = None, [], []
    if concepts:
        for g in concepts:
            (covered if any(s in low for s in g.get("syn", [])) else missed).append(g["name"])
        concept = round(100 * len(covered) / len(concepts))

    qw = list(dict.fromkeys(_content_words(question)))
    aw = set(_content_words(answer))
    hit = sum(1 for w in qw if w in aw or any(x[:5] == w[:5] for x in aw))
    relevance = min(100, round(45 + 55 * hit / max(1, min(len(qw), 3))))
    if concept is not None:
        relevance = round(0.5 * relevance + 0.5 * max(concept, 20))

    sentences = [s for s in re.split(r"[.!?]+", answer) if s.strip()]
    avg_len = len(_words(answer)) / max(1, len(sentences))
    fillers = len(re.findall(r"\b(um+|uh+|basically|kind of|sort of|you know|stuff|things like that)\b", low))
    hedges = len(re.findall(r"\b(maybe|i think|not sure|i guess|probably|i don't know)\b", low))
    specific = bool(re.search(r"\d|for example|e\.g\.|such as|because|so that|which meant", answer, re.I))
    clarity, issues = 70, []
    if avg_len > 30:
        clarity -= 20
        issues.append("long, run-on sentences")
    elif avg_len >= 5:
        clarity += 10
    rate = (fillers + hedges) / max(1, len(sentences))
    if rate > 0:
        clarity -= min(35, round(rate * 30))
        issues.append('hedging ("I think", "not sure")' if hedges else "filler words")
    if specific:
        clarity += 15
    else:
        issues.append("no concrete example or detail")
    clarity = max(0, min(100, clarity))
    if relevance < 55:
        issues.append("didn't directly address the question")

    parts = [x for x in (concept, relevance, clarity) if x is not None]
    return {"concept": concept, "relevance": relevance, "clarity": clarity,
            "overall": round(sum(parts) / len(parts)), "covered": covered, "missed": missed, "issues": issues}


_NEG = re.compile(r"\b(weak|poor|lacks?|lacking|needs?|improve(ment)?|struggl\w*|slow|unclear|missed|confus\w*|limited|basic|gaps?|nervous|incorrect|wrong|not (good|clear|able|sure|confident))\b", re.I)
_POS = re.compile(r"\b(good|great|strong|excellent|solid|clear|confident|well|quick|fast|impressive|deep|thorough|structured)\b", re.I)
_SUBJECT = re.compile(r"^\s*(very |really )?(weak|poor|good|great|strong|excellent|solid|lacks?|lacking|needs?( some)?( improvement)?|improve|struggled|limited|basic)\s*((in|at|with|on|of)\s+)?((understanding|knowledge|grasp|skills?) (of|in)\s+)?", re.I)


def _cap(s: str) -> str:
    return s[:1].upper() + s[1:]


def _subject(hint: str) -> str:
    return _SUBJECT.sub("", hint).rstrip(".").strip() or hint


def feedback_from_hints(hints: list[str], round_label: str, version: int = 0) -> dict:
    """Turn short interviewer hints into structured feedback for the candidate."""
    openers_neg = ["Your interviewer noted", "The interviewer pointed out", "Feedback from this round:"]
    openers_pos = ["Your interviewer highlighted", "A clear positive from this round:", "The interviewer noted"]
    out = {"strengths": [], "weaknesses": [], "improvements": [], "studyTopics": [], "nextRoundTips": [],
           "basis": [f"{len(hints)} interviewer hint{'s' if len(hints) != 1 else ''}"]}
    for h in hints:
        subject = _subject(h)
        name = _cap(subject)
        if _NEG.search(h):
            out["weaknesses"].append({"point": name, "detail": f'{openers_neg[version % 3]} "{h.strip()}".'})
            out["improvements"].append({"area": name, "whyItMatters": "It was called out in this round, so expect it to come up again.",
                                        "practice": f"Review the fundamentals of {subject} and practise explaining them with a short example."})
            out["studyTopics"].append({"topic": name, "reason": f"Flagged in your {round_label}."})
        elif _POS.search(h):
            out["strengths"].append({"point": name, "detail": f'{openers_pos[version % 3]} "{h.strip()}". Keep using this strength in the next rounds.'})
        else:
            out["strengths"].append({"point": name, "detail": f'Interviewer observation: "{h.strip()}".'})
    if out["weaknesses"]:
        out["nextRoundTips"].append({"tip": "Prepare one concrete example for each area flagged above before your next round."})
    else:
        out["nextRoundTips"].append({"tip": "Keep your answers structured: context, action, result."})
    return out


def feedback_from_answers(evals: list[dict], round_label: str) -> dict:
    """Structured feedback from evaluate_answer() results of an AI-run round."""
    out = {"strengths": [], "weaknesses": [], "improvements": [], "studyTopics": [], "nextRoundTips": [],
           "basis": [f"{len(evals)} answer{'s' if len(evals) != 1 else ''} evaluated"]}
    for e in evals:
        topic = e.get("topic") or _cap(" ".join(_content_words(e.get("question", ""))[:3]) or "the question")
        if e["overall"] >= 75:
            out["strengths"].append({"point": topic, "detail": f"Strong answer ({e['overall']}/100): clear, relevant and covering the expected ideas."})
            continue
        if e["missed"]:
            out["weaknesses"].append({"point": topic, "detail": "Missing: " + ", ".join(e["missed"]) + "."})
            out["studyTopics"].append({"topic": topic, "reason": f"Key ideas missed in your {round_label}."})
        if e["issues"]:
            out["improvements"].append({"area": topic, "whyItMatters": "Clarity and relevance decide how convincing an answer is.",
                                        "practice": "Fix: " + "; ".join(e["issues"]) + "."})
    out["nextRoundTips"].append({"tip": "Answer the exact question first, then add one specific example with a number or result."})
    return out


# --------------------------------------------------------------------------
# Notifications
# --------------------------------------------------------------------------

def message_for(kind: str, c: dict, client: dict | None, extra: dict | None = None) -> tuple[str, str]:
    extra = extra or {}
    first = (c.get("name") or "there").split(" ")[0]
    role = c.get("role", "the role")
    company = (client or {}).get("name", "our team")
    label = round_info(c.get("stageId", ""), client, c).get("label", "")
    table = {
        "applied": (f"Application received for {role}", f"Hi {first}, thanks for applying for {role} at {company}. We have received your application."),
        "rejected": (f"Update on your {role} application", f"Hi {first}, thank you for your time. We will not be moving forward with your application for {role} at this time."),
        "hired": (f"Welcome to {company}!", f"Hi {first}, congratulations! You are now part of {company} as {role}."),
        "offer": (f"Your offer from {company}", f"Hi {first}, we are pleased to share your offer for {role}. Please review and e-sign it."),
        "onboarding": ("Your onboarding has started", f"Hi {first}, please submit your joining documents so we can prepare your first day."),
        "scheduled": (f"{extra.get('round', label)} scheduled", f"Hi {first}, your {extra.get('round', label)} is on {extra.get('slot')} ({extra.get('platform')}). Join: {extra.get('link')}"),
        "rescheduled": (f"{extra.get('round', label)} rescheduled", f"Hi {first}, your {extra.get('round', label)} is now on {extra.get('slot')} ({extra.get('platform')}). Join: {extra.get('link')}"),
        "meetingCancelled": (f"{extra.get('round', label)} cancelled", f"Hi {first}, your {extra.get('round', label)} on {extra.get('slot')} was cancelled. We will share a new time soon."),
        "assignmentSent": (f"{extra.get('round', label)} brief", f"Hi {first}, your {extra.get('round', label)} is ready. Please submit by {extra.get('due')}."),
        "roundAdded": ("An extra round was added", f"Hi {first}, an additional round, {extra.get('round')}, was added to your process."),
        "reminder": (f"Reminder: {label}", f"Hi {first}, a quick reminder about your {label} for {role}."),
    }
    return table.get(kind, (f"Update: {label}", f"Hi {first}, you have moved to {label} for {role}."))


def notify_channels(client: dict | None) -> dict:
    cl = client or {}
    return {"whatsapp": cl.get("notifyWhatsApp", True), "email": cl.get("notifyEmail", True)}


# --------------------------------------------------------------------------
# Reminders
# --------------------------------------------------------------------------

HOUR_MS = 3_600_000
REMINDER_TYPES = {
    "assessment": {"label": "Pending test / AI interview", "audience": "candidate"},
    "assignment": {"label": "Assignment deadline", "audience": "candidate"},
    "interview": {"label": "Upcoming interview", "audience": "candidate"},
    "documents": {"label": "Documents pending", "audience": "candidate"},
    "offer": {"label": "Offer awaiting response", "audience": "candidate"},
    "review": {"label": "Application review pending", "audience": "recruiter"},
    "schedule": {"label": "Interview not scheduled", "audience": "recruiter"},
    "feedback": {"label": "Interviewer feedback pending", "audience": "recruiter"},
    "advance": {"label": "Update status / move to next round", "audience": "recruiter"},
}
FIXED_DUE = {"assignment", "interview"}


def default_reminder_settings() -> dict:
    def t(due_after, lead, every, mx):
        return {"on": True, "dueAfter": due_after, "lead": lead, "every": every, "max": mx}
    return {"enabled": True, "types": {
        "assessment": t(72, 24, 24, 3), "assignment": {"on": True, "lead": 24, "every": 12, "max": 3},
        "interview": {"on": True, "lead": 24, "every": 23, "max": 2}, "documents": t(72, 48, 24, 3),
        "offer": t(72, 48, 24, 3), "review": t(24, 0, 24, 3), "schedule": t(24, 0, 24, 3),
        "feedback": t(24, 0, 24, 3), "advance": t(24, 0, 24, 3)}}


def validate_reminder_settings(s) -> str | None:
    if not isinstance(s, dict) or not isinstance(s.get("enabled"), bool):
        return "Turn automatic reminders on or off."

    def num(v, hi):
        return isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v <= hi

    for key, cfg in (s.get("types") or {}).items():
        meta = REMINDER_TYPES.get(key)
        if not meta:
            return f'Unknown reminder type "{key}".'
        label = meta["label"]
        if not isinstance(cfg.get("on"), bool):
            return f"{label}: choose on or off."
        if key not in FIXED_DUE and not num(cfg.get("dueAfter"), 2160):
            return f"{label}: due time must be 0–2160 hours."
        if not num(cfg.get("lead"), 720):
            return f"{label}: first reminder must be 0–720 hours before the due date."
        if not num(cfg.get("every"), 720):
            return f"{label}: repeat interval must be 0–720 hours."
        mx = cfg.get("max")
        if isinstance(mx, bool) or not isinstance(mx, int) or not 1 <= mx <= 10:
            return f"{label}: maximum reminders must be 1–10."
    return None


def _ms(iso: str | None) -> float | None:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000
    except ValueError:
        return None


def meeting_start_ms(m: dict) -> float:
    return datetime.fromisoformat(f"{m['date']}T{m['time']}:00+05:30").timestamp() * 1000


def entered_at_ms(c: dict) -> float | None:
    hist = c.get("history") or []
    if c.get("stageId") == "applied":
        e = next((x for x in reversed(hist) if x.get("round") == "applied"), None)
    else:
        e = next((x for x in hist if x.get("to") == c.get("stageId")), None)
    return _ms(e.get("at")) if e else None


def compute_reminders(candidates: list[dict], settings: dict, clients: dict[str, dict], now_ms: float) -> list[dict]:
    out: list[dict] = []
    for c in candidates:
        if c.get("status") != "active":
            continue
        rr = round_info(c["stageId"], clients.get(c.get("clientId")), c)
        start = entered_at_ms(c)

        def add(kind, due, extra=""):
            cfg = settings["types"].get(kind)
            if not cfg or not cfg.get("on") or due is None:
                return
            out.append({"key": "|".join(x for x in (kind, c["id"], c["stageId"], extra) if x), "type": kind,
                        "audience": REMINDER_TYPES[kind]["audience"], "cid": c["id"], "name": c.get("name"),
                        "role": c.get("role"), "clientId": c.get("clientId"), "round": c["stageId"],
                        "roundLabel": rr.get("label", c["stageId"]), "dueAt": due, "firstAt": due - cfg["lead"] * HOUR_MS})

        def after(kind, t):
            return None if t is None else t + settings["types"][kind].get("dueAfter", 0) * HOUR_MS

        fb = (c.get("feedback") or {}).get(c["stageId"]) or []
        kind = rr.get("kind")
        docs_in = (c.get("documents") or {}).get("received")
        if c["stageId"] == "applied":
            add("review", after("review", start))
        elif c["stageId"] == "offer":
            if (c.get("offer") or {}).get("status") == "sent":
                add("offer", after("offer", start))
            if not docs_in:
                add("documents", after("documents", start))
        elif c["stageId"] == "onboarding":
            if not docs_in:
                add("documents", after("documents", start))
        elif kind in ("ai", "aiVideo"):
            if rr.get("remind") is not False:
                add("assessment", after("assessment", start))
        elif kind == "assignment":
            if rr.get("remind") is not False and (c.get("assignment") or {}).get("sent") and c["assignment"].get("dueAt"):
                add("assignment", _ms(c["assignment"]["dueAt"]), c["assignment"]["dueAt"])
        elif kind == "human":
            if fb:
                add("advance", after("advance", max(_ms(f.get("at")) or 0 for f in fb)))
            elif not c.get("meeting"):
                add("schedule", after("schedule", start))
            else:
                m = c["meeting"]
                st = meeting_start_ms(m)
                end = st + (m.get("duration") or 45) * 60_000
                mk = f"{m['date']}T{m['time']}"
                if now_ms < st:
                    add("interview", st, mk)
                elif now_ms >= end:
                    add("feedback", after("feedback", end), mk)
    return out


def reminder_state(item: dict, log: list[dict], cfg: dict, now_ms: float) -> dict:
    """log is newest first; each entry has key and sentAt (ISO)."""
    sent = [entry for entry in log if entry["key"] == item["key"]]
    count = len(sent)
    last = _ms(sent[0]["sentAt"]) if sent else None
    nxt = None
    if count < cfg["max"]:
        if last is None:
            nxt = item["firstAt"]
        elif cfg["every"] > 0:
            nxt = max(item["firstAt"], last + cfg["every"] * HOUR_MS)
    if item["type"] == "interview" and nxt is not None and nxt >= item["dueAt"]:
        final_at = item["dueAt"] - HOUR_MS
        nxt = final_at if last is not None and last < final_at - 5 * 60_000 else None
    overdue = item["type"] != "interview" and now_ms > item["dueAt"]
    if count >= cfg["max"]:
        status = "max"
    elif nxt is None:
        status = "sent"
    elif now_ms >= nxt:
        status = "due"
    else:
        status = "reminded" if count else "scheduled"
    return {"count": count, "last": last, "next": nxt, "overdue": overdue, "status": status,
            "sendNow": nxt is not None and now_ms >= nxt}


def reminder_route(item: dict, c: dict, client: dict | None) -> dict:
    prefs = notify_channels(client)
    if item["audience"] == "candidate":
        channels = [ch for ch, ok in (("whatsapp", prefs["whatsapp"] and c.get("phone")), ("email", prefs["email"] and c.get("email"))) if ok]
        to = [v for ch, v in (("email", c.get("email")), ("whatsapp", c.get("phone"))) if ch in channels and v]
        return {"channels": channels, "to": to, "blocked": None if channels else "WhatsApp and Email are off for this client"}
    rc = (client or {}).get("recruiter") or {}
    emails = list(dict.fromkeys(e for e in [rc.get("email"), *((c.get("meeting") or {}).get("interviewers", []) if item["type"] == "feedback" else [])] if e))
    channels = [ch for ch, ok in (("whatsapp", prefs["whatsapp"] and rc.get("phone")), ("email", prefs["email"] and emails)) if ok]
    to = [*(emails if "email" in channels else []), *([rc["phone"]] if "whatsapp" in channels else [])]
    blocked = None
    if not channels:
        blocked = "Add a recruiter contact in Client Settings" if not rc.get("email") and not rc.get("phone") else "WhatsApp and Email are off for this client"
    return {"channels": channels, "to": to, "blocked": blocked}


def reminder_text(item: dict, c: dict) -> tuple[str, str]:
    first = (c.get("name") or "").split(" ")[0]
    due = datetime.fromtimestamp(item["dueAt"] / 1000, tz=timezone.utc).strftime("%d %b %Y, %H:%M UTC")
    label, role, name = item["roundLabel"], c.get("role"), c.get("name")
    t = {
        "assessment": (f"Reminder: complete your {label}", f"Hi {first}, your {label} for {role} is still pending. Please complete it by {due}."),
        "assignment": (f"Reminder: {label} due {due}", f"Hi {first}, your {label} for {role} is due by {due}. Please submit it before the deadline."),
        "interview": (f"Reminder: {label} on {c.get('scheduled')}", f"Hi {first}, your {label} for {role} is on {c.get('scheduled')}." + (f" Join here: {c['meeting']['link']}" if c.get("meeting", {}) and c["meeting"].get("link") else "")),
        "documents": ("Reminder: joining documents pending", f"Hi {first}, please submit your joining documents (ID proof, address proof, education certificates and previous employment letters) by {due}."),
        "offer": ("Reminder: your offer is waiting", f"Hi {first}, your offer for {role} is waiting for your response. Please review and e-sign it by {due}."),
        "review": (f"Review pending: {name}", f"{name} applied for {role} and is waiting for an application review. Please review by {due}."),
        "schedule": (f"Schedule {label}: {name}", f"{name} ({role}) is in {label}, but no interview is scheduled yet. Please schedule it by {due}."),
        "feedback": (f"Feedback pending: {label} with {name}", f"The {label} with {name} ({role}) has ended. Please record interviewer feedback by {due}."),
        "advance": (f"Update status: {name}", f"Feedback for {name}'s {label} is recorded. Please move them to the next round or update their status by {due}."),
    }[item["type"]]
    return t
