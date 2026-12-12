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

    def test_clean_503(self):
        r = TestClient(app, raise_server_exceptions=False).get("/__test_db_drop")
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["code"], "db_reconnect")
