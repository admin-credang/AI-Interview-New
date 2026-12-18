"""Live Interview Guard - a separate, self-contained feature.

AI watch-guard for live interviews on Google Meet / Zoom / Microsoft Teams:
automatic Google Meet + invites, candidate check page, gaze calibration /
attention checks and an automatically saved PDF report.

Everything lives in this folder and uses its own tables
(live_guard_interviews, live_guard_google_accounts). The only change outside
this folder is two lines in app/main.py:

    from app.live_guard import register_live_guard
    register_live_guard(app)

Remove those two lines and this folder to take the feature out again.
"""

from fastapi import FastAPI

from .api import router
from .recording_api import router as recording_router  # v110: video recording + AI screen check
from .coding_link import router as coding_router  # v120: coding test (CodePad) from Live Guard


def register_live_guard(app: FastAPI) -> None:
    app.include_router(router)
    app.include_router(recording_router)
    app.include_router(coding_router)


__all__ = ["register_live_guard", "router"]
