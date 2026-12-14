"""RAG chatbot (Ava, POST /contact/chat): knowledge base, retrieval, prompt grounding, follow-ups, fallbacks.

The OpenAI model and embeddings are replaced by fakes, so these tests run offline. A real end-to-end check
with your key: tests/test_chat_rag_live.py (skipped unless OPENAI_API_KEY is set).
"""
import hashlib
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.contact import chat as chat_mod
from app.contact import rag
from app.main import app

# ---------------------------------------------------------------- evaluation questions
APP_QUESTIONS = [  # (question, expected section heading - substring)
    ("What is AI Interview?", "What is AI Interview"),
    ("How does the interview process work?", "four steps"),
    ("How do I create a new interview?", "How do I create an interview"),
    ("Which voices are available for the AI interviewer?", "configure the AI interview"),
    ("How many questions does each candidate get?", "How many questions"),
    ("How do I add a candidate and send the invite?", "invite a candidate"),
    ("I lost my interview ID, what is it?", "Interview ID"),
    ("Can I resend or cancel an invitation?", "Scheduling page"),
    ("What checks happen in the lobby before the interview starts?", "lobby"),
    ("Can I type my answers instead of speaking?", "interview itself run"),
    ("What happens if a candidate switches tabs?", "rules for candidates"),
    ("Will the candidate see their score?", "candidates get their result"),
    ("Can I add my own fixed questions like notice period?", "Compulsory questions"),
    ("How are candidate answers scored?", "answers scored"),
    ("What does Strong match mean?", "Strong match"),
    ("What can I see on the dashboard overview?", "Dashboard overview"),
    ("How do I reject or select a candidate?", "hiring decision"),
    ("What does the analytics page show?", "Analytics page"),
    ("What does monitoring check during the interview?", "monitoring (cheating detection) check"),
    ("What is included in the interview report?", "PDF report"),
    ("Can you detect answers read from ChatGPT?", "Integrity report"),
    ("Does it work with Zoom?", "Live Interview Guard"),
    ("Which modules can I switch on or off?", "Feature modules"),
    ("Can invitations be sent from my Gmail?", "Gmail"),
    ("How much does it cost?", "Plans and pricing"),
    ("How do I book a demo?", "Demos"),
    ("What technology stack is AI Interview built with?", "Technology stack"),
    ("How do I sign up?", "sign up or log in"),
    ("is the webcam mandatory for candidates", "camera"),
    ("how is the overall score calculated", "answers scored"),
]

GENERAL_QUESTIONS = [
    "Explain Python decorators with an example",
    "What is the difference between let, const and var in JavaScript?",
    "What are React hooks?",
    "Write a SQL query to find duplicate emails in a table",
    "What is overfitting in machine learning?",
    "Explain convolutional neural networks for computer vision",
    "How do I prepare for a system design interview?",
    "What is Big O notation?",
    "Explain the STAR method for behavioral questions",
    "What is the capital of France?",
]


@pytest.fixture(scope="module")
def retriever():
    return rag.Retriever(rag.load_chunks())


# ---------------------------------------------------------------- knowledge base
def test_knowledge_base_loads_structured_sections():
    chunks = rag.load_chunks()
    assert len(chunks) >= 40
    files = {c.source for c in chunks}
    assert "README.md" not in files and len(files) >= 10
    for c in chunks:
        assert c.heading and c.doc_title and c.text.strip(), c.id
        assert "Keywords:" not in c.text  # search synonyms are not shown to the model / user
        assert len(c.text) <= rag.MAX_CHUNK_CHARS
    assert len({c.id for c in chunks}) == len(chunks)


def test_long_sections_are_split(tmp_path):
    body = "\n\n".join(f"Paragraph {i} " + "word " * 60 for i in range(12))
    (tmp_path / "x.md").write_text(f"---\ntitle: T\ncategory: c\n---\n\n## Big\n\n{body}\n\nKeywords: alpha, beta\n")
    chunks = rag.load_chunks(tmp_path)
    assert len(chunks) > 1 and all(len(c.text) <= rag.MAX_CHUNK_CHARS for c in chunks)
    assert chunks[0].keywords == "alpha, beta" and chunks[1].heading.startswith("Big (part 2")


