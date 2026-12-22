"""TalentFlow AI - candidate lifecycle (Applied -> rounds -> Offer -> Onboarding).

The React screen (frontend/src/features/talentflow) keeps the hiring logic;
this package stores everything per recruiter and does the real-world work:
e-mails, Google Meet links and real AI interview invitations.
"""

from .api import router  # noqa: F401
