import pytest

from app.services.interruption_service import (
    InterviewGuardDecision,
    parse_interview_guard_evaluation,
    parse_interruption_classification,
)


@pytest.mark.parametrize(
    ("output", "expected_intent"),
    [
        ('{"intent":"answer","response":""}', "answer"),
        (
            '{"intent":"clarification","response":"Paper space is a layout for plotting."}',
            "clarification",
        ),
        (
            '{"intent":"unrelated","response":"Of course; we can return to the interview afterward."}',
            "unrelated",
        ),
        (
            '{"intent":"unclear","response":"Please repeat that."}',
            "unclear",
        ),
    ],
)
def test_parse_interruption_classification_accepts_supported_intents(
    output, expected_intent
):
    assert parse_interruption_classification(output)["intent"] == expected_intent


@pytest.mark.parametrize(
    "output",
    [
        "not json",
        '{"intent":"advance","response":"Next question."}',
        '{"intent":"clarification","response":""}',
        "[]",
    ],
)
def test_parse_interruption_classification_fails_closed(output):
    with pytest.raises(ValueError):
        parse_interruption_classification(output)


@pytest.mark.parametrize(
    ("category", "response"),
    [
        ("CLARIFICATION", "The question asks you to compare the two approaches."),
        ("TECHNICAL_QUERY", "Model-generated content must not be used."),
        ("UNRELATED", "Model-generated content must not be used."),
        ("REPEAT_REQUEST", ""),
        ("UNCLEAR", "Model-generated content must not be used."),
    ],
)
def test_guard_evaluation_returns_non_answer_decisions_without_evaluation(
    category, response
):
    output = (
        '{"category":'
        f'"{category}",'
        f'"response":"{response}",'
        '"relevance":null,"accuracy":null,'
        '"technical_knowledge":null,"completeness":null,'
        '"communication":null,"overall_score":null,'
        '"feedback_text":null,"follow_up_required":null,'
        '"follow_up_question":null}'
    )

    decision, evaluation = parse_interview_guard_evaluation(output)

    assert isinstance(decision, InterviewGuardDecision)
    assert decision.category == category
    assert evaluation is None
    if category == "REPEAT_REQUEST":
        assert decision.response == ""
    elif category != "CLARIFICATION":
        assert "Model-generated" not in decision.response


def test_guard_evaluation_accepts_answer_for_existing_evaluation_flow():
    output = (
        '{"category":"ANSWER","response":"",'
        '"relevance":80,"accuracy":70,"technical_knowledge":75,'
        '"completeness":70,"communication":85,"overall_score":76,'
        '"feedback_text":"Clear response.","follow_up_required":false,'
        '"follow_up_question":null}'
    )

    decision, evaluation = parse_interview_guard_evaluation(output)

    assert decision is None
    assert evaluation["category"] == "ANSWER"
    assert evaluation["relevance"] == 80


@pytest.mark.parametrize(
    "output",
    [
        "not json",
        "[]",
        '{"category":"OTHER","response":"","relevance":null}',
        '{"category":"CLARIFICATION","response":"","relevance":null}',
    ],
)
def test_guard_evaluation_rejects_invalid_or_unsafe_output(output):
    with pytest.raises(ValueError):
        parse_interview_guard_evaluation(output)
