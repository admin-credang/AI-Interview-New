"""
AI ANSWER JUDGE  (optional, interviewer-only)
=============================================

Asks the OpenAI model the platform already uses (OPENAI_API_KEY) to read
ALL answers of one interview together and say, per answer, how likely
the candidate recited an AI-written (ChatGPT) / copied text instead of
speaking in their own words.

Reading the answers together is the point: a model notices what rules
cannot - a candidate who speaks broken, spoken English in most answers
and suddenly gives a perfect textbook paragraph.

* Results are cached per answer text (SessionReview.ai_text_check), so
  each answer is judged once; later report views cost nothing.
* Turn off with AI_TEXT_JUDGE=0. Model: AI_TEXT_JUDGE_MODEL
  (default gpt-4o-mini).
* Any error -> nothing is returned and the rule-based check is used.

An indicator for the interviewer, never proof.
"""

from __future__ import annotations

import json
import logging
import os

from app.services.human_ai_service import judge_key

logger = logging.getLogger(__name__)

MODEL = os.getenv("AI_TEXT_JUDGE_MODEL", "gpt-4o-mini")
MAX_ANSWER_CHARS = 1500
MAX_ANSWERS = 30

_PROMPT = """You review a job interview for a hiring team. The candidate SPOKE the answers; the text is an automatic speech-to-text transcript (often Indian English), so spelling mistakes, missing punctuation and odd words from the transcription are NORMAL and are NOT a sign of AI.

For EACH answer, estimate the probability (0-100) that the candidate was reading out / reciting an AI-written (ChatGPT) or copied text instead of answering in their own words.

Strong signs of AI / read text:
- polished textbook definitions and encyclopedia-style sentences ("X is a ... that ...", lists of techniques, "such as", "which allows")
- template answers (STAR stories with no real detail, "XYZ Corp", "One challenge I faced was ... As a result ...")
- generic advice when the question asked about the candidate's own experience
- an answer whose English is MUCH more fluent and formal than the candidate's other answers (style jump)
- resume cliches ("attention to detail", "passionate about", "drive business value")

Signs of own words:
- spoken style: fillers, restarts, repeated words, "so", "like", "actually"
- concrete personal details (their project, numbers, names of tools they used, problems they hit)
- the same English level and style as the candidate's other answers
- short or partly wrong answers in their own phrasing

NOT signs of AI (give 0-20):
- a poor, vague, unclear, off-topic or wrong answer - bad quality is NOT AI
- broken or non-native English, odd grammar, words mixed up by the transcription
- "I don't know" / skipped answers
- the candidate reading the QUESTION aloud before answering

IMPORTANT - a ChatGPT answer READ ALOUD and badly transcribed is still AI: if, under the transcription errors, the answer follows a ChatGPT skeleton (covers every part of the question in order, textbook phrases like "which means", "such as", "in descending order", "step by step", "real-world examples", "produce the same output", "become more confident") and has no fillers or restarts, while the candidate's own intro is plain and hesitant, give 70 or more. Judge the vocabulary and structure UNDER the recognition errors, not the errors themselves.

Be sensitive to real AI text: if an answer is fluent and reads like ChatGPT (even with a few transcription errors), give 70 or more, even if it is short.

Answer ONLY with JSON: {"answers": [{"id": "<id>", "ai_probability": <0-100>, "reason": "<one short sentence>"}]}"""


def enabled() -> bool:
    return (
        bool(os.getenv("OPENAI_API_KEY"))
        and os.getenv("AI_TEXT_JUDGE", "1").strip().lower() not in {"0", "false", "off", "no"}
    )


def _call(items: list[dict]) -> dict:
    from app.services.evaluation_service import client

    payload = [
        {
            "id": it["key"],
            "question": str(it.get("q") or "")[:400],
            "answer": str(it.get("text") or "")[:MAX_ANSWER_CHARS],
        }
        for it in items
    ]
    response = client.chat.completions.create(
        model=MODEL,
        temperature=0,
        response_format={"type": "json_object"},
        max_tokens=1200,
        messages=[
            {"role": "system", "content": _PROMPT},
            {"role": "user", "content": json.dumps({"answers": payload}, ensure_ascii=False)},
        ],
    )
    data = json.loads(response.choices[0].message.content or "{}")
    out = {}
    for row in data.get("answers") or []:
        try:
            prob = max(0, min(100, int(round(float(row.get("ai_probability"))))))
        except (TypeError, ValueError):
            continue
        out[str(row.get("id"))] = {
            "ai": prob,
            "why": str(row.get("reason") or "")[:200],
        }
    return out


def judge_answers(answers: list[dict], cached: dict | None = None) -> tuple[dict, bool]:
    """
    answers: [{"question": n, "text": ..., "q": asked}]
    cached:  previous results {key: {ai, why}}
    -> (results for these answers, changed?)

    When some answers are not judged yet, ALL answers are sent together
    (so style jumps between answers are visible) and every result is
    cached. When all are cached, nothing is sent.
    """

    cached = dict(cached or {})
    items = []
    for a in answers[:MAX_ANSWERS]:
        text = " ".join(str(a.get("text") or "").split())
        if len(text.split()) < 5:
            continue
        items.append({**a, "text": text, "key": judge_key(a.get("question"), text)})

    missing = [it for it in items if it["key"] not in cached]
    if not missing or not enabled():
        return {it["key"]: cached[it["key"]] for it in items if it["key"] in cached}, False

    try:
        # judge ALL answers together (context), store every result
        fresh = _call(items)
    except Exception as exc:  # network, quota, bad JSON ...
        logger.warning("AI answer judge skipped: %s", exc)
        return {it["key"]: cached[it["key"]] for it in items if it["key"] in cached}, False

    cached.update({k: v for k, v in fresh.items() if k in {it["key"] for it in items}})
    return {it["key"]: cached[it["key"]] for it in items if it["key"] in cached}, True


def for_review(db, review, answers: list[dict]) -> dict:
    """Judge (with caching on the SessionReview row) and return results."""

    cached = (getattr(review, "ai_text_check", None) or {}) if review is not None else {}
    results, changed = judge_answers(answers, cached)
    if changed and review is not None:
        try:
            merged = dict(cached)
            merged.update(results)
            review.ai_text_check = merged
            db.commit()
        except Exception as exc:
            db.rollback()
            logger.warning("AI answer judge cache not saved: %s", exc)
    return results
