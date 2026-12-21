import unittest

from sqlalchemy.exc import OperationalError

from app.database import run_with_db_disconnect_retry
from app.config import Settings


class DatabaseDisconnectRetryTests(unittest.TestCase):
    def test_database_disconnect_defaults_are_safe(self):
        self.assertFalse(
            Settings(
                database_url="sqlite://",
            ).db_pool_pre_ping
        )
        self.assertEqual(
            Settings(
                database_url="sqlite://",
            ).db_pool_recycle,
            1800,
        )
    def test_disconnect_retry_runs_only_after_connection_invalidated(self):
        attempts = 0

        def operation():
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                error = OperationalError("SELECT 1", {}, Exception("server closed"))
                error.connection_invalidated = True
                raise error
            return "connected"

        self.assertEqual(
            run_with_db_disconnect_retry(operation, attempts=2),
            "connected",
        )
        self.assertEqual(attempts, 2)

    def test_disconnect_retry_stops_after_configured_attempt_limit(self):
        attempts = 0

        def operation():
            nonlocal attempts
            attempts += 1
            error = OperationalError("SELECT 1", {}, Exception("server closed"))
            error.connection_invalidated = True
            raise error

        with self.assertRaises(OperationalError):
            run_with_db_disconnect_retry(operation, attempts=3)
        self.assertEqual(attempts, 3)
