import json
from types import SimpleNamespace
from typing import cast
from uuid import uuid4

import httpx
from fastapi import HTTPException
from openai import OpenAI
import pytest
from sqlalchemy.orm import Session

from app.config import Settings
from app.services import evaluation_service
from app.api import dialogflow_webhook
from app.models.answer import Answer
from app.models.feedback import Feedback
from app.models.interview_configuration import InterviewConfiguration
from app.models.question import Question
from app.models.score import Score
from app.models.session import InterviewSession
from app.schemas.answer import AnswerCreate
from app.services import answer_service, background_evaluation, interview_service
from app.services.interruption_service import (
    InterviewGuardDecision,
    build_interview_guard_decision,
)


class FakeQuery:
    def __init__(self, value):
        self.value = value
        self.conditions = []

    def filter(self, *conditions):
        self.conditions.extend(conditions)
        return self

    def populate_existing(self):
        return self

    def with_for_update(self):
        return self

    def first(self):
        return self.value


class FakeDatabase:
    def __init__(self, query_values):
        self.query_values = query_values
        self.added = []
        self.rollback_count = 0
        self.commit_count = 0

    def query(self, model):
        return FakeQuery(self.query_values[model])

    def add(self, value):
        self.added.append(value)

    def rollback(self):
        self.rollback_count += 1

    def commit(self):
        self.commit_count += 1


@pytest.mark.parametrize(
    "category",
    [
        "CLARIFICATION",
        "TECHNICAL_QUERY",
        "UNRELATED",
        "REPEAT_REQUEST",
        "UNCLEAR",
    ],
)
def test_non_answer_guard_does_not_save_or_advance_answer(
    monkeypatch,
    category,
):
    session_id = uuid4()
    question_id = uuid4()
    interview_id = uuid4()
    interview_session = SimpleNamespace(
        id=session_id,
        status="in_progress",
        current_question=1,
        interview_id=interview_id,
    )
    question = SimpleNamespace(
        id=question_id,
        session_id=session_id,
        parent_question_id=None,
        question_order=1,
        question="Explain the difference between X and Y.",
        type="technical",
        category="technical",
    )
    configuration = SimpleNamespace(
        interview_id=interview_id,
        difficulty="medium",
        knowledge_expectation="intermediate",
    )
    db = FakeDatabase(
        {
            InterviewSession: interview_session,
            Question: question,
            Answer: None,
            InterviewConfiguration: configuration,
        }
    )
    decision = build_interview_guard_decision(
        category,
        response=(
            "The question asks you to address its stated subject."
            if category == "CLARIFICATION"
            else ""
        ),
    )
    evaluation_calls = []

    def evaluate_answer(**kwargs):
        evaluation_calls.append(kwargs)
        return decision

    def fail_if_question_advances(**kwargs):
        raise AssertionError(
            "A guard decision must not advance the question: "
            + ", ".join(sorted(kwargs))
        )

    # this test covers the full (synchronous) evaluation path; the
    # fast path is covered in test_fast_answer_flow.py
    monkeypatch.setattr(answer_service, "FAST_NEXT_QUESTION_ENABLED", False)
    monkeypatch.setattr(answer_service, "evaluate_answer", evaluate_answer)
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        fail_if_question_advances,
    )
    result = answer_service.process_answer(
        db=db,
        answer_data=AnswerCreate(
            session_id=session_id,
            question_id=question_id,
            answer_text="Can you explain the concept to me?",
        ),
    )

    assert result is decision
    assert result.category == category
    assert len(evaluation_calls) == 1
    assert db.added == []
    assert db.commit_count == 0
    assert db.rollback_count == 1


def test_duplicate_answer_is_rejected_before_guard_or_persistence(monkeypatch):
    session_id = uuid4()
    question_id = uuid4()
    session = SimpleNamespace(
        id=session_id,
        status="in_progress",
        current_question=1,
    )
    question = SimpleNamespace(
        id=question_id,
        session_id=session_id,
        parent_question_id=None,
        question_order=1,
    )
    db = FakeDatabase(
        {
            InterviewSession: session,
            Question: question,
            Answer: object(),
        }
    )

    def fail_if_evaluated(**kwargs):
        raise AssertionError("A duplicate answer must not be classified.")

    monkeypatch.setattr(answer_service, "evaluate_answer", fail_if_evaluated)
    with pytest.raises(HTTPException) as error:
        answer_service.process_answer(
            db=db,
            answer_data=AnswerCreate(
                session_id=session_id,
                question_id=question_id,
                answer_text="A repeated answer",
            ),
        )

    assert error.value.status_code == 409
    assert db.added == []
    assert db.commit_count == 0


