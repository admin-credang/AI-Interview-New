"""
v112: OnlineCompiler.io client (server side ONLY).

* The API key lives in backend .env  ->  ONLINECOMPILER_API_KEY=...
  It is never sent to the browser and never written to logs.
* Candidate code is NEVER run on our server (no exec / subprocess):
  it is sent to OnlineCompiler.io, which runs it in its own sandbox.
* Docs used (checked Dec 2026):
    POST https://api.onlinecompiler.io/api/run-code-sync/
         {compiler, code, input}  ->  {output, error, status, exit_code, time, memory}
    POST https://api.onlinecompiler.io/api/run-tests/
         {compiler, code, tests:[{input, expected_output, hidden, weight}],
          time_limit, memory_limit, checker, scoring}
         ->  {verdict, score, passed, total, compile_error, tests:[...]}
    Header: "Authorization: <key>"  (no "Bearer")
"""

from __future__ import annotations

import os
import threading
import time
from datetime import date

import httpx

DEFAULT_BASE_URL = "https://api.onlinecompiler.io"

# v113: all OnlineCompiler.io languages (see languages.py)
from app.coding.languages import DEFAULT_LANGUAGES, GROUP, LANGUAGES, ORDER, STARTER  # noqa: E402

MAX_CODE_BYTES = 64 * 1024          # OnlineCompiler allows 100 KB
MAX_INPUT_BYTES = 16 * 1024
MAX_OUTPUT_CHARS = 8000             # what we keep / show
MEMORY_LIMIT_MB = 256
CHECKERS = ("trim", "exact", "tokens", "float", "rows")


class CompilerError(Exception):
    """Something the candidate / HR should see as a plain message."""

    def __init__(self, message: str, status_code: int = 503, retry_after: int | None = None):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.retry_after = retry_after


_ALIASES = ("ONLINE_COMPILER_API_KEY", "ONLINECOMPILER_KEY", "ONLINE_COMPILER_KEY", "ONLINECOMPILER_API")


def _load_env() -> None:
    """v117: make sure backend .env is loaded (also when this module is used
    without the rest of the app, e.g. the try_coding helper)."""
    try:
        import app.config  # noqa: F401  (loads backend/.env into os.environ)
    except Exception:
        pass


def api_key() -> str:
    _load_env()
    key = (os.getenv("ONLINECOMPILER_API_KEY") or "").strip().strip('"').strip("'")
    if key:
        return key
    for name in _ALIASES:  # a common typo in the name still works
        value = (os.getenv(name) or "").strip().strip('"').strip("'")
        if value:
            return value
    return ""


