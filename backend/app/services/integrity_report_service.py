"""
INTEGRITY REPORT for AI interviews  (interviewer-only)
======================================================

Builds the same kind of review the Live Interview Guard report gives,
from what the AI interview already measures:

  * FINAL REVIEW STATUS with the reasons ("Why")
  * marks by question and category, category-wise result, level check
  * monitoring summary (phone, reading, typing sounds, voice, coverage)
  * per question: answer structure (natural / partly / structured =
    looks read), wording, eyes / voice / phone details, thinking vs
    reading, a review score and "ask a follow-up"
  * pattern analysis (phone beside the laptop, second screen,
    thinking vs reading)
  * event timeline (mm:ss) and behaviour fusion alerts (several
    signals at the same time)

Everything is a REVIEW INDICATOR, not proof. All thresholds are the
constants below. Pure functions: easy to test and to tune.
"""

from __future__ import annotations

import re
from collections import Counter
from datetime import datetime
from typing import Any


# ---------------------------------------------------------
# SETTINGS
# ---------------------------------------------------------

STRUCTURED_AT = 45          # answer structure score -> "looks read"
PARTLY_AT = 20
RISK_HIGH_AT = 55           # per-question review score
RISK_MEDIUM_AT = 30
REPEATED_PATTERN_AT = 3     # this many flagged answers = a pattern
FUSION_GAP_S = 60           # signals closer than this belong together
FUSION_MAX_SPAN_S = 120     # one alert window is at most this long
MIN_TEXT_WORDS = 12
DOWN_EPISODES_AT = 2        # looked down / away this many times in one answer
DOWN_EPISODE_GAP_S = 4      # events closer than this = the same look
LONG_BREAK_S = 15 * 60      # a gap this long inside the interview = a break

# eyes left the screen (events + proof photos)
DOWN_EVENT_TYPES = {"looking_down", "repeated_looking_down", "looking_away"}
DOWN_PHOTO_TYPES = {"looking_down", "repeated_looking_down", "looking_off", "reading", "phone_detected"}

CATEGORY_STRONG_AT = 70
CATEGORY_FAIR_AT = 50

LEVELS = {
    "beginner": ("Beginner (0-2 years)", 50,
                 "a correct basic definition in simple words"),
    "intermediate": ("Intermediate (2-5 years)", 60,
                     "correct definition plus a practical example or reason"),
    "advanced": ("Advanced (5+ years)", 70,
                 "a correct answer with trade-offs, limits and real project experience"),
}
LEVEL_ALIASES = {
    "basic": "beginner", "fresher": "beginner", "entry": "beginner",
    "junior": "beginner", "easy": "beginner",
    "medium": "intermediate", "mid": "intermediate",
    "expert": "advanced", "senior": "advanced", "hard": "advanced",
}

# signals that can make a PRIORITY fusion alert
STRONG_TYPES = {
    "phone_detected", "reading", "ai_wording", "typing_sounds",
    "answer_pasted", "two_voices", "multiple_faces", "multiple_faces_detected",
    "looking_down", "repeated_looking_down", "virtual_camera",
    "repeated_hand_movement", "hands_below_frame", "object_detected", "arm_movement", "reading_repeat",
    "screen_cheating",
    # v119: coding round
    "coding_copy_question", "coding_paste_blocked", "coding_tab_left",
}

# events shown in the timeline / fusion (not information events)
RISK_EVENTS = {
    "phone_detected": "Phone",
    "looking_down": "Looking down",
    "repeated_looking_down": "Looking down (repeated)",
    "looking_away": "Looking away",
    "multiple_faces": "Extra person",
    "multiple_faces_detected": "Extra person",
    "face_not_found": "Face not visible",
    "no_face_detected": "Face not visible",
    "eyes_closed": "Eyes closed",
    "tab_left": "Left the page",
    "candidate_left_interview_page": "Left the page",
    "answer_pasted": "Pasted text",
    "typing_sounds": "Typing sounds",
    "virtual_camera": "Virtual camera",
    "hand_near_face": "Hand at the face",
    "repeated_hand_movement": "Repeated hand movement",
    "hands_below_frame": "Hands below the camera",
    "object_detected": "Book / second device",
    "arm_movement": "Arm / elbow movement",
    "reading_repeat": "Read the same spot again",
    # v104: screen sharing
    "screen_cheating": "Cheating on shared screen",
    "screen_share_stopped": "Stopped screen sharing",
    "screen_not_entire": "Shared only a window / tab",
    "extra_monitor": "Second monitor",
    # v119: coding round
    "coding_copy_question": "Copied the coding problem",
    "coding_paste_blocked": "Pasted code from outside",
    "coding_tab_left": "Left the coding test",
    "coding_fullscreen_exit": "Left full screen (coding)",
    "coding_auto_submitted": "Coding auto-submitted",
}

HAND_EVENTS = {"hand_near_face", "repeated_hand_movement", "hands_below_frame", "arm_movement"}

# what a proof photo shows (snapshots, not timeline events)
SNAPSHOT_LABELS = {
    "phone_detected": "Phone in view",
    "multiple_faces": "Extra person",
    "looking_down": "Looking down",
    "repeated_looking_down": "Looking down (repeated)",
    "looking_off": "Looked away 4+ s while answering",
    "reading": "Reading-like eye movement",
    "hand_near_face": "Hand held at the face",
    "repeated_hand_movement": "Repeated hand movement",
    "hands_below_frame": "Hands went below the camera",
    "object_detected": "Book / second laptop / second screen (YOLO)",
    "arm_movement": "Arm / elbow moved (hand out of view)",
    "reading_repeat": "Looked at the SAME spot of the screen again (repeated reading pattern)",
    "screen_cheating": "Shared screen: cheating seen by AI",
    "tab_left_screen": "Left the coding test - what was on the screen",
}

# ---------------------------------------------------------
# TEXT HELPERS
# ---------------------------------------------------------