def test_stale_question_is_rejected_before_guard_or_persistence(monkeypatch):
    session_id = uuid4()
    question_id = uuid4()
    session = SimpleNamespace(
        id=session_id,
        status="in_progress",
        current_question=2,
    )
    question = SimpleNamespace(
        id=question_id,
        session_id=session_id,
        parent_question_id=None,
        question_order=1,
    )
    db = FakeDatabase(
        {
            InterviewSession: session,
            Question: question,
            Answer: None,
        }
    )

    def fail_if_evaluated(**kwargs):
        raise AssertionError("A stale question must not be classified.")

    monkeypatch.setattr(answer_service, "evaluate_answer", fail_if_evaluated)
    with pytest.raises(HTTPException) as error:
        answer_service.process_answer(
            db=db,
            answer_data=AnswerCreate(
                session_id=session_id,
                question_id=question_id,
                answer_text="A stale answer",
            ),
        )

    assert error.value.status_code == 400
    assert db.added == []
    assert db.commit_count == 0


def test_chat_endpoint_returns_guard_with_same_question(monkeypatch):
    session_id = uuid4()
    question_id = uuid4()
    session = SimpleNamespace(id=session_id)
    question = SimpleNamespace(
        id=question_id,
        question_order=2,
    )
    decision = InterviewGuardDecision(
        category="REPEAT_REQUEST",
        response="",
    )

    def no_existing_answer(**kwargs):
        assert kwargs["session_id"] == session_id
        return None

    def return_guard_decision(**kwargs):
        assert kwargs["answer_data"].question_id == question_id
        return decision

    def same_question_response(**kwargs):
        assert kwargs["question"].id == question_id
        return {
            "sessionInfo": {
                "parameters": {
                    "next_action": "next_question",
                }
            }
        }

    monkeypatch.setattr(
        dialogflow_webhook,
        "get_existing_answer",
        no_existing_answer,
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "process_answer",
        return_guard_decision,
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "build_current_question_response",
        same_question_response,
    )

    result = dialogflow_webhook.process_candidate_answer(
        db=object(),
        interview_session=session,
        current_question=question,
        candidate_answer="Could you repeat that?",
    )

    parameters = result["sessionInfo"]["parameters"]
    assert parameters["interview_guard"]["category"] == "REPEAT_REQUEST"
    assert parameters["interview_guard"]["question_id"] == str(question_id)
    assert parameters["next_action"] == "interview_guard"


def test_chat_duplicate_answer_returns_current_state_after_service_rejection(
    monkeypatch,
):
    session_id = uuid4()
    question_id = uuid4()
    interview_session = SimpleNamespace(id=session_id)
    question = SimpleNamespace(id=question_id)
    existing_answer = object()
    processed = []

    def return_existing_answer(**kwargs):
        assert kwargs["session_id"] == session_id
        assert kwargs["question_id"] == question_id
        return existing_answer

    def reject_duplicate(**kwargs):
        processed.append(kwargs)
        raise HTTPException(status_code=409, detail="Duplicate answer")

    expected_response = {"current_question": str(question_id)}
    monkeypatch.setattr(
        dialogflow_webhook,
        "get_existing_answer",
        return_existing_answer,
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "process_answer",
        reject_duplicate,
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "build_current_state_response",
        lambda **kwargs: expected_response,
    )

    response = dialogflow_webhook.process_candidate_answer(
        db=object(),
        interview_session=interview_session,
        current_question=question,
        candidate_answer="My answer was already submitted.",
    )

    assert response is expected_response
    assert len(processed) == 1


