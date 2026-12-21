"""v104: screen sharing check - switch, AI verdict cleaning, rate limit,
events + max 2 screenshot photos in the report, report labels."""
import base64
import io
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock
from uuid import uuid4

from app import features
from app.api import hiring
from app.services import screen_check


def jpeg_data_url(size=(1600, 900), noise=False):
    from PIL import Image

    img = Image.new("RGB", size, (240, 240, 240))
    if noise:
        import random

        px = img.load()
        rnd = random.Random(1)
        for x in range(0, size[0], 2):
            for y in range(0, size[1], 2):
                px[x, y] = (rnd.randrange(256), rnd.randrange(256), rnd.randrange(256))
    buf = io.BytesIO()
    img.save(buf, "JPEG", quality=95)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


class FakeQuery:
    def __init__(self, value):
        self.value = value

    def filter(self, *a, **k):
        return self

    def first(self):
        return self.value


class FakeDB:
    def __init__(self, configuration):
        self.configuration = configuration
        self.commits = 0

    def query(self, *a, **k):
        return FakeQuery(self.configuration)

    def commit(self):
        self.commits += 1


def config(screen=True):
    return SimpleNamespace(extra_config={"features": {"screen_share": screen}})


class Switch(unittest.TestCase):
    def test_default_on_and_independent_of_camera(self):
        # v105: ON by default (the lobby asks for the screen)
        self.assertTrue(features.monitoring_policy(SimpleNamespace(extra_config={}))["screen"])
        self.assertTrue(features.monitoring_policy(config(True))["screen"])
        self.assertFalse(features.monitoring_policy(config(False))["screen"])
        # works even when camera monitoring is OFF
        both = SimpleNamespace(extra_config={"proctoring": {"enabled": False}, "features": {"screen_share": True}})
        self.assertTrue(features.monitoring_policy(both)["screen"])

    def test_listed_for_the_interviewer(self):
        keys = [f["key"] for f in features.catalog()]
        self.assertIn("screen_share", keys)


class Verdict(unittest.TestCase):
    def test_flagged_only_when_sure(self):
        sure = screen_check.analyze("x", analyzer=lambda _: {
            "cheating": True, "category": "ai_chat", "app": "ChatGPT", "reason": "chat open", "confidence": 0.92})
        self.assertTrue(sure["flagged"])
        self.assertEqual(screen_check.label(sure), "AI chat tool open (ChatGPT / Gemini / Copilot ...): ChatGPT")
        unsure = screen_check.analyze("x", analyzer=lambda _: {
            "cheating": True, "category": "search", "confidence": 0.3})
        self.assertFalse(unsure["flagged"])

    def test_bad_model_output_is_cleaned(self):
        r = screen_check.analyze("x", analyzer=lambda _: {"cheating": True, "category": "weird", "confidence": "9"})
        self.assertEqual(r["category"], "other")
        self.assertEqual(r["confidence"], 1.0)
        clean = screen_check.analyze("x", analyzer=lambda _: {"cheating": False, "category": "none"})
        self.assertFalse(clean["flagged"])
        self.assertEqual(screen_check.analyze("x", analyzer=lambda _: "nonsense")["flagged"], False)

    def test_rate_limit(self):
        key = f"t:{uuid4()}"
        self.assertTrue(screen_check.allow(key, now=100.0)[0])
        self.assertEqual(screen_check.allow(key, now=101.0), (False, "too_soon"))
        self.assertTrue(screen_check.allow(key, now=100.0 + screen_check.MIN_INTERVAL_S)[0])

    def test_evidence_image_is_shrunk_to_fit(self):
        big = jpeg_data_url(noise=True)
        self.assertGreater(len(big), hiring.MAX_EVIDENCE_IMAGE)
        small = screen_check.evidence_image(big, hiring.MAX_EVIDENCE_IMAGE)
        self.assertIsNotNone(small)
        self.assertLessEqual(len(small), hiring.MAX_EVIDENCE_IMAGE)
        self.assertTrue(small.startswith("data:image/jpeg;base64,"))

    def test_keep_photo_rules(self):
        now = datetime.now(timezone.utc)
        first = {"type": "screen_cheating", "category": "ai_chat", "app": "ChatGPT", "at": now.isoformat()}
        same = {"category": "ai_chat", "app": "ChatGPT"}
        other = {"category": "search", "app": "Google"}
        self.assertTrue(screen_check.keep_photo([], same, now.isoformat(), 2))
        self.assertFalse(screen_check.keep_photo([first], same, (now + timedelta(seconds=20)).isoformat(), 2))
        self.assertTrue(screen_check.keep_photo([first], same, (now + timedelta(seconds=90)).isoformat(), 2))
        self.assertTrue(screen_check.keep_photo([first], other, (now + timedelta(seconds=5)).isoformat(), 2))
        self.assertFalse(screen_check.keep_photo([first, dict(first)], other, now.isoformat(), 2))


