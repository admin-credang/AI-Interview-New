"""YOLO object & person check (port of AI_CHEATING_DETECTION): alert rules,
the feature switch, and a real model run when the server has the packages."""
import base64
import io
import unittest
from types import SimpleNamespace

from app import features
from app.services import object_detection as od


def det(persons=(), phones=(), objects=()):
    mk = lambda name, box, c: {"bbox": list(box), "confidence": c, "class_name": name}
    return {
        "persons": [mk("person", b, 0.8) for b in persons],
        "phones": [mk("cell phone", b, 0.6) for b in phones],
        "objects": [mk("cell phone", b, 0.6) for b in phones] + [mk(n, b, 0.5) for n, b in objects],
    }


SIZE = (640, 480)
ME = (150, 60, 500, 480)


class AlertRules(unittest.TestCase):
    def test_phone_needs_two_pictures_then_cooldown(self):
        st = od.AlertState()
        d = det(persons=[ME], phones=[(300, 300, 360, 400)])
        self.assertEqual(st.check(d, SIZE), [])              # 1st picture: smoothing
        a = st.check(d, SIZE)                                  # 2nd picture: alert
        self.assertEqual([x["type"] for x in a], ["phone_detected"])
        self.assertEqual(a[0]["level"], "HIGH")
        self.assertEqual(st.check(d, SIZE), [])               # cooldown

    def test_phone_and_looking_down(self):
        st = od.AlertState()
        d = det(persons=[ME], phones=[(300, 300, 360, 400)])
        st.check(d, SIZE, "down")
        a = st.check(d, SIZE, "down")
        self.assertEqual(a[0]["message"], "Phone + Looking Down")

    def test_extra_person_and_objects(self):
        st = od.AlertState()
        d = det(persons=[ME, (0, 100, 140, 480)], objects=[("book", (20, 380, 120, 470)), ("bottle", (500, 300, 540, 400))])
        st.check(d, SIZE)
        types = {x["type"]: x for x in st.check(d, SIZE)}
        self.assertIn("multiple_faces", types)
        self.assertIn("object_detected", types)
        self.assertEqual(types["object_detected"]["message"], "Book / notes")   # a bottle is only listed

    def test_small_far_person_is_ignored_and_persons_can_be_off(self):
        st = od.AlertState()
        d = det(persons=[ME, (600, 10, 630, 45)])          # a tiny person (poster / photo)
        st.check(d, SIZE)
        self.assertEqual(st.check(d, SIZE), [])
        st2 = od.AlertState()
        d2 = det(persons=[ME, (0, 100, 140, 480)])
        st2.check(d2, SIZE, count_persons=False)
        self.assertEqual(st2.check(d2, SIZE, count_persons=False), [])

    def test_alert_resets_when_the_thing_is_gone(self):
        st = od.AlertState()
        with_phone = det(persons=[ME], phones=[(300, 300, 360, 400)])
        st.check(with_phone, SIZE)
        st.check(det(persons=[ME]), SIZE)                  # gone -> counter reset
        self.assertEqual(st.check(with_phone, SIZE), [])


class FeatureSwitch(unittest.TestCase):
    def test_switch(self):
        on = SimpleNamespace(extra_config={"proctoring": {"enabled": True}})
        off = SimpleNamespace(extra_config={"proctoring": {"enabled": True}, "features": {"object_detection": False}})
        none = SimpleNamespace(extra_config={"proctoring": {"enabled": False}})
        self.assertTrue(features.monitoring_policy(on)["objects"])
        self.assertFalse(features.monitoring_policy(off)["objects"])
        self.assertFalse(features.monitoring_policy(none)["objects"])


class ModelRun(unittest.TestCase):
    def test_check_picture_runs_or_says_disabled(self):
        try:
            from PIL import Image
        except Exception:
            self.skipTest("pillow not installed")
        buf = io.BytesIO()
        Image.new("RGB", (320, 240), (200, 200, 200)).save(buf, "JPEG")
        url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
        res = od.check_picture("test-blank", url)
        if not res["enabled"]:
            self.assertTrue(res["reason"])                 # missing package / model is reported, no crash
            return
        self.assertEqual(res["alerts"], [])
        self.assertEqual(res["persons"], 0)


if __name__ == "__main__":
    unittest.main()