def test_current_main_question_lookup_reuses_matching_requested_question(
    monkeypatch,
):
    current_main = SimpleNamespace(id=uuid4(), parent_question_id=None)
    monkeypatch.setattr(
        dialogflow_webhook,
        "get_current_main_question",
        lambda **kwargs: current_main,
    )

    result = dialogflow_webhook.resolve_current_question(
        db=object(),
        interview_session=SimpleNamespace(id=uuid4()),
        requested_question_id=current_main.id,
    )

    assert result is current_main


def test_next_question_uses_locked_session_without_requerying_it():
    session_id = uuid4()
    session = SimpleNamespace(
        id=session_id,
        current_question=1,
    )
    current_question = SimpleNamespace(
        id=uuid4(),
        question_order=1,
        parent_question_id=None,
    )
    next_question = SimpleNamespace(
        id=uuid4(),
        session_id=session_id,
        question_order=2,
        parent_question_id=None,
    )

    class Database:
        def __init__(self):
            self.questions = [current_question, next_question]

        def query(self, model):
            if model is InterviewSession:
                raise AssertionError("The locked session should be reused.")
            if model is Question:
                return FakeQuery(self.questions.pop(0))
            if model is Answer:
                return FakeQuery(object())
            raise AssertionError(f"Unexpected query model: {model}")

    result = interview_service.move_to_next_question(
        db=cast(Session, Database()),
        session_id=session_id,
        interview_session=cast(InterviewSession, session),
    )

    assert result is next_question
    assert session.current_question == 2


def test_next_question_reuses_prefetched_main_question():
    session_id = uuid4()
    session = SimpleNamespace(id=session_id, current_question=1)
    current_question = SimpleNamespace(
        id=uuid4(),
        question_order=1,
        parent_question_id=None,
    )
    next_question = SimpleNamespace(
        id=uuid4(),
        session_id=session_id,
        question_order=2,
        parent_question_id=None,
    )
    queried_questions = 0

    class Database:
        def query(self, model):
            nonlocal queried_questions
            if model is Question:
                queried_questions += 1
                return FakeQuery(current_question)
            if model is Answer:
                return FakeQuery(object())
            raise AssertionError(f"Unexpected query: {model}")

    result = interview_service.move_to_next_question(
        db=cast(Session, Database()),
        session_id=session_id,
        interview_session=cast(InterviewSession, session),
        preloaded_next_question=cast(Question, next_question),
        next_question_preloaded=True,
    )

    assert result is next_question
    assert session.current_question == 2
    assert queried_questions == 0


def test_follow_up_question_keeps_parent_order_and_link():
    class FollowUpQuery:
        def filter(self, *conditions):
            return self

        def order_by(self, *expressions):
            return self

        def first(self):
            return None

    class FollowUpDatabase:
        def __init__(self):
            self.added = []
            self.flush_count = 0

        def query(self, model):
            assert model is Question
            return FollowUpQuery()

        def add(self, value):
            self.added.append(value)

        def flush(self):
            self.flush_count += 1

    parent = SimpleNamespace(
        id=uuid4(),
        session_id=uuid4(),
        parent_question_id=None,
        question="Main question",
        category="technical",
        difficulty="medium",
        type="technical",
        question_order=3,
    )
    db = FollowUpDatabase()
    follow_up = dialogflow_webhook.create_follow_up_question(
        db,
        parent,
        "  Follow-up question?  ",
    )

    assert follow_up.parent_question_id == parent.id
    assert follow_up.question_order == parent.question_order
    assert follow_up.question == "Follow-up question?"
    assert db.added == [follow_up]
    assert db.flush_count == 1


def test_resume_returns_unanswered_follow_up_instead_of_repeating_parent():
    parent = SimpleNamespace(
        id=uuid4(),
        question_order=2,
    )
    follow_up = SimpleNamespace(
        id=uuid4(),
        parent_question_id=parent.id,
        question_order=parent.question_order,
    )
    next_main = SimpleNamespace(
        id=uuid4(),
        question_order=3,
    )

    current, current_main = dialogflow_webhook.select_resume_question(
        [parent, next_main],
        [follow_up],
        {parent.id},
    )

    assert current is follow_up
    assert current_main is parent


