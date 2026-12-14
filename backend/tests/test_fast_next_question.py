"""v99: faster next question + question context for speech-to-text."""
from app.services.background_evaluation import obviously_an_answer, quick_guard
from app.services.transcription_service import _question_context


def test_clear_long_answer_skips_the_ai_guard():
    ans = ("The main steps are data collection, cleaning the null values, feature engineering, "
           "choosing a model, training it, checking the accuracy and finally deploying it with FastAPI")
    assert obviously_an_answer(ans)
    assert quick_guard("Explain the ML steps", ans) is None  # no AI call needed


def test_requests_and_short_lines_still_go_to_the_guard():
    assert not obviously_an_answer("can you repeat the question please")
    assert not obviously_an_answer("I don't know")
    assert not obviously_an_answer("Sorry I didn't understand the question, what do you mean by feature "
                                   "engineering in this case exactly and how should I answer it")
    assert not obviously_an_answer("what is overfitting? I think it is when the model learns the training data "
                                   "too well and fails on new data")


def test_question_is_sent_as_context():
    assert _question_context("  What is   SQL JOIN? ") == " The interviewer asked: What is SQL JOIN?"
    assert _question_context(None) == ""
    assert len(_question_context("x" * 999)) < 330
