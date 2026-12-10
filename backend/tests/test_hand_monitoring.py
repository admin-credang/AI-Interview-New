"""Hand movement monitoring: events reach the flag, the per-question
answer check and the monitoring summary; the feature has its own switch."""
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from app import features
from app.services.human_ai_service import build_human_ai_report
from app.services.integrity_report_service import build_integrity

START = datetime(2026, 12, 2, 9, 0, tzinfo=timezone.utc)


def at(m, s=0):
    return (START + timedelta(minutes=m, seconds=s)).isoformat()


QA = [
    {"question": "Introduce yourself", "answer": "I am Ravi, I work on Python and data projects for two years now.",
     "is_follow_up": False, "answered_at": at(2), "category": "communication"},
    {"question": "What is a Python decorator?",
     "answer": "A decorator is a function that wraps another function, so I can add logging or timing "
               "without changing the original code, I used it for retry logic in my project.",
     "is_follow_up": False, "answered_at": at(5), "category": "technical"},
]
HANDS = {"observed_ms": 300000, "hand_ms": 150000, "near_face": 1, "repeated": 2, "below_frame": 1}
EVENTS = [
    {"type": "repeated_hand_movement", "at": at(3, 10)},
    {"type": "hands_below_frame", "at": at(4, 0)},
    {"type": "hand_near_face", "at": at(4, 30)},
]


def build():
    flag = build_human_ai_report(events=EVENTS, liveness={"observed_ms": 300000, "face_ms": 290000,
                                                          "blinks": 80, "motion": 120,
                                                          "hands": HANDS},
                                 answers=[{"question": i + 1, "text": q["answer"], "q": q["question"]}
                                          for i, q in enumerate(QA)], camera_required=True)
    integ = build_integrity(qa=QA, gaze=None, flag=flag, events=EVENTS, evidence=[],
                            started_at=START.isoformat(), liveness={"hands": HANDS,
                                                                    "observed_ms": 300000})
    return flag, integ


class HandMonitoring(unittest.TestCase):
    def test_flag_signal(self):
        flag, _ = build()
        sig = next(s for s in flag["signals"] if s["key"] == "hands")
        self.assertEqual(sig["status"], "warn")
        self.assertIn("not proof", sig["detail"])
        self.assertNotEqual(flag["verdict"], "AI_SUSPECTED")  # hands alone never = AI

    def test_per_question_and_summary(self):
        _, integ = build()
        q2 = next(r for r in integ["questions"] if r["label"] == "Q2")
        self.assertEqual(q2["who"], "Check")
        self.assertIn("Hands:", q2["eyes_text"])
        self.assertTrue(any(l.startswith("Hand movement:") for l in integ["monitoring_lines"]))

    def test_feature_switch(self):
        on = SimpleNamespace(extra_config={"proctoring": {"enabled": True}})
        off = SimpleNamespace(extra_config={"proctoring": {"enabled": True},
                                            "features": {"hand_monitoring": False}})
        no_monitoring = SimpleNamespace(extra_config={"proctoring": {"enabled": False}})
        # v85: hand monitoring is switched off for now - the policy always says False
        self.assertFalse(features.monitoring_policy(on)["hand"])
        self.assertFalse(features.monitoring_policy(off)["hand"])
        self.assertFalse(features.monitoring_policy(no_monitoring)["hand"])


if __name__ == "__main__":
    unittest.main()