def base_url() -> str:
    return (os.getenv("ONLINECOMPILER_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")


def configured() -> bool:
    return bool(api_key())


def compiler_id(language: str) -> str:
    language = (language or "").lower()
    if language in LANGUAGES:
        env_name = "CODING_COMPILER_" + language.upper().replace("-", "_")
        # an override in .env, e.g. CODING_COMPILER_PYTHON=python-3.13
        return (os.getenv(env_name) or LANGUAGES[language][1]).strip()
    if language in _extra_compilers():
        return language            # a NEW OnlineCompiler language (its id is the key)
    raise CompilerError(f"Language '{language}' is not supported", 400)


# ---------------------------------------------------------
# new languages OnlineCompiler adds later: GET /api/compilers/ (no key needed)
# ---------------------------------------------------------

_remote = {"at": 0.0, "items": {}}
_REMOTE_OK_S = 12 * 3600
_REMOTE_FAIL_S = 600


def _extra_compilers() -> dict[str, str]:
    """{compiler id: name} of compilers that are NOT in languages.py."""

    if os.getenv("CODING_REMOTE_CATALOG", "1") in ("0", "false", "no"):
        return {}
    now = time.monotonic()
    with _lock:
        if _remote["at"] and now < _remote["at"]:
            return dict(_remote["items"])
    known = {cid for _label, cid, _m in LANGUAGES.values()}
    items: dict[str, str] = {}
    ok = False
    try:
        with httpx.Client(timeout=5, transport=_transport) as client:
            response = client.get(base_url() + "/api/compilers/")
        if response.status_code == 200:
            for row in (response.json() or {}).get("compilers") or []:
                cid = str(row.get("id") or "").strip().lower()
                if not cid or cid in known or cid.endswith("-tests") or len(cid) > 40:
                    continue
                items[cid] = str(row.get("name") or cid)[:60]
            ok = True
    except Exception:
        ok = False
    with _lock:
        _remote["items"] = items if ok else _remote["items"]
        _remote["at"] = now + (_REMOTE_OK_S if ok else _REMOTE_FAIL_S)
        return dict(_remote["items"])


def known_language(key: str) -> bool:
    key = (key or "").lower()
    return key in LANGUAGES or key in _extra_compilers()


def language_label(key: str) -> str:
    key = (key or "").lower()
    if key in LANGUAGES:
        return LANGUAGES[key][0]
    return _extra_compilers().get(key, key)


def starter_for(key: str) -> str:
    return STARTER.get(key) or "// write your solution here (read from stdin, print to stdout)\n"


def languages_catalog() -> list[dict]:
    """Every language the runner offers, popular ones first."""

    items = [
        {"key": key, "label": LANGUAGES[key][0], "monaco": LANGUAGES[key][2],
         "compiler": LANGUAGES[key][1], "group": GROUP.get(key, "more")}
        for key in ORDER
    ]
    for cid, name in sorted(_extra_compilers().items()):
        items.append({"key": cid, "label": name, "monaco": "plaintext", "compiler": cid, "group": "more"})
    return items


# ---------------------------------------------------------
# usage / cost guard  (in memory, per process)
# ---------------------------------------------------------

_lock = threading.Lock()
_usage = {"day": None, "runs": 0}


def _daily_limit() -> int:
    try:
        return max(1, int(os.getenv("CODING_DAILY_RUN_LIMIT", "3000")))
    except ValueError:
        return 3000


def _count_run() -> None:
    with _lock:
        today = date.today().isoformat()
        if _usage["day"] != today:
            _usage["day"] = today
            _usage["runs"] = 0
        if _usage["runs"] >= _daily_limit():
            raise CompilerError(
                "Today's code-run limit for this server was reached. "
                "Raise CODING_DAILY_RUN_LIMIT in backend .env if this is expected.",
                429,
            )
        _usage["runs"] += 1


def usage() -> dict:
    with _lock:
        return {"day": _usage["day"], "runs": _usage["runs"], "limit": _daily_limit()}


# ---------------------------------------------------------
# HTTP
# ---------------------------------------------------------

_transport: httpx.BaseTransport | None = None   # tests put a MockTransport here


def set_transport(transport) -> None:
    global _transport
    _transport = transport


def _post(path: str, payload: dict, timeout: float) -> dict:
    key = api_key()
    if not key:
        raise CompilerError(
            "The code runner is not set up. Add ONLINECOMPILER_API_KEY to backend .env "
            "and restart the backend.",
            503,
        )
    _count_run()
    headers = {"Authorization": key, "Content-Type": "application/json"}
    try:
        with httpx.Client(timeout=timeout, transport=_transport) as client:
            response = client.post(base_url() + path, json=payload, headers=headers)
    except httpx.TimeoutException:
        raise CompilerError("The code runner took too long. Please try again.", 504)
    except httpx.HTTPError as exc:
        raise CompilerError(f"Could not reach the code runner ({type(exc).__name__}).", 503)

    if response.status_code in (401, 403):
        print("[coding] OnlineCompiler rejected the API key (check ONLINECOMPILER_API_KEY)")
        raise CompilerError("The code runner rejected our API key. Ask the interviewer to check it.", 503)
    if response.status_code in (429, 503):
        retry = response.headers.get("Retry-After")
        retry_s = int(retry) if retry and retry.isdigit() else None
        if response.status_code == 429 and retry_s is None:
            print("[coding] OnlineCompiler monthly allowance used up")
            raise CompilerError("The code runner's monthly limit is used up.", 503)
        raise CompilerError(
            "The code runner is busy. Try again" + (f" in {retry_s} s." if retry_s else " shortly."),
            503,
            retry_s,
        )
    if response.status_code >= 400:
        detail = ""
        try:
            body = response.json()
            detail = body.get("detail") or body.get("error") or ""
        except Exception:
            pass
        raise CompilerError(f"The code runner refused the code ({response.status_code}) {detail}".strip(), 400)
    try:
        return response.json()
    except ValueError:
        raise CompilerError("The code runner sent back an unreadable answer.", 502)


def _check_code(code: str) -> None:
    if not (code or "").strip():
        raise CompilerError("Write some code first.", 400)
    if len(code.encode("utf-8")) > MAX_CODE_BYTES:
        raise CompilerError("The code is too long (max 64 KB).", 400)


def _short(text, limit=MAX_OUTPUT_CHARS) -> str:
    text = "" if text is None else str(text)
    return text if len(text) <= limit else text[:limit] + "\n... (cut)"


# ---------------------------------------------------------
# public calls
# ---------------------------------------------------------

def run_code(language: str, code: str, stdin: str = "") -> dict:
    """Run once with the candidate's own input (the "Run" button)."""

    _check_code(code)
    stdin = stdin or ""
    if len(stdin.encode("utf-8")) > MAX_INPUT_BYTES:
        raise CompilerError("The input is too long (max 16 KB).", 400)
    data = _post(
        "/api/run-code-sync/",
        {"compiler": compiler_id(language), "code": code, "input": stdin},
        timeout=40,
    )
    return {
        "status": data.get("status"),
        "output": _short(data.get("output")),
        "error": _short(data.get("error"), 4000),
        "exit_code": data.get("exit_code"),
        "time": data.get("time"),
        "memory": data.get("memory"),
        "truncated": bool(data.get("truncated")),
    }


def run_tests(
    language: str,
    code: str,
    tests: list[dict],
    *,
    time_limit: int = 2,
    checker: str = "trim",
) -> dict:
    """
    Judge the code with test cases that come from OUR database.
    The answer for hidden tests keeps only the verdict.
    """

    _check_code(code)
    if not tests:
        raise CompilerError("This question has no test cases yet.", 400)
    payload = {
        "compiler": compiler_id(language),
        "code": code,
        "tests": [
            {
                "input": str(t.get("input") or ""),
                "expected_output": str(t.get("expected_output") or ""),
                "hidden": bool(t.get("hidden")),
                "weight": float(t.get("weight") or 1) if float(t.get("weight") or 1) > 0 else 1,
            }
            for t in tests
        ],
        "time_limit": max(1, min(int(time_limit or 2), 10)),
        "memory_limit": MEMORY_LIMIT_MB,
        "checker": checker if checker in CHECKERS else "trim",
        "scoring": "weighted",
    }
    started = time.monotonic()
    data = _post("/api/run-tests/", payload, timeout=30 + len(tests) * payload["time_limit"])

    results = []
    for index, (sent, got) in enumerate(zip(tests, data.get("tests") or [])):
        hidden = bool(sent.get("hidden"))
        row = {"n": index + 1, "hidden": hidden, "verdict": got.get("verdict") or "internal_error"}
        if not hidden:
            row.update(
                input=_short(sent.get("input"), 2000),
                expected=_short(sent.get("expected_output"), 2000),
                output=_short(got.get("output"), 2000),
                error=_short(got.get("error"), 2000),
                time=got.get("time"),
                memory=got.get("memory"),
            )
        results.append(row)

    try:
        score = round(float(data.get("score") or 0), 2)
    except (TypeError, ValueError):
        score = 0.0
    return {
        "verdict": data.get("verdict") or "internal_error",
        "score": score,
        "passed": int(data.get("passed") or 0),
        "total": int(data.get("total") or len(tests)),
        "compile_error": _short(data.get("compile_error"), 4000) or None,
        "tests": results,
        "seconds": round(time.monotonic() - started, 2),
    }
