"""Fast answer -> next step: no slow AI scoring in the foreground."""

from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.models.answer import Answer
from app.models.feedback import Feedback
from app.models.interview_configuration import InterviewConfiguration
from app.models.question import Question
from app.models.session import InterviewSession
from app.schemas.answer import AnswerCreate
from app.services import answer_service, background_evaluation
from app.services.interruption_service import build_interview_guard_decision


class FakeQuery:
    def __init__(self, value):
        self.value = value

    def filter(self, *_conditions):
        return self

    def populate_existing(self):
        return self

    def with_for_update(self):
        return self

    def first(self):
        return self.value


class FakeDatabase:
    def __init__(self, values):
        self.values = values
        self.added = []
        self.commits = 0
        self.rollbacks = 0

    def query(self, model):
        value = self.values.get(model)
        if isinstance(value, list):
            # successive lookups (e.g. main question, then follow-up)
            value = value.pop(0) if value else None
        return FakeQuery(value)

    def add(self, value):
        if getattr(value, "id", None) is None and not isinstance(
            value, SimpleNamespace
        ):
            value.id = uuid4()
        self.added.append(value)

    def flush(self):
        for value in self.added:
            if getattr(value, "id", None) is None:
                value.id = uuid4()

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1


@pytest.fixture
def interview(monkeypatch):
    session_id = uuid4()
    interview_id = uuid4()
    session = SimpleNamespace(
        id=session_id,
        status="in_progress",
        current_question=1,
        interview_id=interview_id,
        ended_at=None,
    )
    question = SimpleNamespace(
        id=uuid4(),
        session_id=session_id,
        parent_question_id=None,
        question_order=1,
        question="How do you handle missing values?",
        type="technical",
        category="technical",
        difficulty="medium",
    )
    configuration = SimpleNamespace(
        interview_id=interview_id,
        difficulty="medium",
        knowledge_expectation="intermediate",
    )
    db = FakeDatabase(
        {
            InterviewSession: session,
            # 1st lookup: the answered question, 2nd: no follow-up yet
            Question: [question, None],
            Answer: None,
            InterviewConfiguration: configuration,
        }
    )
    scheduled = {"evaluations": [], "reports": []}

    monkeypatch.setattr(answer_service, "FAST_NEXT_QUESTION_ENABLED", True)
    monkeypatch.setattr(answer_service, "get_follow_up_count", lambda **_: 0)
    monkeypatch.setattr(answer_service, "max_follow_ups", lambda _c: 1)
    monkeypatch.setattr(
        answer_service,
        "evaluate_answer",
        lambda **_: pytest.fail("slow AI evaluation must not run"),
    )
    monkeypatch.setattr(
        answer_service,
        "schedule_answer_evaluation",
        lambda session_id, answer_id, request_id=None: scheduled[
            "evaluations"
        ].append(answer_id),
    )
    monkeypatch.setattr(
        answer_service,
        "schedule_report_generation",
        lambda session_id: scheduled["reports"].append(session_id),
    )
    return SimpleNamespace(
        db=db,
        session=session,
        question=question,
        scheduled=scheduled,
        answer_data=AnswerCreate(
            session_id=session_id,
            question_id=question.id,
            answer_text="I check the pattern and impute with the median.",
        ),
    )


def _no_follow_up(monkeypatch):
    monkeypatch.setattr(answer_service, "get_follow_up_slots", lambda **_: [])


def _follow_up_due(monkeypatch):
    monkeypatch.setattr(answer_service, "get_follow_up_slots", lambda **_: [1])


def test_guard_decision_does_not_save(monkeypatch, interview):
    _no_follow_up(monkeypatch)
    decision = build_interview_guard_decision("REPEAT_REQUEST", "")
    monkeypatch.setattr(answer_service, "quick_guard", lambda *a, **k: decision)

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result is decision
    assert interview.db.added == []
    assert interview.db.commits == 0
    assert interview.scheduled["evaluations"] == []


