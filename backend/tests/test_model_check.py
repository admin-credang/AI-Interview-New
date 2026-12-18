"""v117: a missing OpenAI evaluation model is replaced by one the key can use."""
import unittest
from unittest import mock

from app.services import model_check


class NotFoundError(Exception):
    pass


class FakeModels:
    def __init__(self, available):
        self.available = available

    def retrieve(self, name):
        if name not in self.available:
            raise NotFoundError(name)
        return {"id": name}


class ModelCheck(unittest.TestCase):
    def run_check(self, wanted, available):
        from app.config import settings

        old = settings.openai_evaluation_model
        settings.openai_evaluation_model = wanted
        client = mock.Mock(models=FakeModels(available))
        try:
            with mock.patch.dict("os.environ", {"OPENAI_API_KEY": "sk-test"}), \
                    mock.patch("openai.OpenAI", return_value=client):
                model_check.check_models()
            return settings.openai_evaluation_model
        finally:
            settings.openai_evaluation_model = old

    def test_missing_model_falls_back(self):
        self.assertEqual(self.run_check("gpt-9-nope", {"gpt-4o-mini"}), "gpt-4o-mini")

    def test_good_model_kept(self):
        self.assertEqual(self.run_check("gpt-4.1-mini", {"gpt-4.1-mini", "gpt-4o-mini"}), "gpt-4.1-mini")

    def test_network_error_keeps_model(self):
        class Boom:
            def retrieve(self, name):
                raise ConnectionError("offline")
        from app.config import settings
        old = settings.openai_evaluation_model
        settings.openai_evaluation_model = "gpt-x"
        try:
            with mock.patch.dict("os.environ", {"OPENAI_API_KEY": "sk"}), \
                    mock.patch("openai.OpenAI", return_value=mock.Mock(models=Boom())):
                model_check.check_models()
            self.assertEqual(settings.openai_evaluation_model, "gpt-x")
        finally:
            settings.openai_evaluation_model = old
