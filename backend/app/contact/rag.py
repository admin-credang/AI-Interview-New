"""Retrieval-Augmented Generation (RAG) for the website chatbot "Ava".

Pipeline for every chat message (see chat.py):

    question --> build_query()        (adds the previous question for follow-ups)
             --> Retriever.search()   (hybrid: BM25 keywords + OpenAI embeddings)
             --> top relevant sections of the knowledge base
             --> chat.py puts ONLY those sections into the LLM prompt

Knowledge base
    Markdown files in ./knowledge (one topic per file). Each "## Heading"
    is one section = one retrievable chunk. A line "Keywords: a, b" inside a
    section adds search synonyms. See knowledge/README.md.

Retrieval
    * Keyword search (BM25) always works - no API key, no network.
    * Semantic search (OpenAI embeddings, cosine similarity) is added when an
      embedding function is given (OPENAI_API_KEY configured). Section vectors
      are cached on disk by content hash, so they are computed once.
    * The two rankings are merged with Reciprocal Rank Fusion. A section is
      only returned when it is really relevant (similarity / keyword-coverage
      thresholds), so unrelated questions get no context at all.

No extra dependencies: plain Python (a small in-memory vector store is enough
for a knowledge base of this size).

Try it:  cd backend && python -m app.contact.rag "how do I invite a candidate?"
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import tempfile
import threading
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Sequence

KB_DIR = Path(__file__).resolve().parent / "knowledge"
EMBED_MODEL = os.getenv("CHAT_EMBED_MODEL", "text-embedding-3-small")
TOP_K = int(os.getenv("CHAT_RAG_TOP_K", "4"))
# cosine similarity a section needs to count as relevant (text-embedding-3-*)
MIN_COSINE = float(os.getenv("CHAT_RAG_MIN_COSINE", "0.35"))
# share of the question's (IDF-weighted) keywords a section must contain
MIN_COVERAGE = 0.55
MIN_BM25 = 1.5
MAX_CHUNK_CHARS = 1600
CONTEXT_CHAR_BUDGET = 5000  # max characters of knowledge sent to the LLM per question

EmbedFn = Callable[[list[str]], list[list[float]]]

# ---------------------------------------------------------------- text helpers
_STOP = set("""
a an the and or but if then else of to in on at by for with from as is are was were be been being am do does did
done doing have has had having i me my we our ours you your yours he she it its they them their this that these those
what which who whom whose when where why how can could should would will shall may might must not no yes so than too
very just about into over under again further once here there all any both each few more most other some such only own
same s t don now please tell me know want need like get got give make let us also any anything something thing things
hi hello hey thanks thank ok okay explain show help kindly dear sir madam work works working use using used happen
mean means possible way able
""".split())

_WORD = re.compile(r"[a-z0-9][a-z0-9+#.\-]*[a-z0-9+#]|[a-z0-9]")


def _stem(w: str) -> str:
    """Small, consistent suffix stripper: 'features'/'feature' -> 'featur', 'invited'/'invite' -> 'invit'."""
    if len(w) <= 3 or not w.isalpha():
        return w
    if w.endswith("ies") and len(w) > 4:
        w = w[:-3] + "y"
    elif w.endswith("sses"):
        w = w[:-2]
    elif re.search(r"(s|x|z|ch|sh)es$", w):
        w = w[:-2]
    elif w.endswith("s") and not w.endswith(("ss", "us", "is")):
        w = w[:-1]
    for suf in ("ing", "ed"):
        if w.endswith(suf) and len(w) - len(suf) >= 4:
            w = w[: -len(suf)]
            break
    if w.endswith("e") and len(w) > 4:
        w = w[:-1]
    return w


def tokenize(text: str, expand: bool = False) -> list[str]:
    words = _WORD.findall((text or "").lower().replace("-", " "))
    out = []
    for w in words:
        if (w in _STOP or len(w) < 2) and not w.isdigit():
            continue
        st = _stem(w)
        if st not in _STOP:
            out.append(st)
    return expand_query(out) if expand else out


# Question processing: words visitors use -> words the knowledge base uses (keyword search only;
# embeddings already understand paraphrases).
SYNONYMS = {
    "webcam": "camera", "cam": "camera", "cv": "resume", "mandatory": "required", "compulsory": "required",
    "excel": "csv export", "spreadsheet": "csv export", "calculat": "score average", "grade": "score",
    "grading": "score", "mark": "score", "rating": "score", "rate": "score", "hire": "decision select",
    "hiring": "decision", "shortlist": "select", "videocall": "meet zoom teams", "video": "meet zoom teams camera",
    "warm": "warm-up", "warmup": "warm-up", "proctor": "monitoring", "cheat": "monitoring", "mobile": "phone",
    "cost": "price pricing", "price": "pricing", "signup": "register", "login": "log in", "id": "interview id",
    "detected": "detection", "transcrib": "transcription transcribed", "tab": "page", "email": "e-mail",
}


def expand_query(tokens: list[str]) -> list[str]:
    extra = [t for w in tokens if w in SYNONYMS for t in tokenize(SYNONYMS[w], expand=False)]
    return tokens + [t for t in extra if t not in tokens]


# ---------------------------------------------------------------- knowledge base
@dataclass
class Chunk:
    id: str
    doc_title: str
    heading: str
    category: str
    text: str
    keywords: str = ""
    source: str = ""

    @property
    def label(self) -> str:
        return f"{self.doc_title} › {self.heading}"

    @property
    def search_text(self) -> str:
        # the heading and keywords say what the section is about: count them twice
        return f"{self.heading} {self.heading} {self.keywords} {self.keywords} {self.text}"

    @property
    def embed_text(self) -> str:
        return f"{self.doc_title}\n{self.heading}\n{self.text}"


_FRONT = re.compile(r"\A---\s*\n(.*?)\n---\s*\n", re.S)
_KEYWORDS = re.compile(r"^\s*keywords\s*:\s*(.+)$", re.I | re.M)


def _split_long(text: str, limit: int = MAX_CHUNK_CHARS) -> list[str]:
    if len(text) <= limit:
        return [text]
    parts, cur = [], ""
    for para in re.split(r"\n\s*\n", text):
        if cur and len(cur) + len(para) + 2 > limit:
            parts.append(cur.strip())
            cur = ""
        cur += para + "\n\n"
    if cur.strip():
        parts.append(cur.strip())
    return parts


def parse_markdown(path: Path) -> list[Chunk]:
    raw = path.read_text(encoding="utf-8")
    meta: dict[str, str] = {}
    m = _FRONT.match(raw)
    if m:
        for line in m.group(1).splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                meta[k.strip().lower()] = v.strip()
        raw = raw[m.end():]
    title = meta.get("title") or path.stem.replace("_", " ").title()
    category = meta.get("category", "general")

    chunks: list[Chunk] = []
    for n, block in enumerate(re.split(r"^##\s+", raw, flags=re.M)):
        block = block.strip()
        if not block or n == 0 and not raw.lstrip().startswith("##"):
            continue  # text before the first "## " heading is not a section
        heading, _, body = block.partition("\n")
        kw = ", ".join(k.strip() for k in _KEYWORDS.findall(body))
        body = _KEYWORDS.sub("", body).strip()
        for i, part in enumerate(_split_long(body)):
            cid = f"{path.stem}-{len(chunks)}"
            chunks.append(Chunk(cid, title, heading.strip() + (f" (part {i + 1})" if i else ""), category,
                                part, kw, path.name))
    return chunks


def load_chunks(kb_dir: Path = KB_DIR) -> list[Chunk]:
    chunks: list[Chunk] = []
    for path in sorted(kb_dir.glob("*.md")):
        if path.name.lower() == "readme.md":
            continue
        chunks.extend(parse_markdown(path))
    return chunks


# ---------------------------------------------------------------- BM25 keyword index
class BM25:
    def __init__(self, docs: Sequence[list[str]], k1: float = 1.5, b: float = 0.75):
        self.k1, self.b = k1, b
        self.tf = [Counter(d) for d in docs]
        self.len = [len(d) for d in docs]
        self.avg = (sum(self.len) / len(docs)) if docs else 1.0
        n = len(docs)
        df = Counter(t for d in docs for t in set(d))
        self.idf = {t: math.log(1 + (n - c + 0.5) / (c + 0.5)) for t, c in df.items()}
        self.max_idf = math.log(1 + (n + 0.5) / 0.5) if n else 1.0

    def score(self, q: list[str], i: int) -> float:
        tf, dl, s = self.tf[i], self.len[i], 0.0
        for t in set(q):
            f = tf.get(t)
            if f:
                s += self.idf[t] * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * dl / self.avg))
        return s

    def coverage(self, q: list[str], i: int) -> float:
        """IDF-weighted share of the query's words found in document i (unknown words weigh most)."""
        terms = set(q)
        if not terms:
            return 0.0
        total = sum(self.idf.get(t, self.max_idf) for t in terms)
        hit = sum(self.idf[t] for t in terms if t in self.tf[i])
        return hit / total if total else 0.0


