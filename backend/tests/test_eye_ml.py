"""ML eye movement (Random Forest, ML_Eye_Movement_RF port): tracker rules + train / predict + report."""
import math
import random
import unittest

from app.services import eye_ml


def fake_features(x, y, rnd):
    """22 numbers that move with the gaze (X / Y cm) - enough for the forest to learn."""
    base = [0.0] * 22
    base[0] = base[6] = base[12] = x / 30.0 + rnd.gauss(0, 0.003)   # iris_h (left, right, mean)
    base[1] = base[7] = base[13] = y / 19.0 + rnd.gauss(0, 0.003)   # iris_v
    for i in (2, 8, 14):
        base[i] = 0.5 + y / 40.0
    for i in (3, 9, 15):
        base[i] = 0.3
    for i in (4, 10):
        base[i] = 0.3
    for i in (5, 11):
        base[i] = 0.2
    base[21] = 0.12
    return base


class Tracker(unittest.TestCase):
    def test_project_rules(self):
        t = eye_ml.RepeatedReadingTracker()
        seq = [("CENTER", 0, 0)] * 3 + [("TOP_LEFT", -10, -6)] * 5 + [("CENTER", 0, 0)] * 60 + \
              [("TOP_LEFT", -10.5, -6.2)] * 5 + [("CENTER", 0, 0)] * 2
        out = []
        for i, (d, x, y) in enumerate(seq):
            c = t.update(x, y, d, i * 0.1)
            if c:
                out.append(c)
        self.assertEqual(len(t.occurrences), 2)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]["result"], "MATCH")
        self.assertEqual(t.summary()["match"], 1)

    def test_gap_too_short_and_zone_change(self):
        t = eye_ml.RepeatedReadingTracker()
        seq = [("CENTER", 0, 0), ("TOP", 0, -5), ("CENTER", 0, 0), ("TOP", 0, -5), ("CENTER", 0, 0),
               ("LEFT", -9, 0), ("TOP_LEFT", -9, -5), ("CENTER", 0, 0)]
        for i, (d, x, y) in enumerate(seq):
            t.update(x, y, d, i * 0.5)
        self.assertEqual(t.comparisons, [])           # 2nd TOP only 0.5 s after the 1st
        self.assertEqual([o["zone"] for o in t.occurrences], ["TOP", "TOP"])  # LEFT -> TOP_LEFT discarded


class TrainPredict(unittest.TestCase):
    def setUp(self):
        if not eye_ml.status()["enabled"]:
            self.skipTest("scikit-learn not installed")

    def test_train_then_predict(self):
        rnd = random.Random(1)
        samples, tid = [], 0
        for y in (-8, -4, 0, 4, 8):
            for x in (-12, -6, 0, 6, 12):
                samples += [{"f": fake_features(x, y, rnd), "x": x, "y": y, "target": tid} for _ in range(6)]
                tid += 1
        res = eye_ml.train("test-key", samples, 30, 19)
        self.assertTrue(res["ok"], res)
        self.assertIn("accuracy", res["metrics"])
        frames, t = [], 1_000_000.0
        for (x, y, s) in [(0, 0, 2), (-12, -8, 2), (0, 0, 7), (-12, -8, 2), (0, 0, 2)]:
            for _ in range(int(s * 10)):
                frames.append({"t": t, "status": "OK", "f": fake_features(x, y, rnd), "tag": 1})
                t += 100
        frames.append({"t": t, "status": "BLINK", "f": None})
        out = eye_ml.frames("test-key", frames, want_summary=True)
        s = out["summary"]
        self.assertEqual(s["frames"], len(frames))
        self.assertGreaterEqual(s["detected"], 2)
        self.assertGreaterEqual(len(s["occurrences"]), 2)
        self.assertTrue(any(r["status"] == "Held" for r in s["records"]))
        # v87 live screen map: the latest prediction (blink = held) comes back with every batch
        live = out["live"]
        self.assertTrue(live["held"])
        self.assertIn(live["dir"], eye_ml.DIRECTIONS)
        for k in ("x", "y", "raw_x", "raw_y", "conf"):
            self.assertIsInstance(live[k], float)

    def test_too_few_samples(self):
        res = eye_ml.train("test-few", [{"f": [0.0] * 22, "x": 0, "y": 0, "target": 0}], 30, 19)
        self.assertFalse(res.get("ok"))

    def test_report_section(self):
        from io import BytesIO
        from reportlab.lib.pagesizes import A4
        from reportlab.lib.styles import getSampleStyleSheet
        from reportlab.platypus import SimpleDocTemplate
        from app.services.eye_ml_report import eye_ml_story, summary_line
        self.test_train_then_predict()
        s = eye_ml.summary("test-key")
        story = eye_ml_story(s, {"h2": getSampleStyleSheet()["Heading2"]})
        buf = BytesIO()
        SimpleDocTemplate(buf, pagesize=A4).build(story)
        self.assertTrue(buf.getvalue().startswith(b"%PDF"))
        self.assertIn("Random Forest", summary_line(s))
        self.assertEqual(eye_ml_story({"trained": False}, {}), [])
        # v87 screen map drawing (draw_screen_map of the project)
        from reportlab.graphics.shapes import Drawing
        from app.services.eye_ml_report import screen_map_drawing
        self.assertTrue(any(isinstance(f, Drawing) for f in eye_ml_story(s, {"h2": getSampleStyleSheet()["Heading2"]})))
        d = screen_map_drawing({"screen_cm": [30, 19], "directions": [{"dir": "CENTER", "pct": 70}, {"dir": "TOP_LEFT", "pct": 30}],
                                "records": [{"x": -9, "y": -6}], "comparisons": [{"result": "MATCH", "first": {"x_cm": -9, "y_cm": -6},
                                                                                   "second": {"x_cm": -9.5, "y_cm": -6.2}}]}, 300)
        self.assertAlmostEqual(d.height - 16, 300 * 19 / 30)


if __name__ == "__main__":
    unittest.main()
