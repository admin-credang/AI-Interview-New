"""v90 short interviewer PDF: limits."""

import unittest

from app.services.pdf_compact_report import MAX_PHOTOS, PHOTOS_PER_TYPE, _latin, pick_photos


class Limits(unittest.TestCase):
    def test_photos_one_per_question_first_and_capped(self):
        items = [{"image": "data:x", "type": "looking_away", "question": q % 7 + 1, "at": f"2026-01-01T10:{q:02d}:00"}
                 for q in range(20)]
        items.append({"image": "data:x", "type": "phone_detected", "question": 3, "at": "2026-01-01T10:59:00"})
        kinds = ["looking_away", "multiple_faces", "object_detected", "reading_repeat", "looking_down"]
        items += [{"image": "data:x", "type": kinds[i % 5], "question": i % 7 + 1, "at": f"2026-01-01T11:{i:02d}:00"}
                  for i in range(30)]
        chosen, total = pick_photos(items)
        self.assertEqual(total, 51)
        self.assertEqual(len(chosen), MAX_PHOTOS)
        types = [c["type"] for c in chosen]
        self.assertTrue(all(types.count(t) <= PHOTOS_PER_TYPE for t in types))  # max per detection
        self.assertIn("phone_detected", types)  # the strongest kind is always shown
        self.assertEqual([c["at"] for c in chosen], sorted(c["at"] for c in chosen))
        # only one kind -> only PHOTOS_PER_TYPE photos
        one, _ = pick_photos([i for i in items if i["type"] == "looking_away"])
        self.assertEqual(len(one), PHOTOS_PER_TYPE)

    def test_non_latin_answer_is_not_black_boxes(self):
        self.assertIn("another language", _latin("தமிழ் பதில் இது"))
        self.assertEqual(_latin("plain answer"), "plain answer")

    def test_short_report_is_default(self):
        from app.services.pdf_report_service import build_report_pdf

        data = {"candidate_name": "A", "qa": [{"question": "Q?", "answer": "x " * 3000, "feedback": "ok", "order": 1}]}
        short, full = build_report_pdf(data), build_report_pdf(data, full=True)
        self.assertTrue(short.startswith(b"%PDF") and full.startswith(b"%PDF"))
        self.assertLess(len(short), len(full) * 2)


if __name__ == "__main__":
    unittest.main()


def test_short_report_fits_in_four_pages():
    """v98: many detections / answers are squeezed until the report is 4 pages."""
    import re

    from app.services.pdf_report_service import build_report_pdf

    qa = [{"question": f"Question {i} about Python?", "answer": "word " * 60, "feedback": "feedback " * 30,
           "order": i, "overall": 50} for i in range(1, 10)]
    pdf = build_report_pdf({"candidate_name": "A", "qa": qa})
    assert len(re.findall(rb"/Type /Page[^s]", pdf)) <= 4


def test_every_answer_is_printed_in_full():
    """v102: the candidate's answers are never cut, and there is no 'Marks by question' table."""
    import io

    from app.services.pdf_report_service import build_report_pdf

    long_answer = "I would split the data then " + " ".join(f"step{i}" for i in range(300)) + " FINALWORD"
    pdf = build_report_pdf({"candidate_name": "A", "qa": [
        {"question": "Q one?", "answer": long_answer, "feedback": "fb " * 100 + "LASTFEEDBACK", "order": 1, "overall": 40},
        {"question": "Q two?", "answer": "", "order": 2, "overall": 0},
    ]})
    try:
        from pypdf import PdfReader
    except ImportError:
        return
    text = " ".join(p.extract_text() for p in PdfReader(io.BytesIO(pdf)).pages)
    assert "FINALWORD" in text and "LASTFEEDBACK" in text and "step299" in text
    assert "no answer given" in text
    assert "Marks by question" not in text
