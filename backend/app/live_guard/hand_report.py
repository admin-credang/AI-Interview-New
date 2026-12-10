"""
Live Interview Guard - hand, finger and arm monitoring report section.

The guard console (browser) follows the candidate's hands on the shared
meeting video and, when the interview ends, sends a summary + a few proof
photos here. This module turns them into a PDF section and, when possible,
adds it to the end of the interview's saved Live Guard report.

Hand / arm movement are clues for the interviewer, never proof. Hands out
of view only lower the monitoring quality.
"""

from __future__ import annotations

import base64
import io
from datetime import datetime, timezone

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (
    Image,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

EVENT_TEXT = {
    "hand_near_face": "Hand held at the face (mouth / ear)",
    "repeated_hand_movement": "Repeated back-and-forth hand movement",
    "hands_below_frame": "Hands went below the camera again and again",
    "finger_typing_motion": "Typing-like finger movement (wrist still)",
    "hidden_arm_movement": "Arm moving while the hand is hidden",
    "phone_use_suspected": "Mobile phone use suspected (head down + phone-like hands)",
    "shoulder_arm_movement": "Shoulder / arm moving while the hands are out of view",
    "reaching_down": "Reaching down below the camera (one shoulder dropped)",
    "upper_arm_movement": "Upper arm swinging / working while the hands are out of view",
    "arm_moved": "Arm / elbow moved (hand out of view)",
    "yolo_phone": "Mobile phone seen at the candidate (YOLO object check)",
    "yolo_extra_person": "Extra person next to the candidate (YOLO)",
    "yolo_object": "Book / notes, second laptop or second screen (YOLO)",
}
# how much each alert counts for the hand review level
WEIGHT = {
    "hand_near_face": 1,
    "repeated_hand_movement": 2,
    "hands_below_frame": 2,
    "finger_typing_motion": 3,
    "hidden_arm_movement": 3,
    "phone_use_suspected": 4,
    "shoulder_arm_movement": 2,
    "reaching_down": 2,
    "upper_arm_movement": 2,
    "arm_moved": 2,
    "yolo_phone": 3,
    "yolo_extra_person": 3,
    "yolo_object": 2,
}

INK = colors.HexColor("#0f172a")
MUTED = colors.HexColor("#64748b")
PINK = colors.HexColor("#be185d")
LEVEL_COLOUR = {
    "HIGH": colors.HexColor("#dc2626"),
    "MEDIUM": colors.HexColor("#d97706"),
    "LOW": colors.HexColor("#059669"),
}


def _int(v, default=0) -> int:
    try:
        return int(round(float(v)))
    except (TypeError, ValueError):
        return default


def hand_level(summary: dict) -> tuple[str, list[str]]:
    """LOW / MEDIUM / HIGH review level + the reasons."""
    events = summary.get("events") or {}
    why = [f"{EVENT_TEXT.get(k, k)}: {_int(v)} time(s)" for k, v in events.items() if _int(v)]
    # HIGH needs mobile phone use, or two DIFFERENT kinds of hand clues;
    # one kind repeating (e.g. arm movement alone) stays MEDIUM
    # v79: ANY hand / arm movement alert = HIGH (every movement is reviewed)
    if any(_int(v) for v in events.values()):
        return "HIGH", why
    kinds = [k for k, v in events.items()
             if _int(v) and k not in ("phone_use_suspected", "hand_near_face")]
    phone = _int(events.get("phone_use_suspected"))
    if phone >= 2 or (phone and kinds) or len(kinds) >= 2:
        return "HIGH", why
    if phone or kinds or _int(events.get("hand_near_face")) >= 2:
        return "MEDIUM", why
    return "LOW", why or ["No unusual hand / arm pattern."]


def _mmss(sec) -> str:
    s = max(0, _int(sec))
    return f"{s // 60:02d}:{s % 60:02d}"


def _photo(data_url: str, width_mm: float = 42):
    try:
        raw = base64.b64decode(str(data_url).split(",", 1)[1])
        img = Image(io.BytesIO(raw))
        ratio = img.imageHeight / float(img.imageWidth or 1)
        img.drawWidth = width_mm * mm
        img.drawHeight = width_mm * mm * ratio
        return img
    except Exception:
        return None


def build_hand_report_pdf(summary: dict, photos: list[dict] | None = None,
                          title: str | None = None) -> bytes:
    styles = getSampleStyleSheet()
    h1 = ParagraphStyle("hg-h1", parent=styles["Heading1"], fontSize=17, textColor=PINK, spaceAfter=4)
    body = ParagraphStyle("hg-b", parent=styles["Normal"], fontSize=9.5, leading=13, textColor=INK)
    small = ParagraphStyle("hg-s", parent=body, fontSize=8, leading=10.5, textColor=MUTED)
    cell = ParagraphStyle("hg-c", parent=body, fontSize=8.8, leading=11)
    head = ParagraphStyle("hg-h", parent=cell, textColor=colors.white, fontName="Helvetica-Bold")

    level, why = hand_level(summary)
    story = [
        Paragraph("Hand, finger and arm monitoring + mobile phone use", h1),
        Paragraph(
            (title + " - " if title else "")
            + f"generated {datetime.now(timezone.utc).strftime('%d %b %Y %H:%M UTC')}",
            small,
        ),
        Spacer(1, 6),
    ]

    banner = Table(
        [[Paragraph(f"<b>HAND REVIEW LEVEL: {level}</b>", ParagraphStyle(
            "hg-ban", parent=body, textColor=colors.white, fontSize=11)),
          Paragraph(f"<b>Monitoring quality: {summary.get('monitoring_quality') or '-'}</b>",
                    ParagraphStyle("hg-q", parent=body, textColor=colors.white, alignment=2))]],
        colWidths=[110 * mm, 70 * mm],
    )
    banner.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), LEVEL_COLOUR[level]),
        ("TOPPADDING", (0, 0), (-1, -1), 6), ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
        ("LEFTPADDING", (0, 0), (-1, -1), 8), ("RIGHTPADDING", (0, 0), (-1, -1), 8),
    ]))
    story += [banner, Spacer(1, 4)]
    ev_all = summary.get("events") or {}
    hand_phone = _int(ev_all.get("phone_use_suspected"))
    yolo_phone = _int(ev_all.get("yolo_phone"))
    phone = hand_phone + yolo_phone
    parts = ([f"phone seen by the YOLO object check {yolo_phone} time(s)"] if yolo_phone else []) + (
        [f"head bent down together with phone-like hands {hand_phone} time(s)"] if hand_phone else [])
    story.append(Paragraph(
        f"<b>MOBILE PHONE USE SUSPECTED: {phone} time(s)</b> - " + "; ".join(parts) + "."
        if phone else "<b>Mobile phone use: no sign.</b>",
        ParagraphStyle("hg-ph", parent=body, fontSize=10.5, textColor=LEVEL_COLOUR["HIGH" if phone else "LOW"])))
    story += [Paragraph("• " + w, body) for w in why]
    story.append(Spacer(1, 8))

    pct = lambda k: f"{_int(summary.get(k))}%"  # noqa: E731
    rows = [
        [Paragraph("What", head), Paragraph("Result", head), Paragraph("Meaning", head)],
        [Paragraph("Both hands visible", cell), Paragraph(pct("both_hands_pct"), cell),
         Paragraph("Both hands fully in the picture", cell)],
        [Paragraph("One hand visible", cell), Paragraph(pct("one_hand_pct"), cell),
         Paragraph("Only one hand in the picture", cell)],
        [Paragraph("Hands partly visible", cell), Paragraph(pct("partial_pct"), cell),
         Paragraph("Hand cut at the edge of the picture", cell)],
        [Paragraph("No hands visible", cell), Paragraph(pct("no_hands_pct"), cell),
         Paragraph("Hands under the desk / on the lap / out of the picture - NOT an alert", cell)],
        [Paragraph("Arm only (pose)", cell), Paragraph(pct("arm_only_pct"), cell),
         Paragraph("Hand hidden but shoulder / elbow / wrist still followed", cell)],
        [Paragraph("Hands moving", cell), Paragraph(pct("moving_pct"), cell),
         Paragraph("Share of time a visible hand was moving", cell)],
        [Paragraph("Finger activity", cell), Paragraph(pct("finger_active_pct"), cell),
         Paragraph("Fingers bending fast (joint-angle speed)", cell)],
        [Paragraph("Shoulders followed (hands out of view)", cell), Paragraph(pct("shoulders_pct"), cell),
         Paragraph("Shoulder / arm zig-zag is checked from these", cell)],
        [Paragraph("Upper arms followed (shoulder -> elbow)", cell), Paragraph(pct("upper_arm_pct"), cell),
         Paragraph("Elbow movement is checked from these", cell)],
        [Paragraph("Arm / elbow movements", cell),
         Paragraph(str(sum(_int((summary.get("events") or {}).get(k)) for k in (
             "arm_moved", "upper_arm_movement", "shoulder_arm_movement", "hidden_arm_movement", "reaching_down"))), cell),
         Paragraph("Alerts: arm moved / upper arm swinging / shoulder moving / reaching down", cell)],
        [Paragraph("Head down", cell), Paragraph(pct("head_down_pct"), cell),
         Paragraph("Head bent below the candidate's normal (phone / notes?)", cell)],
        [Paragraph("Zoomed on the candidate", cell), Paragraph(pct("zoom_pct"), cell),
         Paragraph("Share of frames cut around the candidate's tile", cell)],
        [Paragraph("Time analysed", cell), Paragraph(f"{_int(summary.get('observed_s'))} s", cell),
         Paragraph("", cell)],
    ]
    t = Table(rows, colWidths=[45 * mm, 25 * mm, 110 * mm], repeatRows=1)
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), PINK),
        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#e2e8f0")),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    story += [t, Spacer(1, 10)]

    timeline = [e for e in (summary.get("timeline") or []) if isinstance(e, dict)][:80]
    story.append(Paragraph("<b>Hand alert timeline</b> (minutes:seconds from the start)", body))
    if timeline:
        trows = [[Paragraph("Time", head), Paragraph("Alert", head), Paragraph("Detail", head)]]
        for e in timeline:
            trows.append([
                Paragraph(_mmss(e.get("t")), cell),
                Paragraph(EVENT_TEXT.get(e.get("type"), str(e.get("type"))), cell),
                Paragraph(str(e.get("detail") or ""), cell),
            ])
        tt = Table(trows, colWidths=[20 * mm, 95 * mm, 65 * mm], repeatRows=1)
        tt.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), INK),
            ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#e2e8f0")),
        ]))
        story.append(tt)
    else:
        story.append(Paragraph("No hand alerts.", body))
    story.append(Spacer(1, 10))

    shots = []
    for p in (photos or [])[:12]:
        img = _photo(p.get("image", ""))
        if img is None:
            continue
        shots.append([img, Paragraph(
            f"<b>{EVENT_TEXT.get(p.get('type'), p.get('type'))}</b><br/>{_mmss(p.get('t'))}", small)])
    if shots:
        story.append(Paragraph("<b>Proof photos</b>", body))
        grid, row = [], []
        for img, cap in shots:
            row.append([img, cap])
            if len(row) == 4:
                grid.append(row)
                row = []
        if row:
            grid.append(row + [""] * (4 - len(row)))
        pt = Table(grid, colWidths=[45 * mm] * 4)
        pt.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP")]))
        story.append(pt)
        story.append(Spacer(1, 8))

    story.append(Paragraph(
        "How it works: MediaPipe Hand Landmarker (21 points per hand: visibility, finger joint angles, "
        "speed), MediaPipe Pose (shoulder / elbow / wrist when the hand is hidden) and a 10-second "
        "movement history. Hand and arm movement are clues for the interviewer to check with the "
        "video / photos - they are never proof of cheating. Hands that are not visible only lower the "
        "monitoring quality.", small))

    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=A4, leftMargin=15 * mm, rightMargin=15 * mm,
                      topMargin=14 * mm, bottomMargin=14 * mm).build(story)
    return buf.getvalue()


def append_pdf(main: bytes, extra: bytes) -> bytes | None:
    """main + extra pages, or None when pypdf is not installed."""
    try:
        from pypdf import PdfReader, PdfWriter
    except ImportError:
        return None
    writer = PdfWriter()
    for part in (main, extra):
        for page in PdfReader(io.BytesIO(part)).pages:
            writer.add_page(page)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()
