import os
import unittest
from unittest.mock import patch

from app.services import ai_answer_judge
from app.services.human_ai_service import (
    ANSWER_AI_LIKE_AT,
    answer_ai_likeness,
    build_human_ai_report,
    judge_key,
)

from tests.ai_answer_cases import CASES, HOLD


def flagged(question, answer):
    r = answer_ai_likeness(answer, question)
    return bool(r and r["score"] >= ANSWER_AI_LIKE_AT)


class SensitivityTests(unittest.TestCase):
    """Rule-based check on realistic transcribed answers."""

    def test_catches_most_ai_answers(self):
        cases = [c for c in CASES + HOLD if c[2]]
        caught = sum(flagged(q, a) for q, a, _ in cases)
        self.assertGreaterEqual(caught / len(cases), 0.85, f"{caught}/{len(cases)}")

    def test_does_not_flag_own_words(self):
        cases = [c for c in CASES + HOLD if not c[2]]
        wrong = [a[:50] for q, a, _ in cases if flagged(q, a)]
        self.assertEqual(wrong, [])


OWN_1 = ("I am using for LangChain and LACRA for one source of framework. I built by "
         "LLM-powered application with the LangChain focusing or provide a low-level "
         "or a graph, then I moved to using that.")
OWN_2 = ("My name is Bhakyalakshmi, and I am from Madurai. I have completed BSc in "
         "Information Technology. So that project is very important of all our "
         "maintenance and another detail.")
# polished, but not AI-like enough on its own (score ~0.35)
POLISHED = ("Results are shared through dashboards and summary reports. Each chart "
            "highlights one main finding so the business team can understand it "
            "without technical knowledge.")


class JudgeAndStyleTests(unittest.TestCase):
    def test_style_jump_marks_the_polished_answer(self):
        alone = answer_ai_likeness(POLISHED)
        self.assertLess(alone["score"], ANSWER_AI_LIKE_AT)   # not flagged alone
        flag = build_human_ai_report(answers=[
            {"question": 1, "text": OWN_2},
            {"question": 2, "text": OWN_1},
            {"question": 3, "text": POLISHED},
        ])
        by_q = {a["question"]: a for a in flag["answers"]}
        self.assertFalse(by_q[1]["ai_like"])
        self.assertTrue(by_q[3]["ai_like"])
        self.assertTrue(any("style jump" in r for r in by_q[3]["reasons"]))

    def test_judge_flags_and_clears(self):
        judge = {
            judge_key(1, OWN_1): {"ai": 10, "why": "spoken, own words"},
            judge_key(2, POLISHED): {"ai": 85, "why": "textbook paragraph"},
        }
        flag = build_human_ai_report(
            answers=[{"question": 1, "text": OWN_1}, {"question": 2, "text": POLISHED}],
            judge=judge,
        )
        by_q = {a["question"]: a for a in flag["answers"]}
        self.assertFalse(by_q[1]["ai_like"])
        self.assertTrue(by_q[2]["ai_like"])
        self.assertTrue(by_q[2]["reasons"][0].startswith("AI judge 85%"))

    def test_judge_is_called_once_and_cached(self):
        answers = [{"question": 1, "text": OWN_1, "q": "Q1"},
                   {"question": 2, "text": POLISHED, "q": "Q2"}]
        fake = {judge_key(1, OWN_1): {"ai": 5, "why": "own"},
                judge_key(2, POLISHED): {"ai": 80, "why": "AI"}}

        class Review:
            ai_text_check = None

        class Db:
            commits = 0

            def commit(self):
                Db.commits += 1

            def rollback(self):
                pass

        review, db = Review(), Db()
        with patch.dict(os.environ, {"OPENAI_API_KEY": "x", "AI_TEXT_JUDGE": "1"}), \
                patch.object(ai_answer_judge, "_call", return_value=fake) as call:
            first = ai_answer_judge.for_review(db, review, answers)
            second = ai_answer_judge.for_review(db, review, answers)
        self.assertEqual(call.call_count, 1)
        self.assertEqual(first, second)
        self.assertEqual(review.ai_text_check[judge_key(2, POLISHED)]["ai"], 80)

    def test_judge_off_without_key(self):
        with patch.dict(os.environ, {"OPENAI_API_KEY": ""}):
            results, changed = ai_answer_judge.judge_answers(
                [{"question": 1, "text": POLISHED}])
        self.assertEqual(results, {})
        self.assertFalse(changed)


if __name__ == "__main__":
    unittest.main()


class RealReportFalseAlarmTests(unittest.TestCase):
    """Packiya interview 3: own answers were shown as AI / HIGH."""

    def test_skipped_answer_is_not_ai(self):
        self.assertIsNone(answer_ai_likeness(
            "I don't know the answer and skipped the question.",
            "When presenting the results of a complex analysis, what strategies do you use?"))

    def test_broken_own_english_is_not_ai_even_if_judge_says_so(self):
        text = ("They are using to the common or project how do I identify the problem are "
                "mostly are used to the are running the projects and they are using to the "
                "more user functions. So they are using to the most common and another method.")
        flag = build_human_ai_report(
            answers=[{"question": 1, "text": text, "q": "Describe a situation where you found a data quality issue."}],
            judge={judge_key(1, text): {"ai": 75, "why": "generic"}},
        )
        self.assertFalse(flag["answers"][0]["ai_like"])

    def test_reading_the_question_aloud_is_removed(self):
        from app.services.human_ai_service import strip_question_echo
        q = "Can you explain in more detail how you used user functions to help identify the data quality issue?"
        a = ("Can you explain in more detail how to use the functions to help to identify the "
             "data or quality issue? That is the most common question.")
        self.assertNotIn("explain in more detail", strip_question_echo(a, q))


class ReadAloudTests(unittest.TestCase):
    def test_own_intro_is_human_even_with_few_blinks(self):
        from tests.ai_answer_cases import PACKIYA3_INTRO
        flag = build_human_ai_report(
            answers=[{"question": 1, "text": PACKIYA3_INTRO}],
            liveness={"observed_ms": 547000, "face_ms": 547000, "blinks": 7, "motion": 30},
            camera_required=True,
        )
        self.assertFalse(flag["answers"][0]["ai_like"])
        self.assertNotEqual(flag["verdict"], "AI_SUSPECTED")

    def test_long_read_aloud_text_is_not_treated_as_own_speech(self):
        from tests.ai_answer_cases import PACKIYA3_READ_Q5
        r = answer_ai_likeness(PACKIYA3_READ_Q5)
        self.assertFalse(any("broken" in x for x in r["human_signs"]))
        flag = build_human_ai_report(
            answers=[{"question": 5, "text": PACKIYA3_READ_Q5}],
            judge={judge_key(5, PACKIYA3_READ_Q5): {"ai": 85, "why": "textbook"}},
        )
        self.assertTrue(flag["answers"][0]["ai_like"])
