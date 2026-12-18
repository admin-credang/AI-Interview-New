"""v96: a dropped database connection gives a clean 503 the browser retries (no crash)."""
import os
import unittest

os.environ.setdefault("DATABASE_URL", "sqlite:///./t.db")
os.environ.setdefault("SECRET_KEY", "x1234567890abcdefabcdefabcdefabcdef")

from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from app.database import is_db_disconnect
from app.main import app


@app.get("/__test_db_drop")
def _drop():
    raise OperationalError("SELECT 1", {}, Exception("server closed the connection unexpectedly"))


class DbReconnect(unittest.TestCase):
    def test_detects_disconnect(self):
        self.assertTrue(is_db_disconnect(OperationalError("x", {}, Exception("server closed the connection unexpectedly"))))
        self.assertFalse(is_db_disconnect(OperationalError("x", {}, Exception("syntax error at or near"))))

    def test_detects_supabase_pooler_ssl_eof(self):
        msg = ('connection to server at "aws-0-ap-southeast-1.pooler.supabase.com" (64:ff9b::344d:921f), '
               "port 5432 failed: SSL error: unexpected eof while reading")
        self.assertTrue(is_db_disconnect(OperationalError("x", {}, Exception(msg))))
        self.assertTrue(is_db_disconnect(OperationalError("x", {}, Exception("FATAL: Max client connections reached"))))

    def test_detects_no_internet_dns_failure(self):
        msg = ('could not translate host name "aws-0-ap-southeast-1.pooler.supabase.com" '
               "to address: Name or service not known")
        self.assertTrue(is_db_disconnect(OperationalError("x", {}, Exception(msg))))

    def test_clean_503(self):
        r = TestClient(app, raise_server_exceptions=False).get("/__test_db_drop")
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["code"], "db_reconnect")


from unittest import mock

from sqlalchemy.exc import TimeoutError as PoolTimeout


@app.get("/__test_pool_full")
def _pool_full():
    raise PoolTimeout("QueuePool limit of size 4 overflow 4 reached, connection timed out, timeout 20")


class DbStorm(unittest.TestCase):
    """v114: one dropped connection must not reset the pool again and again."""

    def test_pool_reset_is_throttled(self):
        import app.main as main
        import app.database as database

        main._DB_RESET["at"] = 0.0
        client = TestClient(app, raise_server_exceptions=False)
        with mock.patch.object(database.engine, "dispose") as dispose:
            for _ in range(10):
                self.assertEqual(client.get("/__test_db_drop").status_code, 503)
        self.assertEqual(dispose.call_count, 1)

    def test_pool_full_is_clean_503(self):
        r = TestClient(app, raise_server_exceptions=False).get("/__test_pool_full")
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["code"], "db_busy")
        self.assertEqual(r.headers.get("retry-after"), "2")
