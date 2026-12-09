import unittest
from datetime import datetime, timedelta, timezone

from app.services.gaze_analysis_service import build_gaze_report
from app.services.human_ai_service import answer_ai_likeness, build_human_ai_report
from app.services.integrity_report_service import (
    answer_structure,
    build_integrity,
    depth_signals,
)

START = datetime(2026, 11, 27, 11, 54, tzinfo=timezone.utc)


def at(seconds):
    return (START + timedelta(seconds=seconds)).isoformat()


READ_ANSWER = (
    "The Data Science Lifecycle is a systematic process of solving problems "
    "using data. It includes problem understanding, data collection, data "
    "cleaning, exploratory data analysis, feature engineering, model building, "
    "model evaluation and deployment. After deployment the model is "
    "continuously monitored to improve the results."
)
OWN_ANSWER = (
    "In pandas I handle missing values using isnull to identify them. I use "
    "dropna to remove missing rows or fillna. For numerical data data I use "
    "mean or median and for categorical data I use mode, sorry, it depends on "
    "the problem."
)


class AnswerStructureTests(unittest.TestCase):
    def test_read_answer_is_structured(self):
        s = answer_structure(READ_ANSWER)
        self.assertEqual(s["label"], "STRUCTURED")
        self.assertTrue(any("definition" in e for e in s["evidence"]))

    def test_own_words_are_natural(self):
        s = answer_structure(OWN_ANSWER)
        self.assertEqual(s["label"], "NATURAL")
        self.assertIn("data data", s["slips"])

    def test_no_answer_is_too_short(self):
        self.assertEqual(answer_structure("").get("label"), "TOO_SHORT")

    def test_depth_signals(self):
        self.assertEqual(
            set(depth_signals("It is faster because of vectorization, for example sum().")),
            {"reason", "example", "performance"},
        )


class MissedAiAnswersTests(unittest.TestCase):
    """Answers from a real report that were missed before."""

    def test_template_placeholder_answer(self):
        r = answer_ai_likeness(
            "In my previous role as a data analyst at XYZ Corp, I was responsible "
            "for analyzing large datasets to identify trends and provide actionable "
            "insights. I created interactive dashboards to visualize key "
            "performance indicators for stakeholders.",
            "Can you explain how you used LangChain in your project?",
        )
        self.assertGreaterEqual(r["score"], 0.6)

    def test_generic_answer_to_experience_question(self):
        r = answer_ai_likeness(
            "To ensure others understand your findings, lead with the core "
            "takeaway in plain language and confirm comprehension through active "
            "feedback.",
            "Can you discuss a time when you had to explain the results of a data "
            "analysis to someone without a technical background?",
        )
        self.assertGreaterEqual(r["score"], 0.6)
        self.assertIn("generic answer to a question about own experience", r["reasons"])

    def test_broken_own_english_stays_human(self):
        r = answer_ai_likeness(
            "I am using for LangChain and LACRA for one source of framework. I "
            "built by LLM-powered application with the LangChain focusing or "
            "provide a low-level or a graph, then I moved to using that."
        )
        self.assertLess(r["score"], 0.3)


def janani_like():
    qa = [
        dict(order=1, is_follow_up=False, category="Data science & ML",
             question="What is the data science life cycle?", answer=READ_ANSWER,
             scores={"relevance": 100, "accuracy": 99}, overall=89, answered_at=at(60)),
        dict(order=2, is_follow_up=False, category="Error & exception handling",
             question="How do you handle missing values?", answer=OWN_ANSWER,
             scores={"relevance": 100}, overall=98, answered_at=at(130)),
        dict(order=3, is_follow_up=False, category="General",
             question="What is the difference?", answer=None, scores={},
             overall=0, answered_at=at(160)),
    ]
    gaze = build_gaze_report([
        dict(question=1, answer_ms=46000, on_screen_ms=0, side_ms=16000, down_ms=46000,
             phone_ms=32000, left_ms=4000, right_ms=12000, longest_off_ms=32000,
             glances=1, sweeps=4),
        dict(question=2, answer_ms=50000, on_screen_ms=46000, side_ms=2000, down_ms=1000,
             phone_ms=0, glances=1, sweeps=0),
    ])
    events = [dict(type="phone_detected", at=at(s)) for s in (10, 25, 40)] + [
        dict(type="looking_down", at=at(30)),
        dict(type="typing_sounds", at=at(45)),
    ]
    answers = [{"question": 1, "text": READ_ANSWER, "q": qa[0]["question"]},
               {"question": 2, "text": OWN_ANSWER, "q": qa[1]["question"]}]
    flag = build_human_ai_report(events=events, gaze=gaze, answers=answers)
    return build_integrity(
        qa=qa, gaze=gaze, flag=flag, events=events, started_at=START.isoformat(),
        level="intermediate", overall_score=65.4,
        voice_answers={"1": {"level": "READ_LIKE"}},
    )