_WORD = re.compile(r"[A-Za-z']+")
_SENT = re.compile(r"(?<=[.!?])\s+")
FILLERS = {"um", "umm", "uh", "uhh", "uhm", "hmm", "hm", "er", "erm", "ah", "eh"}
_HESITATION = re.compile(
    r"\b(?:um+|uh+|hmm+|erm?|let me think|i mean|you know|sort of|kind of)\b",
    re.I,
)
_SELF_FIX = re.compile(r"\b(?:sorry|no wait|i mean|what i mean)\b", re.I)
_FIRST_PERSON = re.compile(r"\b(?:i|i'm|i've|i'd|me|my|we|our|us)\b", re.I)
_DEFINITION_OPEN = re.compile(
    r"^\s*(?:the\s+)?[\w\s/+-]{1,40}?\s(?:is|are)\s(?:a|an|the)\s.{3,120}?"
    r"\b(?:that|which|used|where|of|for)\b",
    re.I,
)
_PARALLEL_DEF = re.compile(r"\b[\w-]+\s(?:is|are)\s(?:a|an|the)\b", re.I)
_FORMAL = re.compile(
    r"\b(?:which|whereby|such as|including|in order to|due to|therefore|"
    r"however|whereas|furthermore|moreover|additionally|in addition|"
    r"as a result|consequently|is used to|are used to|refers to)\b",
    re.I,
)
_LIST3 = re.compile(r"(?:\b[\w-]+(?:\s[\w-]+){0,2},\s){2,}(?:and\s|or\s)?[\w-]+", re.I)
_NUMBERED = re.compile(r"(?:^|\s)(?:\d+[.)]|first(?:ly)?,|second(?:ly)?,|third(?:ly)?,)", re.I)

_DEPTH = {
    "example": re.compile(r"\b(?:for example|for instance|e\.g\.|such as|in my project|like when)\b", re.I),
    "reason": re.compile(r"\b(?:because|so that|since|the reason|that is why|due to)\b", re.I),
    "trade-off": re.compile(r"\b(?:trade-?off|on the other hand|whereas|but|however)\b", re.I),
    "limitation": re.compile(r"\b(?:limitation|drawback|downside|disadvantage|cannot|can't|not suitable)\b", re.I),
    "when to use": re.compile(r"\b(?:use it when|when to use|best for|suitable for|prefer|choose)\b", re.I),
    "performance": re.compile(r"\b(?:faster|slower|performance|memory|complexity|o\(\w+\)|scal\w+)\b", re.I),
}


def _words(text: str) -> list[str]:
    return _WORD.findall(text or "")


def _sentences(text: str) -> list[str]:
    return [x for x in _SENT.split((text or "").strip()) if _words(x)]


def _repeats(text: str) -> list[str]:
    """Spoken slips: 'data data', 'in data ... in data' (restarts)."""

    toks = [t.lower() for t in _words(text)]
    found = []
    for i in range(1, len(toks)):
        if toks[i] == toks[i - 1] and len(toks[i]) > 1 and toks[i] not in FILLERS:
            found.append(f"{toks[i]} {toks[i]}")
    for k in (2, 3):
        for i in range(0, len(toks) - 2 * k + 1):
            a, b = toks[i:i + k], toks[i + k:i + 2 * k]
            if a == b and any(len(t) > 2 for t in a):
                found.append(" ".join(a) + " ... " + " ".join(b))
    # keep order, drop duplicates
    out = []
    for f in found:
        if f not in out:
            out.append(f)
    return out


# ---------------------------------------------------------
# ANSWER STRUCTURE  (answer text only)
# ---------------------------------------------------------

def answer_structure(text: str | None) -> dict:
    """
    How the answer is built: NATURAL (own words) / PARTLY / STRUCTURED
    (looks read from ChatGPT / notes), with the evidence.
    """

    from app.services.human_ai_service import _AI_PHRASE_RE

    text = " ".join(str(text or "").split())
    words = _words(text)
    n = len(words)

    if n < MIN_TEXT_WORDS:
        return {
            "label": "TOO_SHORT", "title": "Too short", "score": 0,
            "evidence": [], "words": n, "slips": [], "hesitations": 0,
            "sentences": len(_sentences(text)), "avg_words": n,
            "even": False, "personal": bool(_FIRST_PERSON.search(text)),
            "style": "-", "textbook": [],
        }

    sents = _sentences(text)
    lens = [len(_words(s)) for s in sents] or [n]
    avg = sum(lens) / len(lens)
    sd = (sum((x - avg) ** 2 for x in lens) / len(lens)) ** 0.5
    even = len(lens) >= 3 and avg >= 10 and sd / avg < 0.25

    slips = _repeats(text) + [m.group(0) for m in _SELF_FIX.finditer(text)]
    hes = len(_HESITATION.findall(text))
    personal = bool(_FIRST_PERSON.search(text))
    textbook = sorted({m.group(0).lower() for m in _AI_PHRASE_RE.finditer(text)})
    formal = len(_FORMAL.findall(text))
    lists = len(_LIST3.findall(text))
    parallel = len(_PARALLEL_DEF.findall(text))
    definition = bool(_DEFINITION_OPEN.search(sents[0] if sents else text))
    numbered = len(_NUMBERED.findall(text))

    score = 0
    ev = []
    if definition:
        score += 20
        ev.append('starts with a definition sentence ("X is a ... that ...")')
    if parallel >= 3:
        score += 20
        ev.append(f'{parallel} parallel definitions ("X is the ..., Y is the ...")')
    if formal:
        score += min(16, 8 * formal)
        ev.append(f"{formal} formal linking word(s) (which / such as / in addition / is used to)")
    if lists:
        score += min(20, 10 * lists)
        ev.append(f"{lists} list(s) of 3+ items")
    if numbered >= 2:
        score += 10
        ev.append("numbered / firstly-secondly structure")
    if even:
        score += 15
        ev.append(f"{len(lens)} sentences of almost the same length (about {round(avg)} words each)")
    elif len(lens) >= 2 and avg >= 14:
        ev.append(f"complete sentences (about {round(avg)} words each)")
    if textbook:
        score += min(20, 10 * len(textbook))
        ev.append(f"{len(textbook)} textbook / ChatGPT phrase(s): " + "; ".join(f'"{t}"' for t in textbook[:3]))
    if n >= 40 and not slips and not hes:
        score += 20
        ev.append("no slip at all in a long answer (no um / restart / repeat)")

    if slips:
        score -= min(30, 8 * len(slips))
        shown = ", ".join(f'"{x}"' for x in slips[:2])
        ev.append(f"but {len(slips)} slip(s) / restart(s) ({shown}) - sounds like own words")
    if hes:
        score -= min(18, 6 * hes)
    if personal:
        score -= 10

    score = max(0, min(100, score))

    if score >= STRUCTURED_AT:
        label, title = "STRUCTURED", "STRUCTURED (looks read)"
    elif score >= PARTLY_AT:
        label, title = "PARTLY", "PARTLY structured"
    else:
        label, title = "NATURAL", "NATURAL (own words)"

    if len(slips) >= 3:
        style = "SPOKEN"
    elif not slips and not hes:
        style = "WRITTEN-like"
    else:
        style = "mixed"

    return {
        "label": label, "title": title, "score": score, "evidence": ev,
        "words": n, "slips": slips, "hesitations": hes,
        "sentences": len(lens), "avg_words": round(avg), "even": even,
        "personal": personal, "style": style, "textbook": textbook,
    }


