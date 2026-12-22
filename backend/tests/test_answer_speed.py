"""v105: answer -> next question in about 3-5 s (time limits + guard skip)."""
from app.services import background_evaluation, transcription_service
from app.services.background_evaluation import obviously_an_answer


def test_time_limits_are_short():
    assert transcription_service.STT_TOTAL_BUDGET_S <= 3.0
    # 8 s on dev: a 1.5 s guard times out and treats "please repeat" as an answer.
    # The adaptive fillers cover the wait. Tune with FAST_GUARD_TIMEOUT_SECONDS.
    assert background_evaluation.FAST_GUARD_TIMEOUT_S <= 8


def test_eight_word_answer_skips_the_ai_guard():
    assert obviously_an_answer("I used pandas to clean the null values and outliers")


def test_requests_and_short_replies_still_go_to_the_guard():
    assert not obviously_an_answer("I don't know")
    assert not obviously_an_answer("can you repeat the question please for me now")
    assert not obviously_an_answer("what does feature scaling mean in this question?")