def test_resume_skips_answered_questions_and_completes_once():
    first = SimpleNamespace(id=uuid4(), question_order=1)
    second = SimpleNamespace(id=uuid4(), question_order=2)
    follow_up = SimpleNamespace(
        id=uuid4(),
        parent_question_id=first.id,
        question_order=first.question_order,
    )

    current, current_main = dialogflow_webhook.select_resume_question(
        [second, first],
        [follow_up],
        {first.id, follow_up.id},
    )
    assert current is second
    assert current_main is second

    completed, completed_main = dialogflow_webhook.select_resume_question(
        [first, second],
        [follow_up],
        {first.id, follow_up.id, second.id},
    )
    assert completed is None
    assert completed_main is None


def test_prepared_next_question_avoids_a_second_lookup_and_commit(monkeypatch):
    session_id = uuid4()
    question_id = uuid4()

    class CountQuery:
        def filter(self, *conditions):
            return self

        def count(self):
            return 2

    class ReadOnlyDatabase:
        def __init__(self):
            self.question_query_count = 0
            self.commit_count = 0

        def query(self, model):
            assert model is Question
            self.question_query_count += 1
            return CountQuery()

        def commit(self):
            self.commit_count += 1

    db = ReadOnlyDatabase()
    monkeypatch.setattr(
        dialogflow_webhook,
        "get_total_main_questions_for_session",
        lambda _db, _session_id: 5,
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "get_next_main_question",
        lambda **_kwargs: (_ for _ in ()).throw(
            AssertionError("Prepared progression must not re-query the next question.")
        ),
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "build_next_question_response",
        lambda **_kwargs: (_ for _ in ()).throw(
            AssertionError("Prepared progression must not commit again.")
        ),
    )

    response = dialogflow_webhook.format_answer_result(
        db=db,
        interview_session=SimpleNamespace(id=session_id),
        current_question=SimpleNamespace(parent_question_id=None),
        result={
            "next_action": "next_question",
            "next_question": {
                "id": question_id,
                "question": "Next question",
                "category": "technical",
                "difficulty": "medium",
                "type": "technical",
                "question_order": 2,
            },
        },
    )

    parameters = response["sessionInfo"]["parameters"]
    assert parameters["question_id"] == str(question_id)
    assert parameters["question_number"] == 2
    assert parameters["question"] == "Next question"
    assert db.question_query_count == 1
    assert db.commit_count == 0


def test_prepared_completion_does_not_repeat_progression(monkeypatch):
    session = SimpleNamespace(id=uuid4())
    completed_response = {"completed": True}
    monkeypatch.setattr(
        dialogflow_webhook,
        "build_completion_response",
        lambda interview_session: completed_response,
    )
    monkeypatch.setattr(
        dialogflow_webhook,
        "get_next_main_question",
        lambda **_kwargs: (_ for _ in ()).throw(
            AssertionError("Completed answers must not look up another question.")
        ),
    )

    assert (
        dialogflow_webhook.format_answer_result(
            db=object(),
            interview_session=session,
            current_question=SimpleNamespace(parent_question_id=None),
            result={"next_action": "complete", "next_question": None},
        )
        is completed_response
    )


def test_follow_up_slots_are_deterministic_capped_and_skip_compulsory():
    class SlotQuery:
        def __init__(self):
            self.conditions = []

        def filter(self, *conditions):
            self.conditions.extend(conditions)
            return self

        def all(self):
            return [(order,) for order in range(1, 7)]

    class SlotDatabase:
        def __init__(self):
            self.last_query = None

        def query(self, model):
            assert model is Question.question_order
            self.last_query = SlotQuery()
            return self.last_query

    db = SlotDatabase()
    session_id = uuid4()
    first = answer_service.get_follow_up_slots(
        db,
        session_id,
        limit=2,
    )
    second = answer_service.get_follow_up_slots(
        db,
        session_id,
        limit=2,
    )

    assert len(first) == 2
    assert max(first) < 6
    assert second == first
    category_filters = [
        str(condition.compile(compile_kwargs={"literal_binds": True}))
        for condition in db.last_query.conditions
        if "category" in str(condition)
    ]
    assert any("lower" in condition.lower() for condition in category_filters)