def structure_summary(s: dict) -> str:
    if s["label"] == "TOO_SHORT":
        return "Too short to judge."
    verdict = {
        "STRUCTURED": "looks READ from ChatGPT / notes",
        "PARTLY": "partly structured",
        "NATURAL": "looks like own words",
    }[s["label"]]
    ev = "; ".join(s["evidence"]) or "no structure signs"
    return f"{s['title'].split(' (')[0].title()} answer ({s['score']}/100): {ev} - {verdict}."


def wording_summary(s: dict) -> str:
    if s["label"] == "TOO_SHORT":
        return "No / too little answer speech captured."
    parts = [
        f"Style: {s['style']} ({len(s['slips'])} slip(s))",
        f"{s['sentences']} sentence(s), about {s['avg_words']} words each"
        + (" (very even)" if s["even"] else ""),
        f"{s['hesitations']} hesitation(s)",
        "Personal wording present" if s["personal"]
        else "No personal wording (I / my project)",
    ]
    if s["textbook"]:
        parts.append(
            f"{len(s['textbook'])} stock AI / textbook phrase(s): "
            + "; ".join(f'"{t}"' for t in s["textbook"][:3])
        )
    else:
        parts.append("No stock AI / textbook phrases")
    return ". ".join(parts) + "."


def depth_signals(text: str | None) -> list[str]:
    return [k for k, rx in _DEPTH.items() if rx.search(text or "")]


# ---------------------------------------------------------
# TIME HELPERS
# ---------------------------------------------------------

def _dt(value) -> datetime | None:
    if not value:
        return None
    if isinstance(value, datetime):
        return value
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


def _rel(value, start: datetime | None) -> float | None:
    t = _dt(value)
    if t is None or start is None:
        return None
    try:
        return max(0.0, (t - start).total_seconds())
    except TypeError:  # naive vs aware
        return max(0.0, (t.replace(tzinfo=None) - start.replace(tzinfo=None)).total_seconds())


def mmss(seconds: float | None) -> str:
    if seconds is None:
        return "--:--"
    seconds = int(round(seconds))
    return f"{seconds // 60:02d}:{seconds % 60:02d}"


# ---------------------------------------------------------
# MAIN
# ---------------------------------------------------------

