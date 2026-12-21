"""Fast answer -> next step: no slow AI scoring in the foreground."""

from types import SimpleNamespace
from threading import Event, get_ident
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


@pytest.mark.parametrize("with_follow_up", [False, True])
def test_fast_guard_errors_return_distinct_failure_signal(
    monkeypatch, with_follow_up
):
    timing = {}

    class FakeResponses:
        def create(self, **kwargs):
            expected_timeout = (
                background_evaluation.FAST_FOLLOW_UP_TIMEOUT_S
                if with_follow_up
                else background_evaluation.FAST_GUARD_TIMEOUT_S
            )
            assert kwargs["timeout"] == expected_timeout
            raise TimeoutError("simulated provider timeout")

    class FakeClient:
        responses = FakeResponses()

        def with_options(self, **_kwargs):
            return self

    monkeypatch.setattr(
        "app.services.evaluation_service.client",
        FakeClient(),
    )
    if with_follow_up:
        result = background_evaluation.quick_guard_with_follow_up(
            "How do you handle missing values?",
            "I would use median imputation.",
            request_id="guard-failure-test",
            timing=timing,
        )
        failure = result[0]
    else:
        failure = background_evaluation.quick_guard(
            "How do you handle missing values?",
            "I would use median imputation.",
            request_id="guard-failure-test",
            timing=timing,
        )

    assert isinstance(failure, background_evaluation.FastGuardFailure)
    assert failure.reason == "TimeoutError: simulated provider timeout"
    assert timing["guard_result"] == (
        "FastGuardFailure:TimeoutError: simulated provider timeout"
    )
    assert timing["guard_call_ms"] >= 0
    assert timing["path"] == (
        "guard_follow_up" if with_follow_up else "guard_only"
    )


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


def test_implausible_transcript_returns_unclear_without_saving(
    monkeypatch, interview
):
    _no_follow_up(monkeypatch)
    interview.answer_data.answer_text = " ".join(
        f"word{index}" for index in range(105)
    )
    interview.answer_data.speech_ms = 1300
    from app.services.interruption_service import UNCLEAR_GUARD_RESPONSE

    monkeypatch.setattr(
        answer_service,
        "quick_guard",
        lambda *_args, **_kwargs: pytest.fail(
            "implausible transcripts must not reach the Guard"
        ),
    )

    result = answer_service.process_answer(
        db=interview.db,
        answer_data=interview.answer_data,
        transcript_source="server_stt",
    )

    assert result.category == "UNCLEAR"
    assert result.response == UNCLEAR_GUARD_RESPONSE
    assert interview.db.added == []
    assert interview.db.commits == 0
    assert interview.scheduled["evaluations"] == []


def test_guard_receives_current_follow_up_question(monkeypatch, interview):
    parent_question_id = uuid4()
    interview.question.parent_question_id = parent_question_id
    interview.question.question = "What tradeoff does this follow-up ask about?"
    parent_question = SimpleNamespace(
        id=parent_question_id,
        session_id=interview.session.id,
        question_order=interview.question.question_order,
    )
    interview.db.values[Question] = [interview.question, parent_question]
    interview.db.values[Answer] = [
        SimpleNamespace(id=uuid4()),
        None,
    ]
    seen_questions = []
    decision = build_interview_guard_decision("REPEAT_REQUEST", "")

    def record_guard_question(question, *_args, **_kwargs):
        seen_questions.append(question)
        return decision

    monkeypatch.setattr(answer_service, "quick_guard", record_guard_question)

    result = answer_service.process_answer(
        db=interview.db,
        answer_data=interview.answer_data,
    )

    assert result is decision
    assert seen_questions == [
        "What tradeoff does this follow-up ask about?"
    ]


