"""v106: the ID card section is in the report ONLY when the switch is ON."""
from types import SimpleNamespace

from app.services import identity_service
from app.services.pdf_compact_report import _identity_short
from app.services.pdf_report_service import _identity_story


def stored_row():
    return SimpleNamespace(
        id="x", status="failed", attempts=1, updated_at=None,
        id_image=b"a", selfie_image=b"b",
        result={"checked_by": "ai", "face_match": "unsure", "face_match_confidence": 50,
                "reasons": ["The first photo does not look like an identity card."]},
    )


def test_switch_off_hides_a_stored_check():
    summary = identity_service.summary_for_interviewer(stored_row(), False)
    assert summary["required"] is False
    assert summary["has_photos"] is False
    assert _identity_story(summary, {"id": b"a", "selfie": b"b"}, {}) == []
    assert _identity_short(summary, {"id": b"a", "selfie": b"b"}, {}, {}) == []


def test_switch_on_keeps_the_section():
    summary = identity_service.summary_for_interviewer(stored_row(), True)
    assert summary["required"] is True
    assert summary["status"] == "failed"
    assert summary["has_photos"] is True
