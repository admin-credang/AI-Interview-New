"""
Screen sharing cheating check (v104).

The candidate shares the ENTIRE screen during the AI interview. The browser
sends one screenshot every ~12 s; this module asks an OpenAI vision model
what is on the screen and whether it looks like cheating:

  * an AI chat tool (ChatGPT, Gemini, Claude, Copilot, Perplexity, ...)
  * a web search / answer site (Google, Stack Overflow, GeeksforGeeks, ...)
  * notes / documents / prepared answers
  * a chat / messaging app (WhatsApp, Telegram, Slack, Teams, Discord, ...)
  * a code editor or terminal with a ready-made solution
  * a remote-control / screen-sharing tool (AnyDesk, TeamViewer, Zoom, ...)

Only the interview page itself (or a desktop / an unrelated idle window) is
"clean". Results are clues for the interviewer, never proof; the interview
is never stopped.

No OPENAI_API_KEY -> {"enabled": False} and the browser stops sending.
"""

from __future__ import annotations

import base64
import io
import json
import os
import threading
import time

CATEGORIES = {
    "ai_chat": "AI chat tool open (ChatGPT / Gemini / Copilot ...)",
    "search": "Web search / answer website open",
    "notes": "Notes / document with prepared answers",
    "messaging": "Chat / messaging app open",
    "code_help": "Code editor / terminal with a ready solution",
    "remote_tool": "Remote-control or meeting app open",
    "other": "Other suspicious app or website",
}

# how sure the model must be before it is saved as a finding
MIN_CONFIDENCE = float(os.getenv("SCREEN_CHECK_MIN_CONFIDENCE", "0.6"))
# at least this many seconds between two checks of one session (server side)
MIN_INTERVAL_S = float(os.getenv("SCREEN_CHECK_INTERVAL", "8"))
# max checks per session (cost limit, ~1.5 h at 12 s)
MAX_CHECKS = int(os.getenv("SCREEN_CHECK_MAX", "450"))
MODEL = os.getenv("OPENAI_SCREEN_MODEL", "gpt-4.1-mini")

_PROMPT = (
    "You are an exam proctor. The image is a screenshot of a job candidate's "
    "ENTIRE computer screen, taken during a live AI video interview in a web "
    "browser. The interview page itself (an AI interviewer, the question, the "
    "candidate's own camera, a timer, a 'Listening' / 'Speaking' indicator, an "
    "answer box) is ALLOWED and is NOT cheating.\n"
    "Decide whether anything ELSE visible on the screen looks like cheating:\n"
    "- ai_chat: ChatGPT, Gemini, Claude, Copilot, Perplexity, DeepSeek or any AI assistant\n"
    "- search: Google / Bing search results, Stack Overflow, GeeksforGeeks, W3Schools, "
    "tutorial or answer websites\n"
    "- notes: Notepad, Word, Google Docs, PDF, sticky notes or any text that looks like "
    "prepared answers\n"
    "- messaging: WhatsApp, Telegram, Slack, Teams chat, Discord, Messenger, e-mail being written\n"
    "- code_help: a code editor / terminal / online compiler showing a solution\n"
    "- remote_tool: AnyDesk, TeamViewer, Zoom / Meet / another screen-sharing or "
    "remote-control app\n"
    "- other: anything else clearly unrelated to the interview that could give answers\n"
    "A plain desktop, the taskbar, an empty or unrelated idle window is NOT cheating. "
    "Small browser tabs whose titles only are visible count only when the title clearly "
    "names a cheating tool, and then use a lower confidence.\n"
    'Answer ONLY with JSON: {"cheating": true|false, "category": "ai_chat|search|notes|'
    'messaging|code_help|remote_tool|other|none", "app": "<name of the app or site, '
    'or empty>", "reason": "<one short sentence about what you see>", '
    '"confidence": <0.0-1.0>}'
)

_lock = threading.Lock()
_state: dict[str, dict] = {}  # session key -> {"last": ts, "count": n}


def enabled() -> bool:
    return bool((os.getenv("OPENAI_API_KEY") or "").strip()) and os.getenv(
        "SCREEN_CHECK_DISABLED", ""
    ).lower() not in {"1", "true", "yes"}