def test_non_follow_up_answer_returns_next_question_with_no_follow_up_id(
    monkeypatch,
):
    session_id = uuid4()
    question_id = uuid4()
    interview_id = uuid4()
    session = SimpleNamespace(
        id=session_id,
        status="in_progress",
        current_question=1,
        interview_id=interview_id,
        ended_at=None,
    )
    question = SimpleNamespace(
        id=question_id,
        session_id=session_id,
        parent_question_id=None,
        question_order=1,
        question="Explain the difference between X and Y.",
        type="technical",
        category="technical",
        difficulty="medium",
    )
    configuration = SimpleNamespace(
        interview_id=interview_id,
        difficulty="medium",
        knowledge_expectation="intermediate",
    )
    next_question = SimpleNamespace(
        id=uuid4(),
        parent_question_id=None,
        question_order=2,
        question="How would you investigate a slow query?",
        category="technical",
        difficulty="medium",
        type="technical",
    )

    class ProcessingDatabase:
        def __init__(self):
            self.added = []
            self.commit_count = 0

        def query(self, model):
            values = {
                InterviewSession: session,
                Question: question,
                Answer: None,
                InterviewConfiguration: configuration,
            }
            return FakeQuery(values[model])

        def add(self, value):
            self.added.append(value)

        def flush(self):
            for value in self.added:
                if isinstance(value, Answer) and value.id is None:
                    value.id = uuid4()

        def commit(self):
            self.commit_count += 1

        def rollback(self):
            pass

    monkeypatch.setattr(
        answer_service,
        "evaluate_answer",
        lambda **kwargs: {
            "relevance": 80,
            "accuracy": 75,
            "technical_knowledge": 75,
            "completeness": 70,
            "communication": 85,
            "overall_score": 77,
            "feedback_text": "Clear response.",
            "follow_up_required": True,
            "follow_up_question": "Can you elaborate?",
        },
    )
    monkeypatch.setattr(answer_service, "get_follow_up_count", lambda **kwargs: 0)
    monkeypatch.setattr(
        answer_service,
        "get_follow_up_slots",
        lambda **kwargs: [2, 5],
    )
    monkeypatch.setattr(answer_service, "max_follow_ups", lambda config: 2)
    monkeypatch.setattr(
        answer_service,
        "move_to_next_question",
        lambda **kwargs: next_question,
    )

    result = answer_service.process_answer(
        db=ProcessingDatabase(),
        answer_data=AnswerCreate(
            session_id=session_id,
            question_id=question_id,
            answer_text="I would inspect the query plan.",
        ),
    )

    assert result.next_action == "next_question"
    assert result.next_question.id == next_question.id
    assert result.follow_up_required is False
    assert result.follow_up_question_id is None


def test_guard_and_evaluation_share_one_structured_request(monkeypatch):
    answer_output = (
        '{"category":"ANSWER","response":"",'
        '"relevance":80,"accuracy":75,"technical_knowledge":75,'
        '"completeness":70,"communication":85,"overall_score":77,'
        '"feedback_text":"Clear response.","follow_up_required":false,'
        '"follow_up_question":null}'
    )
    calls = []
    monkeypatch.setattr(
        evaluation_service.settings,
        "openai_evaluation_model",
        "gpt-4.1-mini",
    )

    class FakeResponses:
        def create(self, **kwargs):
            calls.append(kwargs)
            return SimpleNamespace(output_text=answer_output)

    monkeypatch.setattr(
        evaluation_service,
        "client",
        SimpleNamespace(responses=FakeResponses()),
    )
    result = evaluation_service.evaluate_answer(
        question="Explain the difference between X and Y.",
        answer="X is one approach; Y is another.",
        difficulty="medium",
        knowledge_expectation="intermediate",
        question_id="active-question-123",
    )

    assert len(calls) == 1
    assert calls[0]["model"] == evaluation_service.settings.openai_evaluation_model
    assert calls[0]["model"] == "gpt-4.1-mini"
    assert calls[0]["max_output_tokens"] == 500
    assert calls[0]["text"]["format"]["type"] == "json_schema"
    assert calls[0]["text"]["format"]["strict"] is True
    assert calls[0]["timeout"] == 60.0
    assert set(result) == set(evaluation_service.REQUIRED_FIELDS)
    assert calls[0]["text"]["format"]["schema"] == (
        evaluation_service.INTERVIEW_GUARD_EVALUATION_SCHEMA
    )
    assert "Explain the difference between X and Y." in calls[0]["input"]
    assert "X is one approach; Y is another." in calls[0]["input"]
    assert result["relevance"] == 80


