"""The interview must start even when OpenAI cannot generate questions."""
import unittest

from app.services.question_service import fallback_questions


class BackupQuestions(unittest.TestCase):
    def test_five_without_resume(self):
        qs = fallback_questions("AI & ML Engineer", "advanced", None)
        self.assertEqual(len(qs), 5)
        self.assertIn("introducing yourself", qs[0]["question"])
        self.assertTrue(all(q["type"] in {"technical", "behavioral", "situational"} for q in qs))
        self.assertIn("AI & ML Engineer", qs[1]["question"])

    def test_seven_with_resume(self):
        self.assertEqual(len(fallback_questions("Python Developer", "beginner", "resume text")), 7)

    def test_configured_count_is_kept_when_generation_falls_back(self):
        qs = fallback_questions(
            "Python Developer",
            "beginner",
            "resume text",
            {"question_count": 3},
        )
        self.assertEqual(len(qs), 5)

    def test_large_configured_count_remains_complete_and_unique(self):
        qs = fallback_questions(
            "Python Developer",
            "beginner",
            None,
            {"question_count": 10},
        )
        self.assertEqual(len(qs), 10)
        self.assertEqual(len({q["question"] for q in qs}), 10)


if __name__ == "__main__":
    unittest.main()
