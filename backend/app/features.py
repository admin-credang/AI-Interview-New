"""
FEATURE MODULES
===============

Every optional feature of the platform is a *module* with its own
ON / OFF switch, saved per interview (Client Settings -> Modules).

* Turning a module OFF never breaks the rest of the app: the feature is
  simply skipped and the interview still works.
* A child module (e.g. "PDF attached to the report mail") is only active
  while its parent is ON.
* The CORE of the interview (questions, answers, scoring, sessions) is not
  a module - it cannot be switched off.

Where the value is stored
-------------------------
* New modules   -> extra_config["features"][key]
* Older switches (follow-ups, resume questions, monitoring, face / eye /
  phone) keep their old place in extra_config so nothing that already
  exists changes; this file only gives them one common interface.

Adding a new module later = add ONE entry to FEATURES below, then call
`is_on(configuration, "your_key")` where the feature runs.
"""

from __future__ import annotations

from typing import Any


# ---------------------------------------------------------
# CATALOG  (order = order shown in the UI)
# key, label, description, group, parent, default
# ---------------------------------------------------------

# how many compulsory questions a client may add
MAX_COMPULSORY_QUESTIONS = 5
MAX_COMPULSORY_LENGTH = 500

GROUPS = [
    ("email", "E-mails"),
    ("access", "Candidate access"),
    ("interview", "Interview"),
    ("monitoring", "Monitoring"),
    ("recording", "Interview recording & HR controls"),
    ("candidates", "Candidate management"),
]

FEATURES: list[dict[str, Any]] = [
    # ---- e-mails ----
    dict(key="email_invite", group="email", default=True, parent=None,
         label="Invitation e-mail",
         description="E-mail the interview link and ID to the candidate. "
                     "OFF = no mail is sent; copy the link and share it yourself."),
    dict(key="email_decision", group="email", default=True, parent=None,
         label="Selected / rejected e-mail",
         description="Mail to the candidate when you select or reject them."),
    dict(key="email_decision_feedback", group="email", default=True,
         parent="email_decision",
         label="Feedback inside that e-mail",
         description="Strengths, weak points and how to improve."),
    dict(key="email_report", group="email", default=True, parent=None,
         label="Report e-mail to interviewer",
         description="Mail to the interviewer when a candidate finishes or is stopped."),
    dict(key="email_report_pdf", group="email", default=True,
         parent="email_report",
         label="PDF attached to the report mail",
         description="Full PDF report attached to the interviewer's mail."),

    # ---- access ----
    dict(key="passwordless_link", group="access", default=True, parent=None,
         label="Open from e-mail without login",
         description="The e-mail button opens the interview directly. "
                     "OFF = the candidate must log in or register first."),

    # ---- interview (order = order of the interview) ----
    # company intro -> resume questions -> follow-ups -> compulsory questions
    dict(key="company_intro", group="interview", default=True, parent=None,
         label="Company introduction",
         description="The AI speaks the approved company introduction first."),
    dict(key="compulsory_questions", group="interview", default=True,
         parent=None, label="Compulsory questions",
         description="Add up to 5 fixed questions of your own. Every candidate is asked the same questions, word for word, at the end of the interview, so answers are easy to compare. These are not AI-generated - ideal for notice period, expected salary, location or availability."),
    dict(key="resume_questions", group="interview", default=True, parent=None,
         label="Resume questions", legacy=True,
         description="ON = candidates who have a resume get 2 extra interview "
                     "questions taken from that resume. OFF = no resume "
                     "questions for anyone."),
    dict(key="follow_ups", group="interview", default=True, parent=None,
         label="Follow-up questions", legacy=True,
         description="The AI may ask a follow-up after some answers."),

    # ---- monitoring ----
    # ONE switch. ON = camera + face + eye / gaze + phone detection all run
    # and the gaze report is part of the candidate report. There are no
    # separate switches for them.
    dict(key="monitoring", group="monitoring", default=False, parent=None,
         label="Cheating detection", legacy=True,
         description="AI proctoring for the whole interview. The camera starts automatically and the candidate cannot turn it off. It detects cheating signs: no face or more than one face, eyes looking away from the screen, and mobile phone use. Findings appear in the gaze report in each candidate's results."),

    dict(key="hand_monitoring", group="monitoring", default=False,
         parent="monitoring", label="Hand movement monitoring (switched off for now)",
         description="Works with Cheating detection. The camera follows the "
                     "candidate's hands (MediaPipe, 21 points per hand) and "
                     "flags three patterns with a photo: a hand held at the "
                     "face (covering the mouth / earphone), repeated "
                     "back-and-forth hand movement (phone scrolling / typing) "
                     "and hands going down out of the picture again and again "
                     "(phone or notes under the desk). Clues for you to check, "
                     "never proof; the interview is never stopped."),

    dict(key="eye_ml", group="monitoring", default=True,
         parent="monitoring", label="ML eye movement (Random Forest)",
         description="Works with Cheating detection. At the start the "
                     "candidate looks at 25 dots on the screen (about 35 s); "
                     "a Random Forest learns from it where on the screen they "
                     "look (9 directions + X / Y in cm). During the interview "
                     "every frame is placed on the screen and a CENTER -> ZONE "
                     "-> CENTER look that repeats the same spot (within 2 cm) "
                     "is flagged as repeated reading, with a photo. From the "
                     "ML_Eye_Movement_RF project. Needs the server package "
                     "app/ml/requirements-eye-ml.txt."),

    dict(key="object_detection", group="monitoring", default=True,
         parent="monitoring", label="Object & person check (YOLO)",
         description="Works with Cheating detection. Every ~2 s the server "
                     "checks one camera picture with YOLOv8 (from the "
                     "AI_CHEATING_DETECTION project): a mobile phone at the "
                     "candidate, an extra person, a book / notes, a second "
                     "laptop or a second screen. Each finding is saved with a "
                     "photo (boxes drawn). Needs the server package "
                     "requirements-object-detection.txt; clues only, the "
                     "interview is never stopped."),

    # v105: default ON - every interview asks for the entire screen in the
    # lobby unless the interviewer switches it off
    dict(key="screen_share", group="monitoring", default=True, parent=None,
         label="Screen sharing check (AI)",
         description="The candidate must share their ENTIRE screen for the "
                     "whole interview (the interview waits until they do). "
                     "Every ~12 s the AI looks at the shared screen and flags "
                     "ChatGPT / AI tools, Google or answer websites, notes, "
                     "chat apps, code with ready solutions and remote-control "
                     "apps. Each finding is in the report; 2 screenshots of "
                     "the findings are added as photos. Stopping the share is "
                     "flagged too. Needs OPENAI_API_KEY on the server; works "
                     "on desktop Chrome / Edge / Firefox (not on mobile). "
                     "Clues only, the interview is never stopped."),

    # v107: full interview video recording + HR live controls
    dict(key="recording", group="recording", default=True, parent=None,
         label="Full interview video recording",
         description="The candidate's camera is recorded from the start of "
                     "the interview to the end, as one video. The candidate "
                     "must agree to the recording in the lobby. The video "
                     "is uploaded every 10 s to private storage (Supabase "
                     "Storage when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY "
                     "are set, otherwise the server's recordings folder) and "
                     "can be watched in the candidate's report. OFF = no "
                     "video is saved; AI monitoring and Live Guard still "
                     "work by their own switches."),
    dict(key="recording_audio", group="recording", default=True, parent="recording",
         label="Record the candidate's voice in the video",
         description="Adds the candidate's microphone to the recorded video. "
                     "OFF = video only (the answers are still transcribed)."),
    dict(key="hr_controls", group="recording", default=True, parent=None,
         label="HR live controls (pause / resume recording)",
         description="On the Live monitoring page the interviewer can pause "
                     "and resume the recording while the candidate is in "
                     "the interview. Every pause is shown on the recording "
                     "timeline. 'End interview' is always available."),

    dict(key="id_verification", group="monitoring", default=True, parent=None,
         label="ID card verification",
         description="ON = in the lobby the camera automatically takes a "
                     "live photo of the candidate, then a photo of their ID "
                     "proof, and checks that both are the same person. The "
                     "interview starts ONLY when the ID check passes (one "
                     "live face that matches the photo on the ID). The "
                     "result and both photos are in the report. OFF = no ID "
                     "check and no photos."),

    # ---- candidate management ----
    dict(key="custom_interviewer", group="candidates", default=True,
         parent=None, label="Interviewer name & email",
         description="Use the interviewer name / email you set here in mails "
                     "(OFF = the account that created the interview)."),
]

