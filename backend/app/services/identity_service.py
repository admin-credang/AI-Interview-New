"""
ID CARD VERIFICATION
====================

Before the interview starts, the candidate shows a photo ID card to the
camera and takes one live photo of their face. This module checks:

    1. Photo 1 really is an identity document (Aadhaar, PAN, passport,
       driving licence, voter ID, college / company ID ...).
    2. The name printed on the card matches the candidate's account name.
    3. The face on the card and the live face look like the same person.
    4. The live photo looks like a real person in front of the camera
       (not a photo of a screen or a printed picture).

The check uses the OpenAI vision model that the platform already uses
for scoring (OPENAI_API_KEY). When the key is missing or the model does
not answer, the status is "review": the photos are still saved and the
interviewer compares them by eye in the report.

The result is an INDICATOR for the interviewer, never proof. The
candidate is NEVER blocked: the photos are taken automatically in the
lobby, and whatever the result (or no result), the interview goes on.
The result is shown in the interviewer's report.

ID numbers are never read out or stored - only the name and type.
"""

from __future__ import annotations

import base64
import json
import os
import re
from difflib import SequenceMatcher
from typing import Any


# ---------------------------------------------------------
# SETTINGS (tune here)
# ---------------------------------------------------------

MAX_IMAGE_BYTES = 3 * 1024 * 1024   # per photo, after base64 decode
MIN_IMAGE_BYTES = 2 * 1024          # smaller = blank / broken capture

# v121: tries in a row; after that the candidate waits ID_RETRY_COOLDOWN_MIN
# minutes and may try again (the interview never starts without a passed check)
MAX_ATTEMPTS = int(os.getenv("ID_MAX_ATTEMPTS", "5"))
RETRY_COOLDOWN_MIN = float(os.getenv("ID_RETRY_COOLDOWN_MIN", "10"))
# the AI ID check itself is down (no OpenAI): let the candidate in (flagged
# "not checked" in the report) instead of blocking every candidate
ALLOW_WHEN_CHECK_DOWN = os.getenv("ID_ALLOW_WHEN_CHECK_DOWN", "1").strip().lower() not in {"0", "false", "no", "off"}

# a face "match" needs at least this confidence to count as verified
FACE_MATCH_MIN_CONFIDENCE = 70
# a face "no_match" needs at least this confidence to count as mismatch
FACE_NO_MATCH_MIN_CONFIDENCE = 60

# name similarity (0..1) between the card and the account name
NAME_MATCH_AT = 0.6
NAME_MISMATCH_BELOW = 0.35

VISION_MODEL = os.getenv("IDENTITY_VISION_MODEL", "gpt-4o-mini")

STATUSES = ("verified", "review", "mismatch", "failed")

STATUS_LABELS = {
    "verified": "ID verified",
    "review": "Needs manual review",
    "mismatch": "ID does not match",
    "failed": "ID check failed",
    "missing": "ID not verified",
}


class InvalidImage(ValueError):
    """The uploaded photo is empty, too big or not an image."""


# ---------------------------------------------------------
# IMAGES
# ---------------------------------------------------------

_DATA_URL = re.compile(r"^data:image/[a-zA-Z0-9.+-]+;base64,", re.I)


def _image_kind(data: bytes) -> str | None:
    if data[:3] == b"\xff\xd8\xff":
        return "jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def decode_image(value: str, label: str = "photo") -> bytes:
    """data:image/...;base64,... (or plain base64) -> raw bytes."""

    if not value or not isinstance(value, str):
        raise InvalidImage(f"The {label} is missing.")

    raw = _DATA_URL.sub("", value.strip(), count=1)

    try:
        data = base64.b64decode(raw, validate=False)
    except Exception as exc:  # binascii.Error
        raise InvalidImage(f"The {label} could not be read.") from exc

    if len(data) < MIN_IMAGE_BYTES:
        raise InvalidImage(f"The {label} is empty. Please take it again.")

    if len(data) > MAX_IMAGE_BYTES:
        raise InvalidImage(
            f"The {label} is too large (max 3 MB). Please take it again."
        )

    if _image_kind(data) is None:
        raise InvalidImage(f"The {label} must be a JPEG, PNG or WebP image.")

    return data