class Endpoint(unittest.TestCase):
    def setUp(self):
        self.review = SimpleNamespace(proctoring_events=[], evidence=[])
        self.session = SimpleNamespace(id=uuid4(), interview_id=uuid4())
        patcher = mock.patch.object(hiring, "_get_or_create_review", lambda db, sid: self.review)
        patcher.start()
        self.addCleanup(patcher.stop)
        # no rate limit inside the tests
        rl = mock.patch.object(screen_check, "MIN_INTERVAL_S", 0)
        rl.start()
        self.addCleanup(rl.stop)

    def run_check(self, verdict, screen=True, image=None):
        body = hiring.ScreenCheckRequest(image=image or jpeg_data_url((800, 450)), question=3)
        return hiring._screen_check_result(self.session, body, FakeDB(config(screen)), analyzer=lambda _: verdict)

    def test_switch_off_means_no_check(self):
        res = self.run_check({"cheating": True, "category": "ai_chat", "confidence": 1}, screen=False)
        self.assertFalse(res["enabled"])
        self.assertEqual(self.review.proctoring_events, [])

    def test_clean_screen_saves_nothing(self):
        res = self.run_check({"cheating": False, "category": "none", "confidence": 0.95})
        self.assertTrue(res["checked"])
        self.assertEqual(self.review.proctoring_events, [])
        self.assertEqual(self.review.evidence, [])

    def test_cheating_saves_events_and_max_two_photos(self):
        limit = mock.patch.object(hiring, "SCREEN_EVIDENCE_PHOTOS", 2)  # v119 default is 6; the rule is the same
        limit.start()
        self.addCleanup(limit.stop)
        chat = {"cheating": True, "category": "ai_chat", "app": "ChatGPT", "reason": "ChatGPT answer visible", "confidence": 0.9}
        google = {"cheating": True, "category": "search", "app": "Google", "reason": "search results", "confidence": 0.8}
        notes = {"cheating": True, "category": "notes", "app": "Notepad", "reason": "notes", "confidence": 0.8}
        self.assertTrue(self.run_check(chat)["photo"])
        self.assertFalse(self.run_check(chat)["photo"])      # same app again soon: event only
        self.assertTrue(self.run_check(google)["photo"])     # different app: 2nd photo
        self.assertFalse(self.run_check(notes)["photo"])     # max 2 photos
        events = self.review.proctoring_events
        self.assertEqual(len(events), 4)
        self.assertTrue(all(e["type"] == "screen_cheating" for e in events))
        self.assertIn("ChatGPT", events[0]["detail"])
        photos = [e for e in self.review.evidence if e["type"] == "screen_cheating"]
        self.assertEqual(len(photos), 2)
        self.assertEqual([p["app"] for p in photos], ["ChatGPT", "Google"])
        self.assertEqual(photos[0]["question"], 3)
        for p in photos:
            self.assertLessEqual(len(p["image"]), hiring.MAX_EVIDENCE_IMAGE)

    def test_candidate_never_gets_the_verdict(self):
        res = self.run_check({"cheating": True, "category": "ai_chat", "confidence": 0.9})
        self.assertNotIn("category", res)
        self.assertNotIn("cheating", res)

    def test_model_error_never_breaks_the_interview(self):
        body = hiring.ScreenCheckRequest(image=jpeg_data_url((400, 300)))

        def boom(_):
            raise RuntimeError("api down")

        res = hiring._screen_check_result(self.session, body, FakeDB(config()), analyzer=boom)
        self.assertFalse(res["checked"])

    def test_events_accepted_by_monitoring_endpoint(self):
        for t in ("screen_share_started", "screen_share_stopped", "screen_share_denied",
                  "screen_not_entire", "extra_monitor"):
            hiring.MonitoringEventRequest(type=t)


class ReportLabels(unittest.TestCase):
    def test_labels_and_rank(self):
        from app.services.integrity_report_service import RISK_EVENTS, SNAPSHOT_LABELS, STRONG_TYPES
        from app.services.pdf_compact_report import PHOTO_RANK
        from app.services.pdf_report_service import EVENT_LABELS, INFO_EVENTS

        self.assertIn("screen_cheating", EVENT_LABELS)
        self.assertIn("screen_cheating", SNAPSHOT_LABELS)
        self.assertIn("screen_cheating", STRONG_TYPES)
        self.assertIn("screen_share_stopped", RISK_EVENTS)
        self.assertEqual(PHOTO_RANK["screen_cheating"], 0)
        self.assertIn("screen_share_started", INFO_EVENTS)

    def test_pdf_photo_picker_keeps_both_screen_photos(self):
        from app.services.pdf_compact_report import pick_photos

        img = jpeg_data_url((400, 300))
        items = [
            {"type": "screen_cheating", "question": 2, "at": "2026-01-01T10:00:00+00:00", "image": img},
            {"type": "screen_cheating", "question": 4, "at": "2026-01-01T10:05:00+00:00", "image": img},
            {"type": "looking_down", "question": 2, "at": "2026-01-01T10:01:00+00:00", "image": img},
        ]
        chosen, _ = pick_photos(items)
        self.assertEqual(sum(1 for e in chosen if e["type"] == "screen_cheating"), 2)


