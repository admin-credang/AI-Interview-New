import time
import os
from types import SimpleNamespace
from threading import RLock
from typing import Any
from uuid import UUID
from sqlalchemy.orm import Session

SESSION_DB_CACHE = os.getenv("SESSION_DB_CACHE", "1").strip().lower() not in {
    "0",
    "false",
    "off",
    "no",
}
CACHE_TTL_SECONDS = 4 * 60 * 60

_lock = RLock()
_cache: dict[str, tuple[float, Any]] = {}


def _can_cache_db(db) -> bool:
    return db is None or isinstance(db, Session)


def _key(namespace: str, identifier: object) -> str:
    return f"{namespace}:{identifier}"


def _get(namespace: str, identifier: object):
    key = _key(namespace, identifier)
    with _lock:
        item = _cache.get(key)
        if item is None:
            return None
        expires_at, value = item
        if expires_at <= time.monotonic():
            _cache.pop(key, None)
            return None
        return value


def _set(namespace: str, identifier: object, value: Any) -> None:
    if not SESSION_DB_CACHE:
        return
    with _lock:
        _cache[_key(namespace, identifier)] = (
            time.monotonic() + CACHE_TTL_SECONDS,
            value,
        )


def invalidate_session(session_id: object) -> None:
    session_id = str(session_id)
    with _lock:
        for key in list(_cache):
            if (
                key.startswith(f"session:{session_id}")
                or key.startswith(f"ordered_questions:{session_id}")
                or key.startswith(f"auth:")
            ):
                _cache.pop(key, None)


def invalidate_interview(interview_id: object) -> None:
    interview_id = str(interview_id)
    with _lock:
        for key in list(_cache):
            if key.startswith(f"interview:{interview_id}") or key.startswith(
                f"configuration:{interview_id}"
            ) or key.startswith(f"auth:{interview_id}:"):
                _cache.pop(key, None)


def get_cached_interview_configuration(db, interview_id: object):
    if not SESSION_DB_CACHE or not _can_cache_db(db):
        return None
    cached = _get("configuration", str(interview_id))
    if cached is not None:
        return cached

    from app.models.interview import Interview
    from app.models.interview_configuration import InterviewConfiguration

    try:
        row = (
            db.query(Interview, InterviewConfiguration)
            .outerjoin(
                InterviewConfiguration,
                InterviewConfiguration.interview_id == Interview.id,
            )
            .filter(Interview.id == interview_id)
            .first()
        )
    except (AttributeError, TypeError):
        return None
    if row is not None:
        interview, configuration = row
        interview_snapshot = SimpleNamespace(
            id=getattr(interview, "id", interview_id),
            created_by=getattr(interview, "created_by", None),
            interview_id=getattr(interview, "id", interview_id),
        )
        configuration_snapshot = SimpleNamespace(
            id=getattr(configuration, "id", None),
            interview_id=getattr(
                configuration,
                "interview_id",
                interview_id,
            ),
            difficulty=getattr(configuration, "difficulty", "medium"),
            knowledge_expectation=getattr(
                configuration,
                "knowledge_expectation",
                "intermediate",
            ),
            extra_config=dict(getattr(configuration, "extra_config", None) or {}),
        )
        value = (interview_snapshot, configuration_snapshot)
        _set("configuration", str(interview_id), value)
        return value
    return None


def get_cached_configuration(db, interview_id: object):
    row = get_cached_interview_configuration(db, interview_id)
    return row[1] if row is not None else None


def get_cached_session_metadata(db, session_id: object):
    if not SESSION_DB_CACHE or not _can_cache_db(db):
        return None
    cached = _get("session", str(session_id))
    if cached is not None:
        return cached

    from app.models.session import InterviewSession

    session = (
        db.query(InterviewSession)
        .filter(InterviewSession.id == session_id)
        .first()
    )
    if session is None:
        return None
    value = {
        "interview_id": session.interview_id,
        "candidate_id": session.candidate_id,
    }
    _set("session", str(session_id), value)
    return value


def get_cached_ordered_questions(db, session_id: object):
    if not SESSION_DB_CACHE or not _can_cache_db(db):
        return None
    cached = _get("ordered_questions", str(session_id))
    if cached is not None:
        return cached

    from app.models.question import Question

    try:
        query = db.query(Question).filter(
            Question.session_id == session_id,
            Question.parent_question_id.is_(None),
        )
        questions = query.all()
    except (AttributeError, TypeError):
        return None
    questions = [
        SimpleNamespace(
            id=getattr(question, "id", None),
            session_id=getattr(question, "session_id", session_id),
            parent_question_id=getattr(
                question,
                "parent_question_id",
                None,
            ),
            question_order=getattr(question, "question_order", 0),
            question=getattr(question, "question", ""),
            type=getattr(question, "type", "technical"),
            category=getattr(question, "category", "technical"),
            difficulty=getattr(question, "difficulty", "medium"),
            created_at=getattr(question, "created_at", None),
        )
        for question in questions
    ]
    questions = sorted(
        questions,
        key=lambda question: int(question.question_order),
    )
    _set("ordered_questions", str(session_id), questions)
    return questions


def get_cached_question(db, session_id: object, question_id: object):
    questions = get_cached_ordered_questions(db, session_id)
    if questions is not None:
        for question in questions:
            if str(question.id) == str(question_id):
                return question
    return None


def get_cached_auth(db, interview_id: object, user_id: object, configuration):
    if not SESSION_DB_CACHE:
        return None
    return _get("auth", f"{interview_id}:{user_id}")


def set_cached_auth(interview_id: object, user_id: object, allowed: bool) -> None:
    _set("auth", f"{interview_id}:{user_id}", allowed)