def data_url(data: bytes) -> str:
    kind = _image_kind(data) or "jpeg"
    return f"data:image/{kind};base64," + base64.b64encode(data).decode()


def media_type(data: bytes | None) -> str:
    return f"image/{_image_kind(data or b'') or 'jpeg'}"


# ---------------------------------------------------------
# NAME MATCH
# ---------------------------------------------------------

def _tokens(name: str | None) -> list[str]:
    return [
        t for t in re.split(r"[^a-z]+", str(name or "").lower()) if t
    ]


def name_similarity(card_name: str | None, account_name: str | None) -> float | None:
    """
    0..1 = how many words of the account name appear on the card.
    Order does not matter, small spelling differences are allowed and an
    initial ("S") matches a full word ("Suresh"). None = nothing to compare.
    """

    card = _tokens(card_name)
    account = _tokens(account_name)

    if not card or not account:
        return None

    def matches(word: str) -> float:
        best = 0.0
        for other in card:
            if word == other:
                return 1.0
            if len(word) == 1 or len(other) == 1:
                if word[0] == other[0]:
                    best = max(best, 0.8)
                continue
            best = max(best, SequenceMatcher(None, word, other).ratio())
        return best if best >= 0.8 else 0.0

    scores = [matches(word) for word in account]
    return round(sum(scores) / len(scores), 2)


# ---------------------------------------------------------
# DECISION (pure - easy to test and tune)
# ---------------------------------------------------------

def decide(check: dict | None, account_name: str | None) -> dict:
    """
    check = what the vision model saw (None = not available).
    Returns {status, label, reasons[], name_score, ...check}.
    """

    reasons: list[str] = []

    if not check:
        return {
            "status": "review",
            "label": STATUS_LABELS["review"],
            "checked_by": "none",
            "reasons": [
                "Automatic ID check was not available. "
                "Please compare the two photos yourself."
            ],
            "name_score": None,
        }

    is_id = bool(check.get("is_id_document"))
    faces = check.get("selfie_face_count")
    faces = int(faces) if isinstance(faces, (int, float)) else None
    face_match = str(check.get("face_match") or "unsure").lower()
    try:
        confidence = int(check.get("face_match_confidence") or 0)
    except (TypeError, ValueError):
        confidence = 0
    looks_live = check.get("selfie_looks_live")
    card_face = check.get("card_face_visible")

    name_score = name_similarity(check.get("name_on_card"), account_name)

    if name_score is None:
        name_state = "unknown"
    elif name_score >= NAME_MATCH_AT:
        name_state = "match"
    elif name_score < NAME_MISMATCH_BELOW:
        name_state = "no_match"
    else:
        name_state = "partial"

    status = "review"

    if not is_id:
        status = "failed"
        reasons.append("The first photo does not look like an identity card.")
    elif faces == 0:
        status = "failed"
        reasons.append("No face was found in the live photo.")
    elif faces is not None and faces > 1:
        status = "failed"
        reasons.append("More than one face was in the live photo.")
    else:
        if face_match == "no_match" and confidence >= FACE_NO_MATCH_MIN_CONFIDENCE:
            status = "mismatch"
            reasons.append(
                f"The face on the card does not match the live face "
                f"({confidence}% sure)."
            )

        if name_state == "no_match":
            status = "mismatch"
            reasons.append(
                f"Name on the card ({check.get('name_on_card')}) does not "
                f"match the account name ({account_name})."
            )

        if status != "mismatch":
            if (
                face_match == "match"
                and confidence >= FACE_MATCH_MIN_CONFIDENCE
                and name_state == "match"
                and looks_live is not False
            ):
                status = "verified"
                reasons.append(
                    f"Card face matches the live face ({confidence}% sure) "
                    f"and the name matches."
                )
            else:
                if face_match != "match" or confidence < FACE_MATCH_MIN_CONFIDENCE:
                    reasons.append("Face match could not be confirmed.")
                if card_face is False:
                    reasons.append("The face on the card is not clearly visible.")
                if name_state == "unknown":
                    reasons.append("The name on the card could not be read.")
                elif name_state == "partial":
                    reasons.append(
                        f"Name on the card ({check.get('name_on_card')}) "
                        f"only partly matches the account name."
                    )

    if looks_live is False:
        if status == "verified":
            status = "review"
        reasons.append(
            "The live photo may be a photo of a screen or a printed "
            "picture, not a live person."
        )

    return {
        "status": status,
        "label": STATUS_LABELS[status],
        "checked_by": "ai",
        "reasons": reasons,
        "name_score": name_score,
        "name_state": name_state,
        "is_id_document": is_id,
        "document_type": check.get("document_type") or None,
        "name_on_card": check.get("name_on_card") or None,
        "card_face_visible": card_face,
        "selfie_face_count": faces,
        "selfie_looks_live": looks_live,
        "face_match": face_match,
        "face_match_confidence": confidence,
        "notes": (str(check.get("notes") or "")[:400] or None),
    }