def build_integrity(
    *,
    qa: list[dict],
    gaze: dict | None,
    flag: dict | None,
    events: list[dict] | None,
    evidence: list[dict] | None = None,
    voice_answers: dict | None = None,
    liveness: dict | None = None,
    identity: dict | None = None,
    started_at=None,
    level: str | None = None,
    overall_score: float | None = None,
) -> dict[str, Any]:

    flag = flag or {}
    events = [e for e in (events or []) if isinstance(e, dict)]
    evidence = [e for e in (evidence or []) if isinstance(e, dict)]
    voice_answers = voice_answers or {}
    liveness = liveness or {}
    start = _dt(started_at)
    gaze_rows = {
        r.get("question"): r for r in (gaze or {}).get("questions") or []
    }

    # ---- numbering: main question n + its follow-ups ----
    mains = [q for q in qa if not q.get("is_follow_up")]
    numbered = []
    n = 0
    for item in qa:
        if not item.get("is_follow_up"):
            n += 1
            numbered.append({**item, "main": n, "label": f"Q{n}"})
        else:
            numbered.append({**item, "main": n or 1, "label": f"Q{n or 1}+"})

    # ---- answer windows (for events per question) ----
    windows = {}
    prev_end = 0.0
    for m in range(1, len(mains) + 1):
        times = [
            _rel(x.get("answered_at"), start)
            for x in numbered if x["main"] == m and x.get("answered_at")
        ]
        times = [t for t in times if t is not None]
        end = max(times) if times else None
        if end is not None:
            windows[m] = (prev_end, end)
            prev_end = end

    def question_of(seconds):
        if seconds is None:
            return None
        for m, (a, b) in windows.items():
            if a < seconds <= b + 5:
                return m
        return None

    timed_events = []
    for e in events:
        kind = e.get("type")
        if kind not in RISK_EVENTS:
            continue
        sec = _rel(e.get("at"), start)
        timed_events.append({**e, "sec": sec, "q": question_of(sec)})
    typing_by_q = Counter(e["q"] for e in timed_events if e["type"] == "typing_sounds")
    phone_by_q = Counter(e["q"] for e in timed_events if e["type"] == "phone_detected")
    paste_by_q = Counter(e["q"] for e in timed_events if e["type"] == "answer_pasted")
    # v80: YOLO object & person check (phone / extra person / book, second device)
    extra_by_q = Counter(e["q"] for e in timed_events if e["type"] in {"multiple_faces", "multiple_faces_detected"})
    object_by_q = Counter(e["q"] for e in timed_events if e["type"] == "object_detected")
    repeat_by_q = Counter(e["q"] for e in timed_events if e["type"] == "reading_repeat")
    screen_by_q = Counter(e["q"] for e in timed_events if e["type"] == "screen_cheating")
    hand_by_q: dict = {}
    for e in timed_events:
        if e["type"] in HAND_EVENTS and e.get("q"):
            hand_by_q.setdefault(e["q"], Counter())[e["type"]] += 1
    left_by_q = Counter(
        e["q"] for e in timed_events
        if e["type"] in {"tab_left", "candidate_left_interview_page"}
    )

    # how many separate times the eyes went down / away in each answer
    # (monitoring events + proof photos, the same look counted once)
    looks: dict = {}
    for e in timed_events:
        if e["type"] in DOWN_EVENT_TYPES and e.get("q") and e.get("sec") is not None:
            looks.setdefault(e["q"], []).append(e["sec"])
    for e in evidence:
        q = e.get("question")
        sec = _rel(e.get("at"), start)
        if e.get("type") in DOWN_PHOTO_TYPES and q and sec is not None:
            looks.setdefault(q, []).append(sec)
    down_by_q = {}
    for q, secs in looks.items():
        secs.sort()
        episodes, last = 0, None
        for t in secs:
            if last is None or t - last > DOWN_EPISODE_GAP_S:
                episodes += 1
            last = t
        down_by_q[q] = episodes
    intro_down = down_by_q.get(1, 0)

    # a long break inside the interview (left and came back much later)
    stamps = sorted(
        [t for t in (e.get("sec") for e in timed_events) if t is not None]
        + [t for t in (_rel(x.get("answered_at"), start) for x in qa) if t is not None]
    )
    long_break = None
    for a, b in zip(stamps, stamps[1:]):
        if b - a >= LONG_BREAK_S and (long_break is None or b - a > long_break["gap"]):
            long_break = {"from": a, "to": b, "gap": b - a}
    break_q = question_of(long_break["to"]) if long_break else None

    per_answer = {a.get("question"): a for a in flag.get("answers") or []}
    ai_like_by_q = Counter(
        a.get("question") for a in flag.get("answers") or [] if a.get("ai_like")
    )
    readout_by_q: dict = {}
    for a in flag.get("answers") or []:
        if a.get("read_out_text"):
            readout_by_q.setdefault(a.get("question"), []).extend(a.get("readout_phrases") or [])
    person_bad = [
        s for s in flag.get("signals") or []
        if s.get("group") in {"face", "voice"} and s.get("status") == "bad"
        and not s.get("per_question")
    ]

    # ---- per main question ----
    rows = []
    for m in range(1, len(mains) + 1):
        items = [x for x in numbered if x["main"] == m]
        main_item = items[0]
        g = gaze_rows.get(m) or {}
        struct = answer_structure(main_item.get("answer"))
        follow_structs = [
            (x["label"], answer_structure(x.get("answer")))
            for x in items[1:] if (x.get("answer") or "").strip()
        ]
        voice = voice_answers.get(str(m)) or {}
        assessed = bool(g.get("assessed"))

        # thinking vs reading
        r_pts, t_pts, r_why, t_why = 0, 0, [], []
        down = g.get("down_pct") or 0
        if assessed and down >= 60:
            r_pts += 25
            r_why.append(f"eyes / head lowered {down}% of the answer")
        if g.get("reading"):
            r_pts += 20
            r_why.append(f"reading-like eye sweeps ({g.get('sweeps', 0)}x)")
        if (g.get("phone_s") or 0) >= 5:
            r_pts += 15
            r_why.append(f"phone visible for {g['phone_s']}s")
        if (g.get("longest_off_s") or 0) >= 8:
            r_pts += 10
            r_why.append(f"looked away for {g['longest_off_s']}s at a stretch while answering")
        if struct["label"] == "STRUCTURED":
            r_pts += 15
            r_why.append("perfectly structured answer")
        elif struct["label"] == "PARTLY":
            r_pts += 7
        if ai_like_by_q.get(m):
            r_pts += 15
            r_why.append("ChatGPT / AI-style wording")
        if voice.get("level") == "READ_LIKE":
            r_pts += 15
            r_why.append("voice sounds read out")
        if typing_by_q.get(m):
            r_pts += 10
            r_why.append(f"keyboard-like clicks {typing_by_q[m]} time(s)")
        if paste_by_q.get(m):
            r_pts += 20
            r_why.append("text pasted into the answer box")
        downs = down_by_q.get(m, 0)
        if downs >= DOWN_EPISODES_AT:
            r_pts += min(30, 10 + 5 * downs)
            r_why.append(
                f"looked down / away {downs} times while answering (phone / notes?)"
                + (f" - {intro_down} time(s) in the intro" if m != 1 else ""))
        readout = list(dict.fromkeys(readout_by_q.get(m) or []))
        if readout and not ai_like_by_q.get(m):
            r_pts += 20
            r_why.append("ChatGPT phrases read aloud (" + ", ".join(readout[:3]) + ")")
        if left_by_q.get(m):
            r_pts += 10
            r_why.append(f"left the interview page {left_by_q[m]} time(s) during this answer")
        hands_q = hand_by_q.get(m) or Counter()
        phone_hands = hands_q.get("repeated_hand_movement", 0) + hands_q.get("hands_below_frame", 0) + hands_q.get("arm_movement", 0)
        if phone_hands:
            r_pts += min(15, 8 * phone_hands)
            r_why.append(
                "hands: " + ", ".join(
                    f"{RISK_EVENTS[k].lower()} x{v}" for k, v in hands_q.items()
                    if k != "hand_near_face"))
        if hands_q.get("hand_near_face"):
            r_pts += 5
            r_why.append(f"hand held at the face x{hands_q['hand_near_face']}")
        if phone_by_q.get(m):
            r_pts += min(40, 25 * phone_by_q[m])
            r_why.append(f"mobile phone seen by the camera x{phone_by_q[m]}")
        if extra_by_q.get(m):
            r_pts += min(40, 25 * extra_by_q[m])
            r_why.append(f"another person in view x{extra_by_q[m]}")
        if repeat_by_q.get(m):
            r_pts += min(50, 30 * repeat_by_q[m])
            r_why.append(f"looked at the SAME spot of the screen again x{repeat_by_q[m]} (repeated reading pattern)")
        if screen_by_q.get(m):
            r_pts += min(60, 40 * screen_by_q[m])
            r_why.append(f"AI saw ChatGPT / search / notes on the shared screen x{screen_by_q[m]}")
        if object_by_q.get(m):
            r_pts += min(30, 15 * object_by_q[m])
            r_why.append(f"book / second laptop / second screen seen x{object_by_q[m]}")
        if break_q == m:
            r_pts += 10
            r_why.append(f"answered after a {round(long_break['gap'] / 3600, 1)} h break")
        if voice.get("speakers") == 2:
            r_pts += 20
            r_why.append("two voices heard")

        hes = struct["hesitations"] + sum(f[1]["hesitations"] for f in follow_structs)
        slips = len(struct["slips"]) + sum(len(f[1]["slips"]) for f in follow_structs)
        if hes:
            t_pts += min(18, 6 * hes)
            t_why.append(f"{hes} hesitation(s) (um / let me think)")
        if slips:
            t_pts += min(18, 6 * slips)
            t_why.append(f"{slips} self-correction(s) / repeat(s)")
        if assessed and (g.get("gaze_pct") or 0) >= 80 and downs < DOWN_EPISODES_AT:
            t_pts += 15
            t_why.append(f"eyes on screen {g['gaze_pct']}%")
        # ChatGPT also writes "I would use ..." - personal words only
        # count a little, and not for a ChatGPT-sounding answer
        if struct["personal"] and not readout:
            t_pts += 5
            t_why.append("personal wording (I / my project)")
        if voice.get("level") == "NATURAL":
            t_pts += 10
            t_why.append("natural spoken voice")

        has_text = struct["label"] != "TOO_SHORT" or any(
            f[1]["label"] != "TOO_SHORT" for f in follow_structs)
        if not has_text:
            mode = "INSUFFICIENT"
        elif r_pts >= 40 and r_pts > t_pts + 10:
            mode = "READING"
        elif t_pts >= r_pts:
            mode = "THINKING"
        else:
            mode = "MIXED"

        risk = max(0, min(100, round(
            r_pts - 0.5 * t_pts + 0.3 * (g.get("points") or 0)
        )))
        if person_bad:
            risk = max(risk, RISK_HIGH_AT)
        # AI-like wording / pasted text: at least MEDIUM, HIGH with reading
        if ai_like_by_q.get(m) or paste_by_q.get(m):
            risk = max(risk, RISK_HIGH_AT if r_pts >= 40 else RISK_MEDIUM_AT + 10)
        # read out = ChatGPT phrases + eyes leaving the screen / typing /
        # leaving the page in the same answer
        backed = (
            downs >= DOWN_EPISODES_AT or g.get("reading") or typing_by_q.get(m) or phone_hands
            or left_by_q.get(m) or paste_by_q.get(m) or voice.get("level") == "READ_LIKE"
        )
        read_out = bool(readout) and bool(backed)
        if read_out:
            risk = max(risk, RISK_HIGH_AT)
        elif readout or downs >= DOWN_EPISODES_AT or phone_hands >= 2:
            risk = max(risk, RISK_MEDIUM_AT)
        level_q = (
            "HIGH" if risk >= RISK_HIGH_AT
            else "MEDIUM" if risk >= RISK_MEDIUM_AT else "LOW"
        )

        # why the answer text looks AI-written (main answer or follow-up)
        ai_reasons = sorted({
            reason
            for a in (flag.get("answers") or [])
            if a.get("question") == m and a.get("ai_like")
            for reason in (a.get("reasons") or [])
        })

        # side looks: phone / notes beside the laptop
        left, right = g.get("left_s") or 0, g.get("right_s") or 0
        side = None
        if assessed and (left + right) >= 2:
            dom = "LEFT" if left >= right else "RIGHT"
            share = max(left, right) / (left + right)
            if share >= 0.75:
                side = {"side": dom, "share": round(share * 100),
                        "strong": bool(phone_by_q.get(m) or (g.get("phone_s") or 0) >= 3)}

        # short summary (first line)
        if mode == "READING":
            summary = "Likely reading: " + " + ".join(r_why[:3]) + "."
        elif mode == "MIXED":
            summary = "Possible reading: " + " + ".join(r_why[:2] or ["some reading clues"]) + "."
        elif mode == "THINKING":
            summary = "Not reading: " + (", ".join(t_why[:2]) or "no reading clues") + "."
        else:
            summary = "Not enough data (answer too short / face hidden)."
        if ai_reasons:
            summary = (
                "AI-style answer text: " + "; ".join(ai_reasons[:3]) + ". " + summary
            )
        elif read_out:
            summary = "ChatGPT answer read aloud: " + " + ".join(r_why[:3]) + "."

        eyes = []
        if assessed:
            if down >= 50:
                eyes.append(f"Eyes / head pointed down for {down}% of the answer (phone or notes?)")
            if (g.get("longest_off_s") or 0) >= 8:
                eyes.append(f"Looked away / down for {g['longest_off_s']}s at a stretch while answering")
            if (g.get("phone_s") or 0) >= 1:
                eyes.append(f"A phone-like object was visible for {g['phone_s']}s (check the snapshots)")
            if phone_by_q.get(m):
                eyes.append(f'The camera logged "phone visible" {phone_by_q[m]} time(s) during this answer')
            if side:
                eyes.append(f"Looked to the SAME side ({side['side']}) in {side['share']}% of side looks")
            if g.get("glances"):
                eyes.append(
                    f"Looked off-screen {g['glances']} time(s) (sideways {g.get('side_pct', 0)}%, "
                    f"downwards {down}% of the time)")
            if downs >= DOWN_EPISODES_AT:
                eyes.append(
                    f"Looked down / away {downs} separate times during this answer"
                    + (f" (the intro: {intro_down})" if m != 1 else ""))
            if not eyes:
                eyes.append("Eyes stayed on the screen; no reading pattern seen")
        else:
            eyes.append("Eye movement not measured for this answer")
        photos = [x for x in evidence if x.get("question") == m]
        if photos:
            kinds = ", ".join(sorted({SNAPSHOT_LABELS.get(x.get("type"), x.get("type")) for x in photos}))
            eyes.append(f"{len(photos)} proof photo(s) taken during this answer ({kinds}) - see Evidence snapshots")
        if typing_by_q.get(m):
            eyes.append(f"Keyboard-like clicks heard {typing_by_q[m]} time(s) while answering (searching / chatting?)")
        if readout:
            eyes.append("Typical ChatGPT phrases in the spoken answer: " + ", ".join(readout[:5]))
        if left_by_q.get(m):
            eyes.append(f"Left the interview page {left_by_q[m]} time(s) during this answer")
        if hands_q:
            eyes.append(
                "Hands: " + ", ".join(f"{RISK_EVENTS[k].lower()} {v} time(s)" for k, v in hands_q.items()))
        if break_q == m:
            eyes.append(
                f"Came back after a {round(long_break['gap'] / 3600, 1)} h break "
                f"({mmss(long_break['from'])} -> {mmss(long_break['to'])}) and then answered")
        if voice.get("level"):
            eyes.append(f"Voice: {voice['level'].replace('_', '-').lower()}"
                        + (f" ({', '.join(voice.get('reasons') or [])[:80]})" if voice.get("reasons") else ""))
        if voice.get("speakers") == 2:
            eyes.append("TWO different voices were heard in this answer")

        # Human / AI for this question (same logic for web + PDF)
        if mode == "INSUFFICIENT":
            who, who_why = "-", "no answer"
        elif person_bad:
            who, who_why = "AI", person_bad[0].get("label") or "face / voice"
        elif voice.get("speakers") == 2:
            who, who_why = "AI", "2 voices heard"
        elif ai_like_by_q.get(m) or paste_by_q.get(m):
            who, who_why = "AI", "AI-like wording" if ai_like_by_q.get(m) else "pasted text"
        elif read_out:
            who, who_why = "AI", "ChatGPT answer read aloud (phrases + " + (
                "looking down / away" if downs >= DOWN_EPISODES_AT
                else "hand movement" if phone_hands
                else "typing" if typing_by_q.get(m)
                else "left the page" if left_by_q.get(m)
                else "reading eyes / voice") + ")"
        elif screen_by_q.get(m):  # v104: the AI saw cheating on the shared screen
            who, who_why = "AI", "cheating seen on the shared screen"
        elif phone_by_q.get(m) or extra_by_q.get(m):  # v80: YOLO saw a phone / another person in this answer
            who, who_why = "AI", "mobile phone seen" if phone_by_q.get(m) else "another person in view"
        elif repeat_by_q.get(m):
            who, who_why = "AI", "same spot read again"
        elif object_by_q.get(m):
            who, who_why = "Check", "book / second device seen"
        elif readout:
            who, who_why = "Check", "ChatGPT-style phrases"
        elif downs >= DOWN_EPISODES_AT:
            who, who_why = "Check", f"looked down / away {downs} times"
        elif phone_hands >= 2:
            who, who_why = "Check", "repeated hand movement / hands below the camera"
        elif mode == "READING" and (
            struct["label"] == "STRUCTURED" or voice.get("level") == "READ_LIKE"
        ):
            who, who_why = "AI", "read out (structured answer + reading eyes)"
        elif mode in {"READING", "MIXED"} or level_q == "HIGH":
            who, who_why = "Check", "reading clues" if mode != "THINKING" else "review score"
        else:
            who, who_why = "Human", ""

        # ONE answer check = Human / AI logic + answer structure logic.
        # A perfectly structured answer (looks prepared / read) is at
        # least "Check" even when nothing else was seen.
        all_structs = [struct["label"]] + [f[1]["label"] for f in follow_structs]
        if who == "Human" and "STRUCTURED" in all_structs:
            who, who_why = "Check", "perfectly structured answer (prepared / read?)"
        struct_word = {
            "STRUCTURED": "perfectly structured", "PARTLY": "partly structured",
            "NATURAL": "natural, own words", "TOO_SHORT": "too short to judge",
        }.get(struct["label"], struct["label"].lower())
        if who == "AI":
            check_text = f"AI - {who_why}"
        elif who == "Check":
            check_text = f"Check - {who_why}"
        elif who == "Human":
            check_text = "Human - own words"
        else:
            check_text = "No answer"
        check_text += f" (structure: {struct_word})" if who != "-" else ""

        follow_text = "; ".join(
            f"{lbl}: {fs['title']}" for lbl, fs in follow_structs
        )

        rows.append({
            "q": m,
            "label": f"Q{m}",
            "category": main_item.get("category"),
            "assessed": assessed,
            "gaze_pct": g.get("gaze_pct") if assessed else None,
            "glances": g.get("glances") if assessed else None,
            "reading": bool(g.get("reading")) if assessed else None,
            "structure": struct,
            "follow_ups": follow_text,
            "mode": mode,
            "r": r_pts, "t": t_pts,
            "r_why": r_why, "t_why": t_why,
            "risk": risk, "risk_level": level_q,
            "side": side,
            "summary": summary,
            "structure_text": structure_summary(struct),
            "wording_text": wording_summary(struct),
            "eyes_text": ". ".join(eyes) + ".",
            "ask_follow_up": level_q == "HIGH",
            "who": who,
            "who_why": who_why,
            "answer_check": check_text,
            "structure_word": struct_word,
            "ai_like": bool(ai_like_by_q.get(m)),
            "phone_events": phone_by_q.get(m, 0),
            "read_out": read_out,
            "downs": downs,
            "typing": typing_by_q.get(m, 0),
        })

    flagged = [r for r in rows if r["risk_level"] in {"HIGH", "MEDIUM"}]
    high = [r for r in rows if r["risk_level"] == "HIGH"]
    reading_rows = [r for r in rows if r["mode"] == "READING"]
    if len(flagged) >= REPEATED_PATTERN_AT:
        for r in rows:
            if r in flagged:
                r["summary"] += f" Same pattern in {len(flagged)} of {len(rows)} answers."

    # ---- timeline ----
    timeline = []
    for e in timed_events:
        detail = e.get("detail") or ""
        label = RISK_EVENTS[e["type"]]
        if e["type"] == "phone_detected":
            detail = detail or "Phone-like object in view"
        if e["type"] == "typing_sounds":
            detail = detail or "Keyboard-like clicks on the candidate's audio while answering"
        if e.get("q"):
            detail = f"Q{e['q']}: {detail}" if detail else f"During Q{e['q']}"
        timeline.append({"sec": e["sec"], "event": label, "type": e["type"], "detail": detail})
    for r in rows:
        w = windows.get(r["q"])
        when = w[1] if w else None
        if r["mode"] == "READING":
            timeline.append({"sec": when, "event": "Reading-like pattern", "type": "reading",
                             "detail": f"{r['label']}: " + "; ".join(r["r_why"][:4])})
        if r["read_out"]:
            timeline.append({"sec": when, "event": "ChatGPT answer read aloud", "type": "ai_wording",
                             "detail": f"{r['label']}: " + "; ".join(r["r_why"][:3])})
        if r["ai_like"] or r["structure"]["label"] == "STRUCTURED":
            timeline.append({"sec": when, "event": "ChatGPT / AI-style answer", "type": "ai_wording",
                             "detail": f"{r['label']}: {r['structure']['title']}; "
                                       + "; ".join(r["structure"]["evidence"][:2])})
    for k, v in voice_answers.items():
        if isinstance(v, dict) and v.get("speakers") == 2:
            w = windows.get(int(k)) if str(k).isdigit() else None
            timeline.append({"sec": w[1] if w else None, "event": "Two voices", "type": "two_voices",
                             "detail": f"Q{k}: a second voice ({round((v.get('second_voice_share') or 0) * 100)}% of the speech)"})
    for e in evidence:
        sec = _rel(e.get("at"), start)
        q = e.get("question")
        timeline.append({"sec": sec, "event": "Snapshot", "type": "snapshot",
                         "detail": (f"Q{q}: " if q else "")
                         + f"{SNAPSHOT_LABELS.get(e.get('type'), e.get('type'))} - photo in Evidence"})
    timeline.sort(key=lambda x: (x["sec"] is None, x["sec"] or 0))
    for t in timeline:
        t["time"] = mmss(t["sec"])

    # ---- behaviour fusion alerts ----
    fusion = []
    timed = [t for t in timeline if t["sec"] is not None and t["type"] != "snapshot"]
    cluster = []

    def close(cl):
        kinds = sorted({c["event"] for c in cl})
        if len(kinds) < 2:
            return
        # weak signals (eyes closed, face lost, looking away) never make a
        # PRIORITY alert on their own
        strong = {c["event"] for c in cl if c["type"] in STRONG_TYPES}
        priority = len(strong) >= 3 or (
            any(c["type"] == "phone_detected" for c in cl)
            and any(c["type"] in {"reading", "looking_down", "repeated_looking_down"} for c in cl)
        )
        fusion.append({
            "from": mmss(cl[0]["sec"]), "to": mmss(cl[-1]["sec"]),
            "level": "Priority review" if priority else "Review",
            "score": min(100, 25 * len(kinds) + (10 if len(cl) > 5 else 0)),
            "what": "; ".join(kinds),
        })

    for t in timed:
        if cluster and (
            t["sec"] - cluster[-1]["sec"] > FUSION_GAP_S
            or t["sec"] - cluster[0]["sec"] > FUSION_MAX_SPAN_S
        ):
            close(cluster)
            cluster = []
        cluster.append(t)
    if cluster:
        close(cluster)

    # ---- monitoring summary ----
    counts = Counter(e["type"] for e in timed_events)
    observed = int(liveness.get("observed_ms") or 0)
    face_ms = int(liveness.get("face_ms") or 0)
    lines = []
    ai_wording = sum(1 for r in rows if r["ai_like"])
    if ai_wording:
        lines.append(f"Answer worded like ChatGPT / an AI: {ai_wording} answer(s)")
    looked_phone = sum(1 for r in rows if r["phone_events"] and (r["structure"] and r["mode"] in {"READING", "MIXED"}))
    if looked_phone:
        lines.append(f"Phone seen while the answer looked read: {looked_phone} answer(s)")
    hand_stats = liveness.get("hands") or {}
    hand_counts = {k: counts.get(k, 0) for k in HAND_EVENTS if counts.get(k)}
    if hand_stats.get("observed_ms") or hand_counts:
        seen_pct = (
            round(100 * (hand_stats.get("hand_ms") or 0) / hand_stats["observed_ms"])
            if hand_stats.get("observed_ms") else None)
        lines.append(
            "Hand movement: "
            + (f"hands in view {seen_pct}% of the time, " if seen_pct is not None else "")
            + (", ".join(f"{RISK_EVENTS[k].lower()} {v} time(s)" for k, v in hand_counts.items())
               or "no unusual hand pattern")
            + ". Hand movement is a clue to check, not proof.")
    if counts.get("typing_sounds"):
        lines.append(
            "Typing sounds: keyboard-like clicks were heard while answering (searching / chatting?). "
            "Noise suppression can hide typing, so no clicks does not prove no typing.")
    if reading_rows:
        lines.append(
            f"Eye movement + speech together look like reading rather than thinking: {len(reading_rows)} answer(s)")
    modes = Counter(r["mode"] for r in rows)
    lines.append(
        f"Thinking vs reading: {modes.get('THINKING', 0)} thinking, {modes.get('MIXED', 0)} mixed, "
        f"{modes.get('READING', 0)} reading-like, {modes.get('INSUFFICIENT', 0)} not assessable.")
    voice_sig = {s.get("key"): s for s in flag.get("signals") or [] if s.get("group") == "voice"}
    voice_bits = []
    v = liveness.get("voice") or {}
    if v.get("speech_ms"):
        voice_bits.append(f"{round(v['speech_ms'] / 60000, 1)} min of speech analysed")
    two = voice_sig.get("two_voices")
    if two:
        voice_bits.append("two voices heard" if two["status"] != "ok" else "1 voice heard")
    lip = voice_sig.get("lip_sync") or voice_sig.get("lipsync")
    if lip:
        voice_bits.append(f"lip-sync: {lip['detail'].rstrip('.')}")
    if voice_bits:
        lines.append("Voice check: " + "; ".join(voice_bits) + ".")
    if identity:
        if identity.get("status") == "missing" and not identity.get("required"):
            lines.append("Identity check: switched off.")
        else:
            lines.append(f"Identity check: {identity.get('label') or identity.get('status')}.")
    if observed:
        lines.append(
            f"Monitoring coverage: exactly one face {round(100 * face_ms / observed)}% of the analysed time "
            f"({round(observed / 1000)}s analysed). Usable answer windows: {sum(1 for r in rows if r['assessed'])}.")
    lines.append(
        "The review score is a heuristic indicator, not a calibrated probability. Camera / voice signals "
        "can be wrong; review the timestamps and evidence before making any decision.")

    # ---- pattern analysis ----
    side_rows = [r for r in rows if r["side"]]
    side_names = Counter(r["side"]["side"] for r in side_rows)
    second = (gaze or {}).get("summary") or {}
    pattern = {
        "phone_side": (
            f"repeated looks to the {side_names.most_common(1)[0][0]} side in {len(side_rows)} of "
            f"{sum(1 for r in rows if r['assessed'])} assessable answer(s)"
            + (" - together with a phone seen by the camera (strongest combination)"
               if any(r["side"]["strong"] for r in side_rows) else "")
            if side_rows else "no repeated same-side looks"),
        "second_monitor": (
            f"{second.get('second_screen_label', 'n/a')} ({second.get('second_screen_pct', 0)}% likelihood)"
            if second else "not measured"),
        "thinking": (
            f"{modes.get('THINKING', 0)} answer(s) look like thinking, {modes.get('MIXED', 0)} mixed, "
            f"{modes.get('READING', 0)} reading-like, {modes.get('INSUFFICIENT', 0)} could not be assessed"),
        "limits": [
            "Gaze calibration is automatic, so left / right / above are estimated from head and eye direction.",
            "A second monitor that is not visible to the camera can only be inferred from where the eyes go.",
            "A repeated look to one side can also be notes, a window on the same screen or a habit.",
        ],
    }

    # ---- marks + categories + level ----
    marks = []
    by_cat: dict[str, list] = {}
    for x in numbered:
        sc = x.get("scores") or {}
        cat = _pretty_category(x.get("category"))
        marks.append({
            "label": "Follow-up" if x.get("is_follow_up") else x["label"],
            "category": cat,
            "relevance": sc.get("relevance"), "accuracy": sc.get("accuracy"),
            "technical": sc.get("technical_knowledge"),
            "complete": sc.get("completeness"), "comm": sc.get("communication"),
            "overall": x.get("overall"),
        })
        if x.get("overall") is not None:
            by_cat.setdefault(cat, []).append(("Follow-up" if x.get("is_follow_up") else x["label"], x["overall"]))
    categories = []
    for cat, items in by_cat.items():
        avg = sum(v for _, v in items) / len(items)
        categories.append({
            "category": cat, "questions": ", ".join(l for l, _ in items),
            "avg": round(avg),
            "result": "Strong" if avg >= CATEGORY_STRONG_AT else "Fair" if avg >= CATEGORY_FAIR_AT else "Weak",
        })
    categories.sort(key=lambda c: -c["avg"])

    level_eval = None
    key = (level or "").strip().lower()
    key = LEVEL_ALIASES.get(key, key)
    if key in LEVELS:
        title, need, expect = LEVELS[key]
        answered = [x for x in numbered if (x.get("answer") or "").strip()]
        depth = [len(depth_signals(x.get("answer"))) for x in answered]
        avg_depth = round(sum(depth) / len(depth), 1) if depth else 0.0
        if overall_score is None:
            result = "NOT SCORED"
        elif overall_score >= need + 15:
            result = "ABOVE"
        elif overall_score >= need:
            result = "MEETS"
        else:
            result = "BELOW"
        level_eval = {
            "level": title, "expected": expect, "need": need, "result": result,
            "text": (
                f"Result: {result}. "
                + (f"{'Meets' if result == 'MEETS' else 'Above' if result == 'ABOVE' else 'Below'} the "
                   f"{title.split(' (')[0]} level (needs {need}+, scored {overall_score:.1f})."
                   if overall_score is not None else "")
            ),
            "depth": (
                f"Average depth signals per answer: {avg_depth} (signals = example, reason, "
                f"trade-off, limitation, when to use, performance)."),
        }

    # ---- final review status ----
    why = []
    if high:
        why.append(f"{len(high)} answer(s) rated HIGH review risk")
    if len(flagged) >= REPEATED_PATTERN_AT:
        why.append(f"{len(flagged)} of {len(rows)} answers were flagged: a repeated pattern, not a one-off")
    if counts.get("phone_detected"):
        why.append(f"a phone-like object was seen {counts['phone_detected']} time(s)")
    if reading_rows:
        why.append(f"reading-like (not thinking) pattern in {len(reading_rows)} answer(s)")
    priority = [f for f in fusion if f["level"] == "Priority review"]
    if priority:
        why.append(f"{len(priority)} priority fusion alert(s): several signals agreed at the same time")
    if counts.get("typing_sounds"):
        why.append(f"keyboard sounds during answers {counts['typing_sounds']} time(s)")
    if ai_wording:
        why.append(f"ChatGPT / AI-style wording in {ai_wording} answer(s)")
    for c in flag.get("critical") or []:
        why.append(c)
    if identity and identity.get("status") in {"mismatch", "failed"}:
        why.append(f"ID check: {identity.get('label')}")
    read_rows = [r for r in rows if r["read_out"]]
    if read_rows:
        why.insert(0, "ChatGPT answer read aloud in " + ", ".join(r["label"] for r in read_rows)
                   + " (ChatGPT phrases + looking down / away, typing or leaving the page)")
    if long_break:
        why.append(
            f"long break inside the interview: {round(long_break['gap'] / 3600, 1)} h "
            f"({mmss(long_break['from'])} -> {mmss(long_break['to'])})")

    # the Human / AI flag must agree with the per-question result
    ai_rows = [r for r in rows if r["who"] == "AI"]
    if ai_rows and flag:
        _raise_flag(flag, ai_rows)

    verdict = flag.get("verdict")
    if verdict == "AI_SUSPECTED" or len(high) >= 3 or priority or len(read_rows) >= 2:
        status, title = "PRIORITY", "Multiple indicators require interviewer review"
    elif verdict == "REVIEW" or high or fusion or why:
        status, title = "REVIEW", "Some indicators need a quick review"
    else:
        status, title = "CLEAR", "No integrity concerns found"

    face_line = (
        f"Face tracking: {'Stable' if observed and face_ms / observed >= 0.9 else 'Unstable' if observed else 'Not measured'}"
        + (f" | Video analysed: {round(observed / 1000)}s" if observed else "")
        + " | Webcam and voice signals are indicators, not proof."
    )

    review_qs = [r["label"] for r in flagged]

    return {
        "final": {"status": status, "title": title, "why": why},
        "face_line": face_line,
        "marks": marks,
        "categories": categories,
        "level": level_eval,
        "monitoring_lines": lines,
        "questions": rows,
        "review_qs": review_qs,
        "high_count": len(high),
        "structure_line": _structure_line(rows),
        "pattern": pattern,
        "timeline": timeline,
        "fusion": fusion,
    }


