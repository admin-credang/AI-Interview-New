from app.services.session_db_cache import (
    invalidate_interview,
    invalidate_session,
    get_cached_auth,
    get_cached_ordered_questions,
    set_cached_auth,
)
from types import SimpleNamespace
import app.services.session_db_cache as session_db_cache


def test_session_db_auth_cache_is_invalidated_on_write():
    interview_id = "interview-cache"
    user_id = "candidate-cache"
    set_cached_auth(interview_id, user_id, True)

    assert get_cached_auth(None, interview_id, user_id, None) is True
    invalidate_session("session-cache")
    # Session write invalidates auth entries conservatively.
    assert get_cached_auth(None, interview_id, user_id, None) is None

    invalidate_interview(interview_id)
    assert get_cached_auth(None, interview_id, user_id, None) is None


def test_ordered_question_cache_returns_detached_snapshots(monkeypatch):
    session_id = "session-snapshot"
    question = SimpleNamespace(
        id="question-1",
        session_id=session_id,
        parent_question_id=None,
        question_order=1,
        question="How does caching work?",
        type="technical",
        category="technical",
        difficulty="medium",
        created_at=None,
    )

    class Query:
        def filter(self, *_args):
            return self

        def all(self):
            return [question]

    class Database:
        def query(self, model):
            return Query()

    monkeypatch.setattr(session_db_cache, "_can_cache_db", lambda db: True)
    first = get_cached_ordered_questions(Database(), session_id)
    second = get_cached_ordered_questions(Database(), session_id)

    assert first is not None
    assert first[0].id == "question-1"
    assert second is first
    assert not hasattr(first[0], "_sa_instance_state")