# ---------------------------------------------------------------- retrieval quality
@pytest.mark.parametrize("question,expected", APP_QUESTIONS)
def test_app_questions_retrieve_the_right_section(retriever, question, expected):
    headings = [h.chunk.heading.lower() for h in retriever.search(question).hits]
    assert any(expected.lower() in h for h in headings[:3]), (question, headings)


@pytest.mark.parametrize("question", GENERAL_QUESTIONS)
def test_general_technical_questions_get_no_app_context(retriever, question):
    r = retriever.search(question)
    assert r.hits == [] and not r.app_question, [h.chunk.label for h in r.hits]


def test_retrieval_sends_only_a_few_sections(retriever):
    r = retriever.search("How do I invite a candidate?")
    total = sum(len(c.text) for c in retriever.chunks)
    assert 1 <= len(r.hits) <= rag.TOP_K
    assert len(r.context()) < total / 5  # never the whole knowledge base


# ---------------------------------------------------------------- question processing / follow-ups
def test_follow_up_questions_keep_the_topic():
    q = rag.build_query(["What is Live Interview Guard?", "how much does it cost?"])
    assert "Live Interview Guard" in q and "cost" in q
    # a full new question is searched on its own
    assert rag.build_query(["What is Live Interview Guard?", "How are candidate answers scored after the interview?"]) \
        == "How are candidate answers scored after the interview?"


def test_new_short_question_is_not_treated_as_follow_up(retriever):
    r = retriever.search_conversation(["How do I invite a candidate?", "Explain Python decorators"])
    assert r.hits == []  # technical question: no app section from the previous topic
    r = retriever.search_conversation(["Explain Python decorators", "Give me an example"])
    assert r.hits == []


def test_follow_up_retrieves_both_topics(retriever):
    r = retriever.search_conversation(["What is Live Interview Guard?", "and how much does it cost?"])
    headings = " | ".join(h.chunk.heading for h in r.hits)
    assert "Live Interview Guard" in headings and "pricing" in headings.lower()


# ---------------------------------------------------------------- hybrid retrieval with embeddings
def _fake_embed_factory(calls):
    """Deterministic bag-of-words 'embedding' - stands in for OpenAI embeddings."""

    def embed(texts):
        calls.append(len(texts))
        out = []
        for t in texts:
            v = [0.0] * 256
            for w in rag.tokenize(t, expand=True):
                v[int(hashlib.md5(w.encode()).hexdigest(), 16) % 256] += 1.0
            out.append(v)
        return out

    return embed


def test_hybrid_search_uses_embeddings_and_caches_them(tmp_path, monkeypatch):
    monkeypatch.setenv("RAG_CACHE_DIR", str(tmp_path))
    calls = []
    r1 = rag.Retriever(rag.load_chunks(), _fake_embed_factory(calls))
    res = r1.search("How do I invite a candidate?")
    assert res.method == "hybrid" and res.hits and res.hits[0].cosine is not None
    assert any("invite a candidate" in h.chunk.heading for h in res.hits)
    assert list(tmp_path.glob("kb_*.json")), "section vectors are cached on disk"
    first_build = sum(calls[:-1])
    assert first_build == len(r1.chunks)

    calls.clear()  # a new process reuses the cache: only the question is embedded
    r2 = rag.Retriever(rag.load_chunks(), _fake_embed_factory(calls))
    r2.search("What does monitoring check?")
    assert calls == [1]


def test_embedding_failure_falls_back_to_keywords(tmp_path, monkeypatch):
    monkeypatch.setenv("RAG_CACHE_DIR", str(tmp_path))

    def broken(texts):
        raise ConnectionError("network down")

    res = rag.Retriever(rag.load_chunks(), broken).search("How much does it cost?")
    assert res.method == "bm25" and res.hits[0].chunk.heading == "Plans and pricing"


# ---------------------------------------------------------------- endpoint: LLM gets only retrieved context
class _FakeOpenAI:
    def __init__(self, reply="Thank you for your question."):
        self.calls = []
        self.reply = reply
        self.responses = SimpleNamespace(create=self._create)
        self.embeddings = SimpleNamespace(create=self._embed)
        self._emb = _fake_embed_factory([])

    def _create(self, **kw):
        self.calls.append(kw)
        return SimpleNamespace(output_text=self.reply)

    def _embed(self, model, input):
        return SimpleNamespace(data=[SimpleNamespace(index=i, embedding=v) for i, v in enumerate(self._emb(input))])