def test_evaluation_model_is_configurable_from_environment(monkeypatch):
    monkeypatch.delenv("OPENAI_EVALUATION_MODEL", raising=False)
    default_settings = Settings(
        _env_file=None,
        database_url="sqlite://",
    )
    assert default_settings.openai_evaluation_model == "gpt-4.1-mini"

    monkeypatch.setenv("OPENAI_EVALUATION_MODEL", "gpt-4.1")
    configured_settings = Settings(
        _env_file=None,
        database_url="sqlite://",
    )
    assert configured_settings.openai_evaluation_model == "gpt-4.1"

    monkeypatch.delenv("OPENAI_GUARD_MODEL", raising=False)
    inherited_settings = Settings(
        _env_file=None,
        database_url="sqlite://",
    )
    assert (
        inherited_settings.effective_openai_guard_model
        == inherited_settings.openai_evaluation_model
    )

    monkeypatch.setenv("OPENAI_GUARD_MODEL", "gpt-4o-mini")
    guard_override_settings = Settings(
        _env_file=None,
        database_url="sqlite://",
    )
    assert guard_override_settings.effective_openai_guard_model == "gpt-4o-mini"
    assert guard_override_settings.openai_evaluation_model == "gpt-4.1"


def test_guard_failure_fails_closed_without_evaluation(monkeypatch):
    class FailedResponses:
        def create(self, **kwargs):
            assert kwargs["timeout"] == 60.0
            raise TimeoutError("simulated provider timeout")

    monkeypatch.setattr(
        evaluation_service,
        "client",
        SimpleNamespace(responses=FailedResponses()),
    )
    result = evaluation_service.evaluate_answer(
        question="Explain the difference between X and Y.",
        answer="Please explain the answer to me.",
        difficulty="medium",
        knowledge_expectation="intermediate",
    )

    assert isinstance(result, InterviewGuardDecision)
    assert result.category == "UNCLEAR"
    assert result.response


def test_foreground_guard_fallback_uses_one_no_retry_attempt(monkeypatch):
    calls = []
    client_options = []

    class FakeResponses:
        def create(self, **kwargs):
            calls.append(kwargs)
            raise TimeoutError("simulated fallback timeout")

    class FakeClient:
        responses = FakeResponses()

        def with_options(self, **kwargs):
            client_options.append(kwargs)
            return self

    monkeypatch.setattr(evaluation_service, "client", FakeClient())
    result = evaluation_service.evaluate_answer(
        question="Explain the difference between X and Y.",
        answer="X is one approach; Y is another.",
        difficulty="medium",
        knowledge_expectation="intermediate",
        foreground_timeout=17.5,
    )

    assert isinstance(result, InterviewGuardDecision)
    assert result.category == "UNCLEAR"
    assert client_options == [{"max_retries": 0, "timeout": 17.5}]
    assert len(calls) == 1
    assert calls[0]["timeout"] == 17.5


def test_foreground_guard_fallback_bypasses_app_retry_loop(monkeypatch):
    calls = []

    def fail_once(**kwargs):
        calls.append(kwargs)
        raise TimeoutError("simulated setup failure")

    monkeypatch.setattr(evaluation_service, "_evaluate_answer_once", fail_once)
    result = evaluation_service.evaluate_answer(
        question="Explain the difference between X and Y.",
        answer="X is one approach; Y is another.",
        difficulty="medium",
        knowledge_expectation="intermediate",
        foreground_timeout=17.5,
    )

    assert isinstance(result, InterviewGuardDecision)
    assert result.category == "UNCLEAR"
    assert len(calls) == 1
    assert calls[0]["request_timeout"] == 17.5


