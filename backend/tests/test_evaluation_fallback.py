"""AI evaluation must never stop the interview when OpenAI fails."""
import unittest
from unittest import mock

from app.services import evaluation_service as ev


class EvaluationFallback(unittest.TestCase):
    def setUp(self):
        self.sleep = mock.patch("time.sleep").start()
        self.addCleanup(mock.patch.stopall)

    def call(self, answer="I used pandas to clean the data."):
        return ev.evaluate_answer(
            question="How do you clean data?",
            answer=answer,
            difficulty="medium",
            knowledge_expectation="intermediate",
        )

    def test_retries_then_succeeds(self):
        good = {k: 70 for k in ev.REQUIRED_FIELDS}
        good.update(feedback_text="ok", follow_up_required=False, follow_up_question=None)
        with mock.patch.object(ev, "_evaluate_answer_once", side_effect=[RuntimeError("timeout"), good]) as once:
            out = self.call()
        self.assertEqual(once.call_count, 2)
        self.assertEqual(out["overall_score"], 70)

    def test_fallback_after_all_failures(self):
        with mock.patch.object(ev, "_evaluate_answer_once", side_effect=RuntimeError("Connection error")) as once:
            out = self.call()
        self.assertEqual(once.call_count, ev.EVALUATION_ATTEMPTS)
        for field in ev.REQUIRED_FIELDS:
            self.assertIn(field, out)
        self.assertTrue(out["evaluation_fallback"])
        self.assertFalse(out["follow_up_required"])
        self.assertIn("review it manually", out["feedback_text"])

    def test_quota_error_not_retried(self):
        err = RuntimeError("Error code: 429 - insufficient_quota")
        with mock.patch.object(ev, "_evaluate_answer_once", side_effect=err) as once:
            out = self.call("I don't know")
        self.assertEqual(once.call_count, 1)
        self.assertEqual(out["overall_score"], ev.FALLBACK_SKIP_SCORE)

    def test_empty_answer_still_raises(self):
        with self.assertRaises(ValueError):
            self.call("   ")


class TranscriptionQuota(unittest.TestCase):
    def test_stops_after_first_quota_error(self):
        from app.services import transcription_service as ts
        err = RuntimeError("Error code: 429 - insufficient_quota credit_balance_exhausted")
        with mock.patch.object(ts, "_transcribe_with", side_effect=err) as tw:
            with self.assertRaises(RuntimeError):
                ts._best_transcript(
                    b"x" * ts.MIN_AUDIO_BYTES,
                    "answer.webm",
                    "audio/webm",
                )
        self.assertEqual(tw.call_count, 1)
        # the next answers skip OpenAI for a while (no waiting)
        with mock.patch.object(ts, "_transcribe_with") as tw2:
            with self.assertRaises(RuntimeError):
                ts._best_transcript("y.webm")
        self.assertEqual(tw2.call_count, 0)
        ts._ACCOUNT_DOWN_UNTIL = 0.0


if __name__ == "__main__":
    unittest.main()