class IntegrityTests(unittest.TestCase):
    def test_reading_question_is_high_and_ai(self):
        rep = janani_like()
        q1, q2, q3 = rep["questions"]
        self.assertEqual(q1["mode"], "READING")
        self.assertEqual(q1["risk_level"], "HIGH")
        self.assertEqual(q1["who"], "AI")
        self.assertTrue(q1["ask_follow_up"])
        self.assertEqual(q2["mode"], "THINKING")
        self.assertEqual(q2["who"], "Human")
        self.assertEqual(q3["mode"], "INSUFFICIENT")

    def test_final_status_and_fusion(self):
        rep = janani_like()
        self.assertIn(rep["final"]["status"], {"PRIORITY", "REVIEW"})
        self.assertTrue(any("phone" in w for w in rep["final"]["why"]))
        self.assertTrue(rep["fusion"])
        self.assertEqual(rep["fusion"][0]["level"], "Priority review")

    def test_timeline_is_relative_time(self):
        rep = janani_like()
        times = [t["time"] for t in rep["timeline"]]
        self.assertIn("00:10", times)
        self.assertIn("00:45", times)

    def test_categories_and_level(self):
        rep = janani_like()
        cats = {c["category"]: c["result"] for c in rep["categories"]}
        self.assertEqual(cats["Error & exception handling"], "Strong")
        self.assertEqual(cats["General"], "Weak")
        self.assertEqual(rep["level"]["result"], "MEETS")

    def test_clean_interview_is_clear(self):
        qa = [dict(order=1, is_follow_up=False, category="Python", question="Q?",
                   answer=OWN_ANSWER, scores={}, overall=80, answered_at=at(60))]
        flag = build_human_ai_report(answers=[{"question": 1, "text": OWN_ANSWER}],
                                     liveness={"observed_ms": 120000, "face_ms": 118000,
                                               "blinks": 30, "motion": 40})
        rep = build_integrity(qa=qa, gaze=None, flag=flag, events=[],
                              started_at=START.isoformat())
        self.assertEqual(rep["final"]["status"], "CLEAR")
        self.assertEqual(rep["fusion"], [])


if __name__ == "__main__":
    unittest.main()


class PdfRobustnessTests(unittest.TestCase):
    def test_very_long_answer_does_not_hang_the_pdf(self):
        import time

        from app.services.pdf_report_service import build_report_pdf

        long_answer = ("They are using the pipeline or the model or the data. " * 400).strip()
        qa = [dict(order=1, is_follow_up=False, category="General",
                   question="Explain your project in detail? " * 40,
                   answer=long_answer, scores={}, overall=40, answered_at=at(60))]
        flag = build_human_ai_report(answers=[{"question": 1, "text": long_answer}])
        integ = build_integrity(qa=qa, gaze=None, flag=flag, events=[],
                                started_at=START.isoformat())
        data = {"candidate_name": "X", "status": "completed", "overall_score": 40,
                "skills": {}, "qa": qa, "events": [], "gaze": None,
                "human_ai": flag, "integrity": integ, "started_at": START.isoformat()}
        t = time.time()
        pdf = build_report_pdf(data)
        self.assertTrue(pdf.startswith(b"%PDF"))
        self.assertLess(time.time() - t, 20)