def test_next_question_read_overlaps_successful_fast_guard(monkeypatch, interview):
    _no_follow_up(monkeypatch)
    guard_started = Event()
    database_read_started = Event()
    next_question = SimpleNamespace(
        id=uuid4(),
        question_order=2,
        parent_question_id=None,
        question="What would you do next?",
        category="technical",
        difficulty="medium",
        type="technical",
    )
    progression_arguments = []

    def fast_guard(*_args, **_kwargs):
        guard_started.set()
        assert database_read_started.wait(timeout=2)
        return None

    def prefetch_next_question(**_kwargs):
        assert guard_started.wait(timeout=2)
        database_read_started.set()
        return next_question

    def move_next_question(**kwargs):
        progression_arguments.append(kwargs)
        return next_question

    monkeypatch.setattr(answer_service, "quick_guard", fast_guard)
    monkeypatch.setattr(
        answer_service,
        "find_next_main_question",
        prefetch_next_question,
    )
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        move_next_question,
    )

    result = answer_service.process_answer(
        db=interview.db,
        answer_data=interview.answer_data,
    )

    assert result.next_question.id == next_question.id
    assert len(progression_arguments) == 1
    assert progression_arguments[0]["preloaded_next_question"] is next_question
    assert progression_arguments[0]["next_question_preloaded"] is True
    assert interview.scheduled["evaluations"]


def test_parallel_guard_database_reads_flag_off_keeps_serial_path(
    monkeypatch, interview
):
    _no_follow_up(monkeypatch)
    caller_thread = get_ident()
    guard_threads = []
    next_question = SimpleNamespace(
        id=uuid4(),
        question="What would you do next?",
        category="technical",
        difficulty="medium",
        type="technical",
        question_order=2,
        parent_question_id=None,
    )

    monkeypatch.setattr(answer_service, "PARALLEL_GUARD_DB_READS", False)
    monkeypatch.setattr(
        answer_service,
        "quick_guard",
        lambda *_args, **_kwargs: guard_threads.append(
            get_ident()
        ),
    )
    monkeypatch.setattr(
        answer_service,
        "find_next_main_question",
        lambda **_kwargs: pytest.fail("disabled prefetch must not run"),
    )
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_kwargs: next_question,
    )

    result = answer_service.process_answer(
        db=interview.db,
        answer_data=interview.answer_data,
    )

    assert result.next_question.question == next_question.question
    assert guard_threads == [caller_thread]


def test_single_guard_failure_uses_sync_fallback_and_keeps_question(
    monkeypatch, interview
):
    _no_follow_up(monkeypatch)
    failure = background_evaluation.FastGuardFailure("TimeoutError")
    decision = build_interview_guard_decision("UNCLEAR", "")
    fallback_calls = []

    def sync_fallback(**kwargs):
        fallback_calls.append(kwargs)
        return decision

    monkeypatch.setattr(
        answer_service, "quick_guard", lambda *a, **k: failure
    )
    monkeypatch.setattr(answer_service, "evaluate_answer", sync_fallback)
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_: pytest.fail("UNCLEAR must keep the current question"),
    )

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result is decision
    assert len(fallback_calls) == 1
    assert 0 < fallback_calls[0]["foreground_timeout"] <= 100
    assert not any(isinstance(value, Answer) for value in interview.db.added)
    assert interview.db.commits == 0
    assert interview.scheduled["evaluations"] == []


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


def test_follow_up_guard_failure_uses_sync_fallback_and_keeps_question(
    monkeypatch, interview
):
    _follow_up_due(monkeypatch)
    failure = background_evaluation.FastGuardFailure("TimeoutError")
    decision = build_interview_guard_decision("UNCLEAR", "")
    fallback_calls = []

    def sync_fallback(**kwargs):
        fallback_calls.append(kwargs)
        return decision

    monkeypatch.setattr(
        answer_service,
        "quick_guard_with_follow_up",
        lambda *a, **k: (failure, None),
    )
    monkeypatch.setattr(answer_service, "evaluate_answer", sync_fallback)
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_: pytest.fail("UNCLEAR must keep the current question"),
    )

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result is decision
    assert len(fallback_calls) == 1
    assert 0 < fallback_calls[0]["foreground_timeout"] <= 100
    assert not any(isinstance(value, Answer) for value in interview.db.added)
    assert interview.db.commits == 0
    assert interview.scheduled["evaluations"] == []


