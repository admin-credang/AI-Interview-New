"""Repeated reading pattern (AI_CHEATING_DETECTION port): report section + liveness storage."""
import json
import unittest

from app.services import reading_pattern_report as rpr

RP = {
    "config": {"tolX": 2, "tolY": 2, "tolD": 2, "minGapS": 5, "maxGapS": 300, "screenW": 34.5, "screenH": 19.4},
    "total": 2, "matches": 1, "noMatch": 1,
    "comparisons": [
        {"zone": "TOP_LEFT", "ref": {"x": -9.59, "y": -4.83, "dist": 10.76, "dur": 3.05, "start": 1000, "end": 4050},
         "occ": {"x": -9.34, "y": -4.89, "dist": 10.52, "dur": 3.03, "start": 14550, "end": 17580},
         "dX": 0.25, "dY": -0.06, "dD": -0.24, "gap": 10.5, "match": True, "xOk": True, "yOk": True, "lo": 8.76, "hi": 12.76},
        {"zone": "TOP_LEFT", "ref": {"x": -9.59, "y": -4.83, "dist": 10.76, "dur": 3.05, "start": 1000, "end": 4050},
         "occ": {"x": -12.52, "y": -4.33, "dist": 13.29, "dur": 3.0, "start": 19500, "end": 22500},
         "dX": -2.93, "dY": 0.5, "dD": 2.53, "gap": 15.5, "match": False, "xOk": False, "yOk": True, "lo": 8.76, "hi": 12.76},
    ],
    "occurrences": [
        {"id": 1, "zone": "TOP_LEFT", "n": 1, "x": -9.59, "y": -4.83, "dist": 10.76, "start": 1000, "end": 4050, "dur": 3.05, "samples": 31, "status": "STORED (1st)", "tag": 1},
        {"id": 2, "zone": "TOP_LEFT", "n": 2, "x": -9.34, "y": -4.89, "dist": 10.52, "start": 14550, "end": 17580, "dur": 3.03, "samples": 30, "status": "COMPARED - MATCH", "tag": 2},
    ],
}


class ReadingPatternReport(unittest.TestCase):
    def test_summary_line(self):
        self.assertIn("1 MATCH", rpr.summary_line(RP))
        self.assertIsNone(rpr.summary_line(None))

    def test_story_builds_a_pdf(self):
        from io import BytesIO
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.platypus import SimpleDocTemplate
        st = {"h2": getSampleStyleSheet()["Heading2"]}
        story = rpr.reading_pattern_story(RP, st, "1970-01-01T00:00:00+00:00")
        self.assertTrue(story)
        buf = BytesIO()
        SimpleDocTemplate(buf, pagesize=A4).build(story)
        self.assertTrue(buf.getvalue().startswith(b"%PDF"))
        self.assertEqual(rpr.reading_pattern_story({}, st), [])

    def test_liveness_request_accepts_it(self):
        from app.api.hiring import LivenessRequest
        body = LivenessRequest(observed_ms=1000, reading_pattern=json.loads(json.dumps(RP)))
        self.assertEqual(body.model_dump()["reading_pattern"]["matches"], 1)


class LivenessKeepsEyeData(unittest.TestCase):
    """v95: a liveness flush without reading_pattern must not delete the saved one."""

    def _post(self, old, body):
        from types import SimpleNamespace
        from unittest.mock import patch
        from uuid import uuid4

        from app.api import hiring
        from app.api.hiring import LivenessRequest

        review = SimpleNamespace(liveness=old)
        db = SimpleNamespace(commit=lambda: None)
        with patch.object(hiring, "_own_session", return_value=SimpleNamespace(id=uuid4())), \
                patch.object(hiring, "_get_or_create_review", return_value=review):
            hiring.liveness_summary(uuid4(), LivenessRequest(**body), db=db, current_user=None)
        return review.liveness

    def test_flush_without_reading_pattern_keeps_it(self):
        saved = {"frames": 900, "occurrences": [], "why": "calibration skipped"}
        out = self._post({"observed_ms": 5000, "reading_pattern": saved}, {"observed_ms": 9000})
        self.assertEqual(out["reading_pattern"]["frames"], 900)

    def test_bigger_running_total_wins(self):
        out = self._post({"observed_ms": 5000, "reading_pattern": {"frames": 900, "occurrences": []}},
                         {"observed_ms": 9000, "reading_pattern": {"frames": 1500, "occurrences": []}})
        self.assertEqual(out["reading_pattern"]["frames"], 1500)
        # a reloaded page starts again from 0 -> the older, bigger one stays
        out = self._post(out, {"observed_ms": 1000, "reading_pattern": {"frames": 40, "occurrences": []}})
        self.assertEqual(out["reading_pattern"]["frames"], 1500)


if __name__ == "__main__":
    unittest.main()