# ---------------------------------------------------------
# VISION MODEL
# ---------------------------------------------------------

_PROMPT = """You are helping a hiring team verify a job candidate's identity before an online interview. The candidate consented to this check.

Image 1: a photo of the candidate holding / showing an identity card.
Image 2: a live webcam photo of the candidate's face.

Answer ONLY with JSON in exactly this shape:
{
  "is_id_document": true/false,          // image 1 shows an identity document (national ID, Aadhaar, PAN, passport, driving licence, voter ID, student/employee ID)
  "document_type": "string or null",     // e.g. "Aadhaar card", "Passport"
  "name_on_card": "string or null",      // the holder's full name as printed; null if unreadable
  "card_face_visible": true/false,       // the card has a clearly visible portrait photo
  "selfie_face_count": 0,                // number of human faces in image 2
  "selfie_looks_live": true/false,       // image 2 looks like a real person in front of a webcam, NOT a photo of a screen, a printed photo, a mask, or an AI-generated / cartoon face
  "face_match": "match" | "no_match" | "unsure",   // does the portrait on the card show the same person as image 2?
  "face_match_confidence": 0-100,
  "notes": "one short sentence"
}

Rules: compare facial features only (not hair, glasses or lighting). Use "unsure" when the card portrait is too small, blurry or covered. Never output any ID number, address or date of birth."""


def _call_vision_model(id_image: bytes, selfie_image: bytes) -> dict | None:
    """Returns the parsed JSON, or None when the check is not available."""

    if not os.getenv("OPENAI_API_KEY"):
        return None

    try:
        from app.services.evaluation_service import client

        response = client.chat.completions.create(
            model=VISION_MODEL,
            temperature=0,
            response_format={"type": "json_object"},
            max_tokens=400,
            messages=[
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": _PROMPT},
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": data_url(id_image),
                                "detail": "high",
                            },
                        },
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": data_url(selfie_image),
                                "detail": "low",
                            },
                        },
                    ],
                }
            ],
        )

        text = response.choices[0].message.content or ""
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else None

    except Exception as exc:
        print(f"Identity check unavailable: {exc}")
        return None


def run_identity_check(
    id_image: bytes,
    selfie_image: bytes,
    account_name: str | None,
) -> dict[str, Any]:
    """Runs the model (if available) and decides the status."""

    result = decide(_call_vision_model(id_image, selfie_image), account_name)
    result["passed"] = passes(result)
    return result


def passes(result: dict | None) -> bool:
    """v121: may the interview START with this ID check?

    Yes when the card is an ID document, exactly ONE live face is in the live
    photo, the card face MATCHES the live face, the photo looks live and the
    name is not a clear mismatch. A name that could not be read does not
    block (the interviewer sees it in the report)."""
    if not result:
        return False
    if result.get("checked_by") == "none":
        return ALLOW_WHEN_CHECK_DOWN
    if result.get("status") == "verified":
        return True
    if result.get("status") != "review":
        return False
    try:
        confidence = int(result.get("face_match_confidence") or 0)
    except (TypeError, ValueError):
        confidence = 0
    return bool(
        result.get("is_id_document")
        and result.get("selfie_face_count") == 1
        and str(result.get("face_match") or "").lower() == "match"
        and confidence >= FACE_MATCH_MIN_CONFIDENCE
        and result.get("selfie_looks_live") is not False
        and result.get("name_state") != "no_match"
    )