def _client():
    from openai import OpenAI

    return OpenAI(api_key=os.getenv("OPENAI_API_KEY"))


def allow(session_key: str, now: float | None = None, urgent: bool = False) -> tuple[bool, str]:
    """Server-side rate limit: (allowed, reason). v119: urgent (the candidate just
    left the coding test) skips the gap, but not the total limit."""
    now = time.monotonic() if now is None else now
    with _lock:
        st = _state.setdefault(session_key, {"last": None, "count": 0})
        if st["count"] >= MAX_CHECKS:
            return False, "limit"
        if not urgent and st["last"] is not None and now - st["last"] < MIN_INTERVAL_S:
            return False, "too_soon"
        st["last"] = now
        st["count"] += 1
        if len(_state) > 2000:  # forget old sessions
            for k in list(_state)[:500]:
                _state.pop(k, None)
        return True, ""


def _clean(data: dict) -> dict:
    category = str(data.get("category") or "none").strip().lower()
    if category not in CATEGORIES:
        category = "other" if data.get("cheating") else "none"
    try:
        confidence = max(0.0, min(1.0, float(data.get("confidence") or 0)))
    except (TypeError, ValueError):
        confidence = 0.0
    cheating = bool(data.get("cheating")) and category != "none"
    return {
        "cheating": cheating,
        "category": category if cheating else "none",
        "app": " ".join(str(data.get("app") or "").split())[:60],
        "reason": " ".join(str(data.get("reason") or "").split())[:160],
        "confidence": round(confidence, 2),
    }


def analyze(image_data_url: str, analyzer=None) -> dict:
    """Ask the vision model about one screenshot.

    analyzer: optional callable(image_data_url) -> dict (tests)."""
    if analyzer is None:
        response = _client().chat.completions.create(
            model=MODEL,
            temperature=0,
            max_tokens=200,
            response_format={"type": "json_object"},
            messages=[
                {"role": "system", "content": _PROMPT},
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": "Check this screenshot."},
                        {
                            "type": "image_url",
                            "image_url": {"url": image_data_url, "detail": "high"},
                        },
                    ],
                },
            ],
        )
        raw = json.loads(response.choices[0].message.content or "{}")
    else:
        raw = analyzer(image_data_url)
    result = _clean(raw if isinstance(raw, dict) else {})
    result["flagged"] = result["cheating"] and result["confidence"] >= MIN_CONFIDENCE
    return result


def label(result: dict) -> str:
    base = CATEGORIES.get(result.get("category"), "Suspicious screen")
    app = result.get("app")
    return f"{base}: {app}" if app else base


def evidence_image(image_data_url: str, max_chars: int) -> str | None:
    """Shrink the screenshot so it fits the evidence limit (JPEG data URL)."""
    if image_data_url.startswith("data:image/jpeg") and len(image_data_url) <= max_chars:
        return image_data_url
    try:
        from PIL import Image

        raw = base64.b64decode(image_data_url.split(",", 1)[-1])
        img = Image.open(io.BytesIO(raw)).convert("RGB")
        width = min(img.width, 1100)
        for quality in (70, 60, 50, 40, 35):
            for scale in (1.0, 0.85, 0.7, 0.55):
                w = max(320, int(width * scale))
                h = max(1, int(img.height * w / img.width))
                buf = io.BytesIO()
                img.resize((w, h)).save(buf, "JPEG", quality=quality)
                url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
                if len(url) <= max_chars:
                    return url
    except Exception:
        return None
    return None


def keep_photo(existing: list[dict], result: dict, now_iso: str, limit: int) -> bool:
    """Max `limit` screen photos per session: the first finding, then one
    that shows a DIFFERENT app / kind (or, failing that, one 60+ s later)."""
    screen = [e for e in existing if isinstance(e, dict) and e.get("type") == "screen_cheating"]
    if len(screen) >= limit:
        return False
    if not screen:
        return True
    last = screen[-1]
    if (last.get("category"), (last.get("app") or "").lower()) != (
        result.get("category"),
        (result.get("app") or "").lower(),
    ):
        return True
    try:
        from datetime import datetime

        gap = (datetime.fromisoformat(now_iso) - datetime.fromisoformat(last.get("at"))).total_seconds()
        return gap >= 60
    except Exception:
        return False