BY_KEY = {f["key"]: f for f in FEATURES}


def catalog() -> list[dict]:
    """What the UI needs to draw the Modules panel."""

    return [
        {
            "key": f["key"],
            "label": f["label"],
            "description": f["description"],
            "group": f["group"],
            "parent": f["parent"],
            "default": f["default"],
        }
        for f in FEATURES
    ]


def groups() -> list[dict]:
    return [{"key": k, "label": label} for k, label in GROUPS]


# ---------------------------------------------------------
# READ
# ---------------------------------------------------------

def _extra(configuration) -> dict:
    return (
        (configuration.extra_config or {}) if configuration is not None else {}
    )


def _stored(extra: dict, key: str) -> bool:
    """The switch itself, ignoring the parent."""

    spec = BY_KEY[key]

    if key == "follow_ups":
        return bool((extra.get("follow_ups") or {}).get("enabled", True))

    if key == "resume_questions":
        return extra.get("resume_questions_enabled") is not False

    if key == "monitoring":
        raw = extra.get("proctoring") or {}
        return bool(raw.get("enabled", spec["default"]))

    saved = (extra.get("features") or {}).get(key)

    return spec["default"] if saved is None else bool(saved)


def resolve(configuration) -> dict[str, dict[str, bool]]:
    """
    key -> {"on": the switch, "active": really running (parent is ON too)}
    """

    extra = _extra(configuration)

    result: dict[str, dict[str, bool]] = {}

    for spec in FEATURES:
        key = spec["key"]
        on = _stored(extra, key)
        parent = spec["parent"]
        parent_active = result[parent]["active"] if parent else True
        result[key] = {"on": on, "active": on and parent_active}

    return result