def _raise_flag(flag: dict, ai_rows: list[dict]) -> None:
    """Per-question AI answers (e.g. ChatGPT read aloud) raise the
    whole-interview Human / AI flag, so the two never disagree."""
    qs = ", ".join(r["label"] for r in ai_rows)
    reasons = "; ".join(sorted({r["who_why"] for r in ai_rows}))
    new = "AI_SUSPECTED" if len(ai_rows) >= 2 else "REVIEW"
    order = {"HUMAN": 0, "REVIEW": 1, "AI_SUSPECTED": 2}
    if order.get(flag.get("verdict"), 0) < order[new]:
        flag["verdict"] = new
        flag["label"] = {"REVIEW": "Needs review", "AI_SUSPECTED": "AI suspected"}[new]
        flag["is_human"] = False
    flag["headline"] = (
        f"AI-assisted answers in {qs}: {reasons}. A live person attended, "
        "but these answers do not look like their own. Ask them to explain again in their own words."
    )
    flag["answer_risk"] = "HIGH" if len(ai_rows) >= 2 else "MEDIUM"
    flag["ai_score"] = max(flag.get("ai_score") or 0, 60 if len(ai_rows) >= 2 else 35)
    for check in flag.get("checks") or []:
        if check.get("key") == "answers":
            check["status"] = "bad" if len(ai_rows) >= 2 else "warn"
            check["result"] = "Fail" if len(ai_rows) >= 2 else "Check"
            check["detail"] = (f"{qs}: {reasons}. " + (check.get("detail") or "")).strip()


def _structure_line(rows) -> str:
    groups = {"STRUCTURED": [], "PARTLY": [], "NATURAL": []}
    for r in rows:
        if r["structure"]["label"] in groups:
            groups[r["structure"]["label"]].append(r["label"])
    parts = []
    if groups["STRUCTURED"]:
        parts.append(", ".join(groups["STRUCTURED"]) + " perfectly structured - looks read from ChatGPT / notes")
    if groups["PARTLY"]:
        parts.append(", ".join(groups["PARTLY"]) + " partly structured")
    if groups["NATURAL"]:
        parts.append(", ".join(groups["NATURAL"]) + " natural, own words")
    # one line: Human / AI result together with the answer structure
    checks = [f"{r['label']} {r['who']} ({r['structure_word']})" for r in rows if r["who"] != "-"]
    return "Answer check (Human / AI + structure): " + ("; ".join(checks) or "no answers to check") + "."


def _pretty_category(value) -> str:
    text = str(value or "General").replace("_", " ").strip()
    return text[:1].upper() + text[1:] if text else "General"