@pytest.mark.parametrize("failure_form", ["single", "combined"])
@pytest.mark.parametrize("fallback_category", ["ANSWER", "UNCLEAR", "UNRELATED"])
def test_fast_guard_failure_falls_back_and_only_answer_progresses(
    monkeypatch,
    interview,
    failure_form,
    fallback_category,
):
    failure = background_evaluation.FastGuardFailure("TimeoutError")
    if failure_form == "single":
        _no_follow_up(monkeypatch)
        monkeypatch.setattr(
            answer_service, "quick_guard", lambda *a, **k: failure
        )
    else:
        _follow_up_due(monkeypatch)
        monkeypatch.setattr(
            answer_service,
            "quick_guard_with_follow_up",
            lambda *a, **k: (failure, None),
        )

    fallback_calls = []
    next_question = SimpleNamespace(
        id=uuid4(),
        question="Explain overfitting.",
        category="technical",
        difficulty="medium",
        type="technical",
        question_order=2,
        parent_question_id=None,
    )
    progression_calls = []
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_: progression_calls.append(True) or next_question,
    )
    if fallback_category == "ANSWER":
        fallback_result = {
            "relevance": 75,
            "accuracy": 75,
            "technical_knowledge": 75,
            "completeness": 75,
            "communication": 75,
            "overall_score": 75,
            "feedback_text": "Clear response.",
            "follow_up_required": False,
            "follow_up_question": None,
        }
    else:
        fallback_result = build_interview_guard_decision(
            fallback_category, ""
        )

    def sync_fallback(**kwargs):
        fallback_calls.append(kwargs)
        return fallback_result

    monkeypatch.setattr(answer_service, "evaluate_answer", sync_fallback)

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert len(fallback_calls) == 1
    assert 0 < fallback_calls[0]["foreground_timeout"] <= 100
    if fallback_category == "ANSWER":
        assert result.next_action == "next_question"
        assert result.next_question.id == next_question.id
        assert progression_calls == [True]
        assert sum(isinstance(value, Answer) for value in interview.db.added) == 1
    else:
        assert result is fallback_result
        assert progression_calls == []
        assert not any(isinstance(value, Answer) for value in interview.db.added)

    assert interview.session.status == "in_progress"


def test_single_guard_none_still_means_valid_answer(monkeypatch, interview):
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


def test_real_fast_guard_success_does_not_invoke_sync_fallback(
    monkeypatch, interview, caplog
):
    _no_follow_up(monkeypatch)
    caplog.set_level("INFO")
    output_text = '{"category":"ANSWER","response":""}'
    next_question = SimpleNamespace(
        id=uuid4(),
        question="Explain overfitting.",
        category="technical",
        difficulty="medium",
        type="technical",
        question_order=2,
        parent_question_id=None,
    )

    class FakeResponses:
        def create(self, **_kwargs):
            return SimpleNamespace(
                output_text=output_text,
                usage=SimpleNamespace(input_tokens=12, output_tokens=7),
            )

    class FakeClient:
        responses = FakeResponses()

        def with_options(self, **_kwargs):
            return self

    monkeypatch.setattr(
        "app.services.evaluation_service.client",
        FakeClient(),
    )
    monkeypatch.setattr(
        "app.services.evaluation_service.log_openai_call_usage",
        lambda **_kwargs: None,
    )
    monkeypatch.setattr(
        answer_service,
        "quick_guard",
        background_evaluation.quick_guard,
    )
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_: next_question,
    )

    result = answer_service.process_answer(
        db=interview.db,
        answer_data=interview.answer_data,
        transcript_source="speculative",
    )

    assert result.next_action == "next_question"
    assert result.next_question.id == next_question.id
    assert interview.scheduled["evaluations"]
    assert "[BARGEIN] backend-timing request_id=" in caplog.text
    assert "guard_input_tokens=12 guard_output_tokens=7" in caplog.text
    assert f"guard_output_chars={len(output_text)}" in caplog.text
    assert "guard_result=success fallback_ms=none" in caplog.text
    assert "overhead_ms=" in caplog.text
    assert "path=guard_only" in caplog.text
    assert '[BARGEIN] answer-check request_id=' in caplog.text
    assert 'question_text="How do you handle missing values?"' in caplog.text
    assert "transcript_source=speculative" in caplog.text
    assert 'transcript="I check the pattern and impute with the median."' in caplog.text
    assert "words=9" in caplog.text


