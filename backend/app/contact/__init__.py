"""Contact Us - a separate, self-contained feature.

Public "Contact Us" page form -> POST /contact (stored in its own table
contact_enquiries). Signed-in team members can list the enquiries with
GET /contact/enquiries. The website chatbot is POST /contact/chat (chat.py).
The only change outside this folder is two lines
in app/main.py:

    from app.contact import register_contact
    register_contact(app)
"""

from fastapi import FastAPI

from .api import router
from .chat import router as chat_router


def register_contact(app: FastAPI) -> None:
    app.include_router(router)
    app.include_router(chat_router)  # AI chatbot: POST /contact/chat


__all__ = ["register_contact", "router"]
