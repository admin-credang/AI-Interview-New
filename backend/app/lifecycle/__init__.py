"""Candidate Lifecycle (separate, self-contained feature).

Applied -> company-specific interview rounds -> Offer -> Onboarding -> Hired:
companies and their configurable rounds, the per-candidate pipeline, AI autopilot, evaluation and
feedback, interview meetings, notifications, reminders, OfferGen, OnboardBot and the candidate portal.

It has its own tables (lc_*). The only change outside this folder is two lines in app/main.py:

    from app.lifecycle import register_lifecycle
    register_lifecycle(app)

Remove those two lines and this folder to take the feature out again.
"""

from fastapi import FastAPI

from .api import router


def register_lifecycle(app: FastAPI) -> None:
    app.include_router(router)


__all__ = ["register_lifecycle", "router"]