def test_combined_guard_records_output_length_and_path(monkeypatch):
    output_text = (
        '{"category":"ANSWER","response":"",'
        '"follow_up_question":"Why choose the median?"}'
    )
    timing = {}

    class FakeResponses:
        def create(self, **_kwargs):
            return SimpleNamespace(
                output_text=output_text,
                usage=SimpleNamespace(input_tokens=15, output_tokens=11),
            )

    class FakeClient:
        responses = FakeResponses()

        def with_options(self, **_kwargs):
            return self

    monkeypatch.setattr(
        "app.services.evaluation_service.client",
        FakeClient(),
    )
    monkeypatch.setattr(
        "app.services.evaluation_service.log_openai_call_usage",
        lambda **_kwargs: None,
    )

    decision, follow_up = background_evaluation.quick_guard_with_follow_up(
        "How do you handle missing values?",
        "I use median imputation.",
        request_id="combined-guard-timing-test",
        timing=timing,
    )

    assert decision is None
    assert follow_up == "Why choose the median?"
    assert timing["guard_model"]
    assert timing["guard_call_ms"] >= 0
    assert timing["guard_input_tokens"] == 15
    assert timing["guard_output_tokens"] == 11
    assert timing["guard_output_chars"] == len(output_text)
    assert timing["guard_result"] == "success"
    assert timing["path"] == "guard_follow_up"


def test_guard_failure_does_not_complete_last_question(
    monkeypatch, interview
):
    _no_follow_up(monkeypatch)
    failure = background_evaluation.FastGuardFailure("TimeoutError")
    decision = build_interview_guard_decision("UNCLEAR", "")
    fallback_calls = []
    monkeypatch.setattr(
        answer_service, "quick_guard", lambda *a, **k: failure
    )

    def sync_fallback(**kwargs):
        fallback_calls.append(kwargs)
        return decision

    monkeypatch.setattr(answer_service, "evaluate_answer", sync_fallback)
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **_: pytest.fail("UNCLEAR must not complete the interview"),
    )

    result = answer_service.process_answer(
        db=interview.db, answer_data=interview.answer_data
    )

    assert result is decision
    assert len(fallback_calls) == 1
    assert not any(isinstance(value, Answer) for value in interview.db.added)
    assert interview.session.status == "in_progress"
    assert interview.session.ended_at is None
    assert interview.scheduled["reports"] == []
    assert interview.scheduled["evaluations"] == []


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


def test_local_skip_patterns_cover_whole_skip_statements():
    from app.services.evaluation_service import is_skip_answer

    skip_answers = (
        "I don't know",
        "I do not know",
        "I don't know this answer",
        "I don't know the answer",
        "no idea",
        "skip",
        "skip this question",
        "skip that question",
        "can you skip",
        "let's skip",
        "next question",
        "pass",
        "I don't know this answer, so skip that question",
        "I do not know the answer. Can you skip that question?",
    )
    for text in skip_answers:
        assert is_skip_answer(text), text


def test_local_skip_detection_does_not_flag_real_answer_containing_dont_know():
    from app.services.evaluation_service import is_skip_answer

    answer = (
        "I don't know the exact number, but I would use caching and "
        "an index to improve lookup performance."
    )
    assert is_skip_answer(answer) is False
