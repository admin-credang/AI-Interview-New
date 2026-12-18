"""
v117: check at startup that the OpenAI models in .env exist for THIS key.

A wrong / unavailable model name (e.g. OPENAI_EVALUATION_MODEL=gpt-5-mini on a
key without access) makes every answer check fail with NotFoundError: answers
are marked UNCLEAR, follow-up questions stop and scores fall back to 50.
When the model is missing we print a clear message and use a model that the
key CAN use, so interviews keep working.
"""

from __future__ import annotations

import os
import threading

FALLBACKS = ("gpt-4.1-mini", "gpt-4o-mini", "gpt-4.1", "gpt-4o")


def _exists(client, name: str) -> bool | None:
    """True / False, or None when it could not be checked (network)."""
    try:
        client.models.retrieve(name)
        return True
    except Exception as exc:  # noqa: BLE001
        if type(exc).__name__ in ("NotFoundError", "PermissionDeniedError"):
            return False
        return None


def check_models() -> None:
    from app.config import settings

    key = (os.getenv("OPENAI_API_KEY") or getattr(settings, "openai_api_key", "") or "").strip()
    if not key:
        return
    try:
        from openai import OpenAI

        client = OpenAI(api_key=key, timeout=15, max_retries=1)
    except Exception:
        return
    wanted = settings.openai_evaluation_model
    found = _exists(client, wanted)
    if found is not False:
        if found:
            print(f"OpenAI model OK: {wanted} (answer checks and follow-up questions)")
        return
    for candidate in FALLBACKS:
        if candidate != wanted and _exists(client, candidate):
            settings.openai_evaluation_model = candidate
            print(
                f"WARNING: OpenAI model '{wanted}' is NOT available for this API key "
                f"(NotFoundError) - using '{candidate}' instead. Fix OPENAI_EVALUATION_MODEL "
                f"in backend .env (or remove it to use the default)."
            )
            return
    print(f"WARNING: OpenAI model '{wanted}' is NOT available for this API key and no fallback model "
          f"was found - answer checks will fail. Check OPENAI_API_KEY / OPENAI_EVALUATION_MODEL.")


def check_models_in_background() -> None:
    if os.getenv("SKIP_MODEL_CHECK", "").lower() in ("1", "true", "yes"):
        return
    threading.Thread(target=check_models, name="openai-model-check", daemon=True).start()