def test_next_question_returned_without_waiting(monkeypatch, interview):
    _no_follow_up(monkeypatch)
    next_question = SimpleNamespace(
        id=uuid4(),
        question="Explain overfitting.",
        category="technical",
        difficulty="medium",
        type="technical",
        question_order=2,
        parent_question_id=None,
    )
    monkeypatch.setattr(answer_service, "quick_guard", lambda *a, **k: None)
    monkeypatch.setattr(
        answer_service, "move_to_next_question", lambda **_: next_question
    )

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result.next_action == "next_question"
    assert result.next_question.id == next_question.id
    assert len(interview.scheduled["evaluations"]) == 1
    assert interview.scheduled["reports"] == []


def test_follow_up_written_in_one_short_call(monkeypatch, interview):
    _follow_up_due(monkeypatch)
    monkeypatch.setattr(
        answer_service,
        "quick_guard_with_follow_up",
        lambda *a, **k: (None, "Why the median and not the mean?"),
    )
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_: pytest.fail("must wait for the follow-up"),
    )

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result.next_action == "ask_follow_up_confirmation"
    assert result.follow_up_required is True
    assert result.follow_up_question == "Why the median and not the mean?"
    assert result.follow_up_question_id is not None
    feedback = [v for v in interview.db.added if isinstance(v, Feedback)]
    assert len(feedback) == 1
    assert feedback[0].follow_up_required is True
    assert feedback[0].feedback_text == background_evaluation.PENDING_FEEDBACK_TEXT
    follow_ups = [v for v in interview.db.added if isinstance(v, Question)]
    assert follow_ups[0].parent_question_id == interview.question.id
    assert len(interview.scheduled["evaluations"]) == 1


def test_follow_up_timeout_moves_on(monkeypatch, interview):
    _follow_up_due(monkeypatch)
    monkeypatch.setattr(
        answer_service,
        "quick_guard_with_follow_up",
        lambda *a, **k: (None, None),
    )
    next_question = SimpleNamespace(
        id=uuid4(),
        question="Explain overfitting.",
        category="technical",
        difficulty="medium",
        type="technical",
        question_order=2,
        parent_question_id=None,
    )
    monkeypatch.setattr(
        answer_service, "move_to_next_question", lambda **_: next_question
    )

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result.next_action == "next_question"
    assert not [v for v in interview.db.added if isinstance(v, Feedback)]


def test_last_question_completes_and_builds_report_in_background(
    monkeypatch, interview
):
    _no_follow_up(monkeypatch)
    monkeypatch.setattr(answer_service, "quick_guard", lambda *a, **k: None)
    monkeypatch.setattr(answer_service, "move_to_next_question", lambda **_: None)

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result.next_action == "complete"
    assert interview.session.status == "completed"
    assert interview.session.ended_at is not None
    assert interview.scheduled["reports"] == [interview.answer_data.session_id]
    assert len(interview.scheduled["evaluations"]) == 1


def test_clean_follow_up_keeps_one_question():
    clean = background_evaluation._clean_follow_up
    assert clean("1. Why median? And when mean?") == "Why median?"
    assert clean("Tell me more about that") == "Tell me more about that?"
    assert clean("") is None
    assert clean("Why?") is None


def test_guard_never_rejects_a_real_answer():
    safety = background_evaluation._apply_guard_safety
    long_answer = (
        "so basically I would use group by on the customer table and then "
        "join it with orders to get the totals"
    )
    for category in ("UNCLEAR", "UNRELATED", "TECHNICAL_QUERY", "CLARIFICATION"):
        decision = build_interview_guard_decision(
            category, "It asks about grouping." if category == "CLARIFICATION" else ""
        )
        assert safety(decision, long_answer, "t") is None


def test_guard_still_handles_short_requests():
    safety = background_evaluation._apply_guard_safety
    repeat = build_interview_guard_decision("REPEAT_REQUEST", "")
    assert safety(repeat, "can you repeat the question please", "t") is repeat
    unclear = build_interview_guard_decision("UNCLEAR", "")
    assert safety(unclear, "uh the", "t") is unclear
    assert safety(None, "anything", "t") is None