# ---------------------------------------------------------------- vectors
def _norm(v: Sequence[float]) -> list[float]:
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


def _dot(a: Sequence[float], b: Sequence[float]) -> float:
    return sum(x * y for x, y in zip(a, b))


def _cache_dir() -> Path:
    return Path(os.getenv("RAG_CACHE_DIR") or Path(tempfile.gettempdir()) / "ai_interview_rag")


@dataclass
class Hit:
    chunk: Chunk
    score: float  # fused rank score (higher = better)
    bm25: float = 0.0
    coverage: float = 0.0
    cosine: float | None = None

    def as_source(self) -> dict:
        return {"title": self.chunk.doc_title, "section": self.chunk.heading, "id": self.chunk.id}


@dataclass
class Retrieval:
    query: str
    hits: list[Hit] = field(default_factory=list)
    method: str = "bm25"  # "bm25" | "hybrid"
    app_question: bool = False

    @property
    def found(self) -> bool:
        return bool(self.hits)

    def context(self, budget: int = CONTEXT_CHAR_BUDGET) -> str:
        """The retrieved sections, numbered, for the LLM prompt."""
        out, used = [], 0
        for n, h in enumerate(self.hits, 1):
            block = f"[{n}] {h.chunk.label}\n{h.chunk.text}"
            if used and used + len(block) > budget:
                break
            out.append(block)
            used += len(block)
        return "\n\n".join(out)


