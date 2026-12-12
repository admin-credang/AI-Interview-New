"""LIVE end-to-end check of the RAG chatbot with the real OpenAI API (embeddings + gpt answer).

Skipped unless OPENAI_API_KEY is set. Run from backend/:

    OPENAI_API_KEY=sk-... python -m pytest -s tests/test_chat_rag_live.py

-s prints every question, the retrieved sections and Ava's answer so you can read them.
"""
import os

import pytest
from fastapi.testclient import TestClient

from app.contact import chat as chat_mod
from app.contact import rag
from app.main import app

pytestmark = pytest.mark.skipif(not os.getenv("OPENAI_API_KEY"), reason="needs OPENAI_API_KEY (live OpenAI calls)")

CASES = [
    # (category, conversation [user turns], words the answer should contain (any), expect sources)
    ("app", ["What is AI Interview?"], ["interview"], True),
    ("feature", ["How do I invite a candidate?"], ["Interview Controls", "Add Candidate", "Interview ID"], True),
    ("feature", ["How are candidate answers scored?"], ["relevance", "100"], True),
    ("technical", ["Explain Python decorators with a short example"], ["def ", "@"], False),
    ("technical", ["Write a SQL query to find duplicate emails in a users table"], ["GROUP BY", "HAVING"], False),
    ("interview prep", ["How should I answer 'tell me about yourself' in a technical interview?"], ["experience", "project"], False),
    ("follow-up", ["What is Live Interview Guard?", "Which plan includes it?"], ["Professional"], True),
    ("not covered", ["Does AI Interview integrate with SAP SuccessFactors?"], ["/contact"], False),
]


@pytest.mark.parametrize("category,turns,expect_any,expect_sources", CASES, ids=[c[0] for c in CASES])
def test_live_answers(category, turns, expect_any, expect_sources):
    chat_mod._RATE.clear()
    rag.reset()
    msgs, body = [], None
    client = TestClient(app)
    for t in turns:
        msgs.append({"role": "user", "content": t})
        body = client.post("/contact/chat", json={"messages": msgs}).json()
        msgs.append({"role": "assistant", "content": body["reply"]})
    print(f"\n[{category}] {turns[-1]}\n  sources: {[s['section'] for s in body['sources']]}\n  reply: {body['reply']}\n")
    assert body["source"] == "ai"
    assert any(w.lower() in body["reply"].lower() for w in expect_any), body["reply"]
    assert bool(body["sources"]) == expect_sources or category == "not covered"
