"""v125: recruitment APIs through the REAL app (with its /api prefix middleware).

Earlier tests mounted the routers on a bare FastAPI app, which hid that
main.py strips "/api" from paths - every /api/companies call became 404.
"""
import unittest

from fastapi.testclient import TestClient


class RealAppRouting(unittest.TestCase):
    def test_recruitment_paths_are_not_stripped(self):
        from app.main import app

        c = TestClient(app)
        for path in ("/api/companies", "/api/jobs", "/api/candidates", "/api/applications", "/api/ai-inbox",
                     "/api/schedules", "/api/recruit-notifications/unread-count", "/api/offers", "/api/onboarding",
                     "/api/recruit-reports", "/api/portal/overview", "/api/pipeline/stages?company_id=00000000-0000-0000-0000-000000000000"):
            r = c.get(path)
            self.assertIn(r.status_code, (401, 403), f"{path} -> {r.status_code} (must reach the router, not 404)")

    def test_old_api_prefix_still_works(self):
        from app.main import app

        r = TestClient(app).get("/api/health")
        self.assertNotEqual(r.status_code, 404)


if __name__ == "__main__":
    unittest.main()