class Retriever:
    def __init__(self, chunks: list[Chunk], embed_fn: EmbedFn | None = None, model: str = EMBED_MODEL):
        self.chunks = chunks
        self.bm25 = BM25([tokenize(c.search_text) for c in chunks])
        self.embed_fn = embed_fn
        self.model = model
        self.vectors: list[list[float]] | None = None
        self._lock = threading.Lock()
        self._retry_at = 0.0
        self.digest = hashlib.sha256(
            json.dumps([[c.id, c.embed_text] for c in chunks]).encode("utf-8")).hexdigest()[:16]

    # ---------- embeddings (lazy, cached on disk, never fatal)
    def _ensure_vectors(self) -> bool:
        if self.vectors is not None:
            return True
        if not self.embed_fn or time.monotonic() < self._retry_at:
            return False
        with self._lock:
            if self.vectors is not None:
                return True
            path = _cache_dir() / f"kb_{self.model}_{self.digest}.json"
            try:
                data = json.loads(path.read_text())
                if len(data) == len(self.chunks):
                    self.vectors = data
                    return True
            except (OSError, ValueError):
                pass
            try:
                vecs = []
                texts = [c.embed_text for c in self.chunks]
                for i in range(0, len(texts), 96):
                    vecs.extend(_norm(v) for v in self.embed_fn(texts[i:i + 96]))
                if len(vecs) != len(self.chunks):
                    raise ValueError("embedding count mismatch")
                self.vectors = vecs
            except Exception as exc:  # no key / network / quota: keyword search only, retry later
                print(f"Chat RAG: embeddings unavailable, using keyword search ({exc.__class__.__name__})")
                self._retry_at = time.monotonic() + 300
                return False
            try:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(self.vectors))
            except OSError:
                pass  # read-only disk: keep in memory only
            return True

    def _query_vector(self, query: str) -> list[float] | None:
        if not self._ensure_vectors():
            return None
        try:
            return _norm(self.embed_fn([query])[0])
        except Exception as exc:
            print(f"Chat RAG: query embedding failed ({exc.__class__.__name__})")
            return None

    # ---------- search
    def search(self, query: str, k: int = TOP_K) -> Retrieval:
        app_question = is_app_question(query)
        if _GENERAL_INTERVIEW_PREP.search(query or "") and not _EXPLICIT_APP_CONTEXT.search(query or ""):
            return Retrieval(query, [], "bm25", False)
        q = tokenize(query, expand=True)
        n = len(self.chunks)
        bm = [self.bm25.score(q, i) for i in range(n)]
        cov = [self.bm25.coverage(q, i) for i in range(n)]
        qv = self._query_vector(query) if q else None
        cos = [_dot(qv, v) for v in self.vectors] if qv is not None and self.vectors else None

        lex_rank = sorted(range(n), key=lambda i: -bm[i])
        fused = {i: 1 / (60 + r) for r, i in enumerate(lex_rank) if bm[i] > 0}
        if cos is not None:
            for r, i in enumerate(sorted(range(n), key=lambda i: -cos[i])):
                fused[i] = fused.get(i, 0.0) + 1 / (60 + r)

        def lexical(i: int) -> bool:
            return bm[i] >= MIN_BM25 and cov[i] >= MIN_COVERAGE

        def relevant(i: int) -> bool:
            if cos is None:
                return lexical(i)
            return cos[i] >= MIN_COSINE or (lexical(i) and cos[i] >= MIN_COSINE - 0.1)

        order = sorted(fused, key=lambda i: -fused[i])
        keep = [i for i in order if relevant(i)]
        # drop weak tail matches: keep sections close to the best one by meaning OR by keywords
        if keep:
            best_bm = max(bm[i] for i in keep)
            best_cos = max(cos[i] for i in keep) if cos is not None else None
            keep = [i for i in keep
                    if (lexical(i) and bm[i] >= best_bm * 0.5)
                    or (best_cos is not None and cos[i] >= best_cos - 0.12)]
        hits = [Hit(self.chunks[i], fused[i], bm[i], cov[i], cos[i] if cos is not None else None)
                for i in keep][:k]
        return Retrieval(query, hits, "hybrid" if cos is not None else "bm25", app_question)

    def search_conversation(self, user_messages: Iterable[str], k: int = TOP_K) -> Retrieval:
        """Search for the latest message. For a follow-up ("and how much does it cost?" after "What is Live
        Interview Guard?") the previous question is searched too and its best section is kept, so both topics
        reach the model. A complete new question - e.g. "Explain Python decorators" - is searched on its own."""
        msgs = [m.strip() for m in user_messages if m and m.strip()]
        if not msgs:
            return Retrieval("")
        last = msgs[-1]
        alone = self.search(last, k)
        if len(msgs) < 2 or not is_follow_up(last, has_own_hits=alone.found):
            return alone
        result = self.search(f"{msgs[-2][:300]} {last}", k)
        topic = self.search(msgs[-2], 1).hits
        ids = {h.chunk.id for h in result.hits}
        if topic and topic[0].chunk.id not in ids:
            result.hits = (result.hits[: k - 1] + topic)[:k]
        result.app_question = result.app_question or is_app_question(msgs[-2])
        return result


