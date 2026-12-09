import json
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import uuid4

from app.api import dialogflow_webhook
from app.services import question_service
from app.services.interview_service import is_interview_complete
from app.models.question import Question


class MainQuestionCountTests(unittest.TestCase):
    COUNTS = (2, 3, 5, 7, 10)

    def test_generation_and_persistence_respect_configured_count(self):
        for count in self.COUNTS:
            with self.subTest(count=count):
                generated_data = [
                    {
                        "question": f"Unique question {index}",
                        "category": "technical",
                        "difficulty": "medium",
                        "type": "technical",
                    }
                    for index in range(1, count + 1)
                ]
                with patch.object(question_service, "client") as client:
                    client.responses.create.return_value = SimpleNamespace(
                        output_text=json.dumps(generated_data)
                    )

                    questions = question_service.generate_questions(
                        interview_title="Software Engineer",
                        interview_description=None,
                        difficulty="medium",
                        knowledge_expectation="intermediate",
                        construct_from_answers=True,
                        extra_config={"question_count": count},
                    )

                prompt = client.responses.create.call_args.kwargs["input"]
                self.assertIn(
                    f"Generate exactly {count} unique MAIN interview",
                    prompt,
                )
                self.assertEqual(len(questions), count)
                self.assertEqual(
                    len({question["question"] for question in questions}),
                    count,
                )

                db = MagicMock()
                (
                    db.query.return_value.filter.return_value
                    .order_by.return_value.all.return_value
                ) = []
                saved = question_service.save_generated_questions(
                    db=db,
                    session_id=uuid4(),
                    questions=questions,
                    expected_count=count,
                )

                self.assertEqual(
                    [question.question_order for question in saved],
                    list(range(1, count + 1)),
                )
                self.assertEqual(db.add.call_count, count)

    def test_resume_questions_remain_additional_to_configured_count(self):
        for count in self.COUNTS:
            with self.subTest(count=count):
                self.assertEqual(
                    question_service.expected_question_count(
                        "candidate resume",
                        {"question_count": count},
                    ),
                    count + question_service.RESUME_EXTRA_QUESTIONS,
                )

    def test_existing_question_retrieval_keeps_the_configured_full_set(self):
        for count in self.COUNTS:
            with self.subTest(count=count):
                questions = [
                    SimpleNamespace(category="technical")
                    for _ in range(count)
                ]
                interview = SimpleNamespace(title="Software Engineer")
                configuration = SimpleNamespace(
                    extra_config={"question_count": count}
                )
                db = MagicMock()

                def query(model):
                    result = MagicMock()
                    if model is Question:
                        (
                            result.filter.return_value
                            .order_by.return_value.all.return_value
                        ) = questions
                    else:
                        result.filter.return_value.first.return_value = (
                            SimpleNamespace()
                        )
                    return result

                db.query.side_effect = query
                with (
                    patch.object(
                        dialogflow_webhook,
                        "ensure_interview_configuration",
                        return_value=(interview, configuration),
                    ),
                    patch(
                        "app.services.resume_service.resume_text_for",
                        return_value="",
                    ),
                ):
                    returned = dialogflow_webhook.ensure_interview_questions(
                        db,
                        SimpleNamespace(
                            id=uuid4(),
                            candidate_id=uuid4(),
                        ),
                    )

                self.assertEqual(returned, questions)

    def test_invalid_or_missing_count_uses_existing_default(self):
        for extra_config in (
            None,
            {},
            {"question_count": 0},
            {"question_count": 51},
            {"question_count": "invalid"},
            {"question_count": True},
            {"question_count": 2.5},
            {"question_count": float("inf")},
            [],
        ):
            with self.subTest(extra_config=extra_config):
                self.assertEqual(
                    question_service.expected_question_count("", extra_config),
                    question_service.QUESTION_COUNT,
                )

    def test_completion_uses_all_saved_main_questions(self):
        session_id = uuid4()

        for count in self.COUNTS:
            with self.subTest(count=count):
                for current_question, expected in (
                    (min(6, count), False),
                    (count + 1, True),
                ):
                    session_query = MagicMock()
                    session_query.filter.return_value.first.return_value = (
                        SimpleNamespace(current_question=current_question)
                    )
                    question_query = MagicMock()
                    question_query.filter.return_value.count.return_value = count
                    db = MagicMock()
                    db.query.side_effect = [
                        session_query,
                        question_query,
                    ]

                    self.assertEqual(
                        is_interview_complete(db, session_id),
                        expected,
                    )


if __name__ == "__main__":
    unittest.main()