if __name__ == "__main__":
    unittest.main()


class TabLeftAndGrouping(Endpoint):
    """v119: leaving the coding test always keeps a screen photo; events carry the app."""

    def run_tab_left(self, verdict):
        body = hiring.ScreenCheckRequest(image=jpeg_data_url((800, 450)), question=None, reason="tab_left")
        return hiring._screen_check_result(self.session, body, FakeDB(config(True)), analyzer=lambda _: verdict)

    def test_tab_left_keeps_photo_even_when_clean(self):
        res = self.run_tab_left({"cheating": False, "category": "none", "confidence": 0.9})
        self.assertTrue(res["photo"])
        photo = self.review.evidence[-1]
        self.assertEqual(photo["type"], "tab_left_screen")
        self.assertIn("Left the coding test", photo["detail"])
        self.assertEqual(self.review.proctoring_events, [])

    def test_tab_left_with_chatgpt(self):
        res = self.run_tab_left({"cheating": True, "category": "ai_chat", "app": "ChatGPT", "reason": "code answer", "confidence": 0.9})
        self.assertTrue(res["photo"])
        self.assertEqual(self.review.proctoring_events[-1]["app"], "ChatGPT")
        self.assertIn("after leaving the coding test", self.review.proctoring_events[-1]["detail"])
        self.assertEqual(self.review.evidence[-1]["app"], "ChatGPT")

    def test_tab_left_skips_rate_gap(self):
        mock.patch.object(screen_check, "MIN_INTERVAL_S", 999).start()
        self.addCleanup(mock.patch.stopall)
        clean = {"cheating": False, "category": "none", "confidence": 0.9}
        self.assertTrue(self.run_tab_left(clean)["checked"])
        self.assertTrue(self.run_tab_left(clean)["checked"])

    def test_events_have_app(self):
        self.run_check({"cheating": True, "category": "search", "app": "Google", "reason": "results", "confidence": 0.8})
        self.assertEqual(self.review.proctoring_events[-1]["app"], "Google")


class ScreenGroupPdf(unittest.TestCase):
    def test_grouped_section(self):
        from io import BytesIO
        from reportlab.platypus import SimpleDocTemplate
        from app.services import pdf_compact_report as pcr
        from app.services.pdf_report_service import _styles
        img = jpeg_data_url((320, 180))
        data = {"started_at": "2026-12-17T08:45:00+00:00",
                "events": [
                    {"type": "screen_cheating", "app": "ChatGPT", "category": "ai_chat", "detail": "x", "at": "2026-12-17T08:46:00+00:00"},
                    {"type": "screen_cheating", "app": "ChatGPT", "category": "ai_chat", "detail": "x", "at": "2026-12-17T08:47:00+00:00"},
                    {"type": "screen_cheating", "detail": "AI chat tool open (ChatGPT / Gemini / Copilot ...): Ask Gemini - Browser tab", "at": "2026-12-17T08:45:28+00:00"},
                    {"type": "coding_tab_left", "at": "2026-12-17T08:58:00+00:00"},
                ],
                "evidence": [
                    {"type": "screen_cheating", "app": "ChatGPT", "category": "ai_chat", "image": img, "at": "2026-12-17T08:46:00+00:00", "detail": "chat"},
                    {"type": "tab_left_screen", "app": "", "category": "left_test", "image": img, "at": "2026-12-17T08:58:01+00:00", "detail": "Left the coding test"},
                    {"type": "phone_detected", "image": img, "at": "2026-12-17T08:50:00+00:00"},
                ]}
        flow = pcr._screen_apps_short(data, pcr._ig_styles(), _styles())
        text = " ".join(getattr(f, "text", "") for f in flow)
        for f in flow:
            for sub in getattr(f, "_content", []) or []:
                text += " " + getattr(sub, "text", "")
        self.assertIn("ChatGPT", text)
        self.assertIn("Ask Gemini", text)
        self.assertIn("Left the coding test 1 time", text)
        buf = BytesIO()
        SimpleDocTemplate(buf).build(flow)
        self.assertTrue(buf.getvalue().startswith(b"%PDF"))
        # the phone photo stays in "Evidence photos"; screen photos are not repeated there
        chosen = pcr._photos_short(data, pcr._ig_styles(), _styles())
        self.assertTrue(chosen)