def row_passed(row) -> bool:
    if row is None:
        return False
    result = row.result or {}
    if "passed" in result:
        return bool(result["passed"])
    return passes({**result, "status": row.status})


def retry_after_s(row) -> int:
    """seconds until a locked candidate (MAX_ATTEMPTS failed tries) may try again; 0 = may try now"""
    if row is None or row_passed(row) or (row.attempts or 0) < MAX_ATTEMPTS:
        return 0
    from datetime import datetime, timezone

    last = row.updated_at or row.created_at
    if last is None:
        return 0
    if last.tzinfo is None:
        last = last.replace(tzinfo=timezone.utc)
    left = RETRY_COOLDOWN_MIN * 60 - (datetime.now(timezone.utc) - last).total_seconds()
    return max(0, int(left + 0.999))


# ---------------------------------------------------------
# WHAT THE INTERVIEWER / CANDIDATE SEE
# ---------------------------------------------------------

def public_for_candidate(row) -> dict | None:
    """Candidate sees only the status + what to fix. No scores."""

    if row is None:
        return None

    result = row.result or {}
    status = row.status
    passed = row_passed(row)
    wait = retry_after_s(row)

    return {
        "status": status,
        "label": STATUS_LABELS.get(status, status),
        "attempts": row.attempts,
        "max_attempts": MAX_ATTEMPTS,
        # v121: the interview starts ONLY after a passed ID + face check
        "passed": passed,
        "can_retry": not passed and wait == 0,
        "retry_after_s": wait,
        "can_continue": passed,
        "message": " ".join(result.get("reasons") or [])[:400] or None,
    }


def summary_for_interviewer(row, required: bool) -> dict:
    """Identity block of the candidate report (no photos - those are
    downloaded separately)."""

    # v106: switch OFF in the settings -> no ID section in any report,
    # even when an older check (or a check from before it was switched
    # off) is stored for this session
    if not required:
        return {
            "required": False,
            "status": "missing",
            "label": STATUS_LABELS["missing"],
            "reasons": ["ID card verification was switched off for this interview."],
            "has_photos": False,
        }

    if row is None:
        return {
            "required": required,
            "status": "missing",
            "label": STATUS_LABELS["missing"],
            "reasons": (
                ["The candidate did not complete the ID check."]
                if required
                else ["ID card verification was switched off for this interview."]
            ),
            "has_photos": False,
        }

    result = dict(row.result or {})

    return {
        "required": required,
        "id": str(row.id),
        "status": row.status,
        "label": STATUS_LABELS.get(row.status, row.status),
        "attempts": row.attempts,
        "checked_at": row.updated_at.isoformat() if row.updated_at else None,
        "has_photos": bool(row.id_image and row.selfie_image),
        **{
            k: result.get(k)
            for k in (
                "checked_by",
                "reasons",
                "document_type",
                "name_on_card",
                "name_score",
                "name_state",
                "face_match",
                "face_match_confidence",
                "selfie_looks_live",
                "notes",
            )
        },
    }


# ---------------------------------------------------------
# DATABASE HELPERS
# ---------------------------------------------------------

def pending_for(db, interview_id, candidate_id):
    """Latest check done in the lobby that is not tied to a session yet."""

    from app.models.identity_verification import IdentityVerification

    return (
        db.query(IdentityVerification)
        .filter(
            IdentityVerification.interview_id == interview_id,
            IdentityVerification.candidate_id == candidate_id,
            IdentityVerification.session_id.is_(None),
        )
        .order_by(IdentityVerification.created_at.desc())
        .first()
    )


def for_session(db, session):
    """
    The ID check that belongs to this interview session.
    Normally linked when the session was created; older / racing rows
    fall back to the latest unlinked check for the same candidate.
    """

    from app.models.identity_verification import IdentityVerification

    if session is None:
        return None

    try:
        row = (
            db.query(IdentityVerification)
            .filter(IdentityVerification.session_id == session.id)
            .order_by(IdentityVerification.created_at.desc())
            .first()
        )
        if row is not None:
            return row

        return pending_for(db, session.interview_id, session.candidate_id)

    except Exception as exc:  # table missing on a very old database
        print(f"Identity lookup skipped: {exc}")
        return None
