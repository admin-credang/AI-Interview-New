"""Which roles a person may pick for themselves when they create an account.

"admin" can see every interview, company, candidate and report on the platform,
so it is never self-service. Give it to an existing account with:

    python scripts/set_user_role.py someone@company.com admin
"""

# e-mail + password registration
REGISTER_ROLES = frozenset({"candidate", "interviewer"})
# "Sign up with Google" (anything else becomes a candidate)
GOOGLE_SIGNUP_ROLES = frozenset({"interviewer"})