# ---------------------------------------------------------------- question processing
_APP_WORDS = re.compile(
    r"\b(ai ?interview(s|er)?|this (app|application|site|website|platform|tool|product)|your (app|application|site|"
    r"website|platform|tool|product|company|team|plans?)|ava|candidates?|recruiters?|interviewers?|dashboard|"
    r"assessments?|reports?|monitoring|proctor\w*|live ?(interview )?guard|plans?|pricing|prices?|cost|demo|"
    r"invit\w*|interview id|schedul\w*|transcripts?|analytics|gmail|modules?|lobby|follow[- ]?ups?|resume questions?|"
    r"compulsory|id (card|check|verification)|sign ?up|register|log ?in|contact|office|subscription|zoom|google meet|"
    r"microsoft teams|(create|set ?up|configure|schedule|start|join|take|resume|cancel|close|open) (an? |the |my |our )?"
    r"(ai )?(interview|assessment)s?)\b", re.I)

_FOLLOWUP = re.compile(
    r"^(and|also|what about|how about|then|so|ok(ay)?|why|can it|does it|is it|is that|how does that|what if)\b|"
    r"\b(it|its|that|this|they|them|those|these|there|same|more|else|another|example)\b", re.I)


_GENERAL_INTERVIEW_PREP = re.compile(
    r"\b(?:technical|job|coding|software|behavioral|behavioural|mock)\s+interview\b|"
    r"\binterview\s+(?:prep|preparation|tips|advice)\b|"
    r"\btell me about yourself\b",
    re.I,
)
_EXPLICIT_APP_CONTEXT = re.compile(
    r"\b(?:ai\s*interview(?:er)?|live\s*(?:interview\s*)?guard|interview id|"
    r"this (?:app|application|platform|product)|your (?:app|application|platform|product)|"
    r"our (?:app|application|platform|product)|proctoring|dashboard|hiring platform)\b",
    re.I,
)