@pytest.fixture
def fake_ai(monkeypatch, tmp_path):
    monkeypatch.setenv("RAG_CACHE_DIR", str(tmp_path))
    fake = _FakeOpenAI()
    monkeypatch.setattr(chat_mod, "_api_key", lambda: "sk-test")
    monkeypatch.setattr(chat_mod, "_client", lambda timeout=20: fake)
    chat_mod._RATE.clear()
    rag.reset()
    yield fake
    rag.reset()


def _ask(*user_turns, assistant="Certainly."):
    msgs = []
    for i, t in enumerate(user_turns):
        if i:
            msgs.append({"role": "assistant", "content": assistant})
        msgs.append({"role": "user", "content": t})
    return TestClient(app).post("/contact/chat", json={"messages": msgs})


def _kb_block(instructions):
    return instructions.split("KNOWLEDGE BASE EXCERPTS", 1)[1]


def test_app_question_prompt_contains_only_relevant_knowledge(fake_ai):
    r = _ask("How do I invite a candidate to an interview?")
    body = r.json()
    assert r.status_code == 200 and body["source"] == "ai"
    kb = _kb_block(fake_ai.calls[-1]["instructions"])
    assert "Interview Controls" in kb and "Add Candidate" in kb  # retrieved section is in the prompt
    assert "Credang" not in kb and "$40" not in kb  # unrelated sections (contact, pricing) are not
    assert any("invite a candidate" in s["section"] for s in body["sources"])
    full_kb = sum(len(c.text) for c in rag.get_retriever().chunks)
    assert len(kb) < full_kb / 4


def test_general_question_uses_model_knowledge_without_app_context(fake_ai):
    body = _ask("Explain Python list comprehensions").json()
    instr = fake_ai.calls[-1]["instructions"]
    assert body["source"] == "ai" and body["sources"] == []
    assert "none matched this message" in instr and "from your own knowledge" in instr


def test_mixed_question_gets_project_context(fake_ai):
    _ask("How does AI Interview transcribe answers, and what is speech-to-text?")
    kb = _kb_block(fake_ai.calls[-1]["instructions"])
    assert "transcri" in kb.lower()


def test_follow_up_sends_history_and_keeps_topic(fake_ai):
    _ask("What is Live Interview Guard?", "and how much does it cost?")
    call = fake_ai.calls[-1]
    assert [m["role"] for m in call["input"]] == ["user", "assistant", "user"]  # history for the model
    kb = _kb_block(call["instructions"])
    assert "Live Interview Guard" in kb and "$40" in kb


def test_uncovered_app_question_is_not_answered_from_thin_air(fake_ai):
    body = _ask("Do you integrate with SAP SuccessFactors?").json()
    instr = fake_ai.calls[-1]["instructions"]
    assert "none matched" in instr and "do not guess" in instr
    assert body["sources"] == []


def test_system_prompt_has_grounding_rules():
    s = chat_mod.SYSTEM
    for rule in ("ONLY source of", "Never guess", "Never invent", "general technical", "follow-up"):
        assert rule.lower() in s.lower(), rule
    assert "$20" not in s and "Credang" not in s  # facts live in the knowledge base, not the prompt


# ---------------------------------------------------------------- offline fallbacks (no key / AI error)
@pytest.fixture
def no_ai(monkeypatch):
    monkeypatch.setattr(chat_mod, "_api_key", lambda: "")
    chat_mod._RATE.clear()
    rag.reset()
    yield
    rag.reset()


def test_offline_app_question_answers_from_knowledge_base(no_ai):
    body = _ask("How many questions does a candidate get?").json()
    assert body["source"] == "kb" and "5 main questions" in body["reply"]
    assert body["sources"][0]["section"].startswith("How many questions")


def test_offline_general_or_unknown_question_gets_polite_fallback(no_ai):
    for q in ("Explain Python decorators", "Do you integrate with SAP SuccessFactors?"):
        body = _ask(q).json()
        assert body["source"] == "faq" and "/contact" in body["reply"], q


def test_offline_greeting(no_ai):
    body = _ask("Hello").json()
    assert body["source"] in ("small_talk", "faq") and "Ava" in body["reply"]


def test_retrieval_error_never_breaks_chat(monkeypatch, fake_ai):
    def boom(_):
        raise RuntimeError("bad knowledge file")

    monkeypatch.setattr(chat_mod, "retrieve", boom)
    body = _ask("What is AI Interview?").json()
    assert body["source"] == "ai" and body["sources"] == []
