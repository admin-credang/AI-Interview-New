"""v124: small shared validators for the recruitment schemas."""

import re

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def clean_email(v):
    if v is None:
        return None
    v = str(v).strip().lower()
    if not v:
        return None
    if not EMAIL_RE.match(v):
        raise ValueError("Enter a valid email address.")
    return v


def clean_url(v):
    if v is None:
        return None
    v = str(v).strip()
    if not v:
        return None
    if not re.match(r"^https?://", v, re.I):
        v = "https://" + v
    if not re.match(r"^https?://[^\s/]+\.[^\s]+", v, re.I):
        raise ValueError("Enter a valid web address.")
    return v


def clean_skills(v):
    if v is None:
        return []
    if isinstance(v, str):
        v = re.split(r"[,\n;]+", v)
    out, seen = [], set()
    for s in v:
        s = str(s).strip()
        if s and len(s) <= 60 and s.lower() not in seen:
            seen.add(s.lower())
            out.append(s)
    if len(out) > 50:
        raise ValueError("Use at most 50 skills.")
    return out