def is_app_question(text: str) -> bool:
    value = text or ""
    if _GENERAL_INTERVIEW_PREP.search(value) and not _EXPLICIT_APP_CONTEXT.search(value):
        return False
    return bool(_APP_WORDS.search(value))


TECH_RE = re.compile(
    r"\b(python|java ?script|typescript|react|node(js)?|sql|database|api|algorithm|data structures?|machine learning|"
    r"deep learning|neural|data science|computer vision|nlp|llm|programming|coding|function|class|oop|django|"
    r"fastapi|flask|pandas|numpy|git|docker|system design|decorators?|recursion|closure|hooks?|big o)\b", re.I)


def is_technical(text: str) -> bool:
    return bool(TECH_RE.search(text or ""))


def is_follow_up(text: str, has_own_hits: bool = False) -> bool:
    """'and the price?', 'what about Teams?', 'give me an example' -> True.
    A complete question with its own topic ('Explain Python decorators', 'How are answers scored?') -> False."""
    words = (text or "").split()
    if len(words) > 14:
        return False
    if _FOLLOWUP.search(text):
        return True
    return len(words) <= 3 and not has_own_hits and not is_technical(text)


def build_query(user_messages: Iterable[str]) -> str:
    """Search query for the latest message (the previous question is added for a follow-up)."""
    msgs = [m.strip() for m in user_messages if m and m.strip()]
    if not msgs:
        return ""
    last = msgs[-1]
    if len(msgs) > 1 and is_follow_up(last):
        return f"{msgs[-2][:300]} {last}"
    return last


# ---------------------------------------------------------------- shared instance
_INSTANCE: Retriever | None = None
_INSTANCE_LOCK = threading.Lock()


def get_retriever(embed_fn: EmbedFn | None = None) -> Retriever:
    """One retriever per process. The embedding function is attached when it becomes available."""
    global _INSTANCE
    with _INSTANCE_LOCK:
        if _INSTANCE is None:
            _INSTANCE = Retriever(load_chunks(), embed_fn)
        elif embed_fn is not None and _INSTANCE.embed_fn is None:
            _INSTANCE.embed_fn = embed_fn
        return _INSTANCE


def reset() -> None:
    """Forget the loaded knowledge base (tests / after editing files)."""
    global _INSTANCE
    with _INSTANCE_LOCK:
        _INSTANCE = None


if __name__ == "__main__":  # python -m app.contact.rag "question"
    import sys

    question = " ".join(sys.argv[1:]) or "How do I invite a candidate?"
    embed = None
    if os.getenv("OPENAI_API_KEY"):
        from app.contact.chat import openai_embed as embed  # noqa: F811
    r = Retriever(load_chunks(), embed).search(question)
    print(f"query: {r.query!r}  method={r.method}  app_question={r.app_question}  sections={len(r.hits)}")
    for h in r.hits:
        cos = f"{h.cosine:.3f}" if h.cosine is not None else "-"
        print(f"  {h.chunk.label:<70} bm25={h.bm25:5.2f} cov={h.coverage:.2f} cos={cos}")