def is_on(configuration, key: str) -> bool:
    """True when the module is switched on AND its parent is on."""

    if key not in BY_KEY:
        return True  # unknown key: never block anything by accident

    return resolve(configuration)[key]["active"]


def simple(configuration) -> dict[str, bool]:
    """key -> active (what candidate-facing pages receive)."""

    return {k: v["active"] for k, v in resolve(configuration).items()}


# ---------------------------------------------------------
# WRITE
# ---------------------------------------------------------

def apply(extra: dict, changes: dict[str, bool]) -> dict:
    """Return a copy of `extra` with the switches changed."""

    extra = dict(extra or {})

    for key, value in (changes or {}).items():

        if key not in BY_KEY:
            continue

        value = bool(value)

        if key == "follow_ups":
            raw = dict(extra.get("follow_ups") or {})
            raw["enabled"] = value
            raw.setdefault("count", 2)
            extra["follow_ups"] = raw

        elif key == "resume_questions":
            extra["resume_questions_enabled"] = value

        elif key == "monitoring":
            # ONE switch: face, eye / gaze and phone detection follow it
            extra["proctoring"] = monitoring_flags(
                value, (extra.get("proctoring") or {}).get("gaze_level")
            )

        else:
            saved = dict(extra.get("features") or {})
            saved[key] = value
            extra["features"] = saved

    return extra


# ---------------------------------------------------------
# MONITORING  (one switch -> face + eye / gaze + phone)
# ---------------------------------------------------------

GAZE_LEVELS = ("low", "medium", "high")
DEFAULT_GAZE_LEVEL = "medium"


def normalize_gaze_level(level) -> str:
    """low / medium / high; anything else = medium."""

    level = str(level or "").strip().lower()
    return level if level in GAZE_LEVELS else DEFAULT_GAZE_LEVEL


def monitoring_flags(enabled: bool, gaze_level=None) -> dict:
    """Everything monitoring does is ON or OFF together.

    gaze_level = how strict the eye / gaze detection is
    (low = only clear look-aways, high = also small ones).
    """

    enabled = bool(enabled)

    return {
        "enabled": enabled,
        "face": enabled,
        "eye": enabled,
        "phone": enabled,
        "gaze_level": normalize_gaze_level(gaze_level),
    }


def monitoring_policy(configuration) -> dict:
    """What the interview and the reports use. Old interviews that saved
    face / eye / phone separately now follow the main switch too."""

    raw = _extra(configuration).get("proctoring") or {}

    flags = monitoring_flags(
        raw.get("enabled", False), raw.get("gaze_level")
    )
    # hand movement monitoring: own switch, only with monitoring ON
    try:
        flags["hand"] = flags["enabled"] and bool(resolve(configuration)["hand_monitoring"]["on"])
    except Exception:  # never break the policy
        flags["hand"] = flags["enabled"]
    # v85: hand / arm movement detection is switched OFF for now (asked by the team) - code kept for later
    flags["hand"] = False
    # ML eye movement (Random Forest): own switch, only with monitoring ON
    try:
        flags["eye_ml"] = flags["enabled"] and bool(resolve(configuration)["eye_ml"]["on"])
    except Exception:
        flags["eye_ml"] = flags["enabled"]
    # YOLO object & person check: own switch, only with monitoring ON
    try:
        flags["objects"] = flags["enabled"] and bool(resolve(configuration)["object_detection"]["on"])
    except Exception:
        flags["objects"] = flags["enabled"]
    # v107: recording + HR controls - own switches
    try:
        r = resolve(configuration)
        flags["recording"] = bool(r["recording"]["active"])
        flags["recording_audio"] = bool(r["recording_audio"]["active"])
        flags["hr_pause"] = bool(r["hr_controls"]["active"])
    except Exception:
        flags["recording"] = flags["recording_audio"] = flags["hr_pause"] = False
    # v104: screen sharing check - own switch, works without the camera too
    try:
        flags["screen"] = bool(resolve(configuration)["screen_share"]["active"])
    except Exception:
        flags["screen"] = False
    return flags


# ---------------------------------------------------------
# COMPULSORY QUESTIONS  (asked to every candidate, at the END)
# ---------------------------------------------------------

def clean_compulsory(raw) -> list[str]:
    """Trim, drop empty / duplicate lines, keep at most 5 questions."""

    seen: set[str] = set()
    out: list[str] = []

    for item in raw or []:
        text = " ".join(str(item or "").split())[:MAX_COMPULSORY_LENGTH]

        if not text or text.lower() in seen:
            continue

        seen.add(text.lower())
        out.append(text)

    return out[:MAX_COMPULSORY_QUESTIONS]


def compulsory_questions(configuration) -> list[str]:
    """The compulsory questions that really run (module ON + questions)."""

    if not is_on(configuration, "compulsory_questions"):
        return []

    return clean_compulsory(_extra(configuration).get("compulsory_questions"))