def test_background_evaluation_keeps_default_client_retry_policy(monkeypatch):
    session_id = uuid4()
    answer = SimpleNamespace(
        id=uuid4(),
        session_id=session_id,
        question_id=uuid4(),
        answer_text="I would compare the two approaches.",
        audio_url=None,
    )
    question = SimpleNamespace(
        id=answer.question_id,
        question="Explain the difference between X and Y.",
        type="technical",
        category="technical",
    )
    interview_session = SimpleNamespace(
        id=session_id,
        interview_id=uuid4(),
    )
    configuration = SimpleNamespace(
        difficulty="medium",
        knowledge_expectation="intermediate",
    )
    values = {
        Answer: answer,
        Question: question,
        InterviewSession: interview_session,
        InterviewConfiguration: configuration,
        Feedback: None,
    }

    class Query:
        def __init__(self, value):
            self.value = value

        def filter(self, *_conditions):
            return self

        def first(self):
            return self.value

    class FakeDatabase:
        def query(self, model):
            if model is Score.id:
                return Query(None)
            return Query(values[model])

        def add(self, _value):
            pass

        def flush(self):
            pass

        def commit(self):
            pass

        def rollback(self):
            pass

        def close(self):
            pass

    response_data = {
        "category": "ANSWER",
        "response": "",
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
    calls = []

    class FakeResponses:
        def create(self, **kwargs):
            calls.append(kwargs)
            return SimpleNamespace(output_text=json.dumps(response_data))

    class FakeClient:
        responses = FakeResponses()

        def with_options(self, **_kwargs):
            pytest.fail("background evaluation must use the default client")

    db = FakeDatabase()
    monkeypatch.setattr("app.database.SessionLocal", lambda: db)
    monkeypatch.setattr(evaluation_service, "client", FakeClient())

    assert background_evaluation.evaluate_and_store(answer.id) is True
    assert len(calls) == 1
    assert calls[0]["timeout"] == 60.0


def test_real_lazy_openai_wrapper_classifies_answer_and_runs_fallback(
    monkeypatch,
):
    guard_json = {"category": "ANSWER", "response": ""}
    evaluation_json = {
        "category": "ANSWER",
        "response": "",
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
    request_payloads = []

    def mock_openai_network(request):
        payload = json.loads(request.content)
        request_payloads.append(payload)
        schema_name = payload["text"]["format"]["name"]
        output = (
            guard_json
            if schema_name == "interview_guard"
            else evaluation_json
        )
        response_body = {
            "id": "resp_test",
            "object": "response",
            "created_at": 1765730000,
            "status": "completed",
            "model": "gpt-4.1-mini",
            "output": [
                {
                    "id": "msg_test",
                    "type": "message",
                    "status": "completed",
                    "role": "assistant",
                    "content": [
                        {
                            "type": "output_text",
                            "text": json.dumps(output),
                            "annotations": [],
                        }
                    ],
                }
            ],
            "usage": {
                "input_tokens": 10,
                "output_tokens": 10,
                "total_tokens": 20,
            },
        }
        return httpx.Response(200, json=response_body)

    http_client = httpx.Client(
        transport=httpx.MockTransport(mock_openai_network)
    )
    real_sdk_client = OpenAI(
        api_key="unit-test-key",
        http_client=http_client,
    )
    monkeypatch.setattr(
        evaluation_service._LazyOpenAI,
        "_inst",
        real_sdk_client,
    )
    monkeypatch.setattr(
        evaluation_service.settings,
        "openai_evaluation_model",
        "gpt-4.1-mini",
    )
    monkeypatch.setattr(
        evaluation_service.settings,
        "openai_guard_model",
        "gpt-4o-mini",
    )

    try:
        quick_decision = background_evaluation.quick_guard(
            "How would you handle missing values?",
            "I would impute using the median.",
            request_id="lazy-client-test",
        )
        assert quick_decision is None

        fallback_result = evaluation_service.evaluate_answer(
            question="How would you handle missing values?",
            answer="I would impute using the median.",
            difficulty="medium",
            knowledge_expectation="intermediate",
            request_id="lazy-client-test",
            foreground_timeout=12.0,
        )
        assert isinstance(fallback_result, dict)
        assert fallback_result["overall_score"] == 75
        assert [
            payload["text"]["format"]["name"]
            for payload in request_payloads
        ] == [
            "interview_guard",
            "interview_guard_evaluation",
        ]
        assert request_payloads[0]["model"] == "gpt-4o-mini"
        assert request_payloads[1]["model"] == "gpt-4.1-mini"
    finally:
        http_client.close()
