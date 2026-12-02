"""
PDF sections for the AI interview INTEGRITY review (interviewer PDF).

Same layout idea as the Live Interview Guard report:
  page 1  FINAL REVIEW STATUS, marks by question and category,
          category-wise performance, level-based evaluation
  page 2+ monitoring summary, eye movement + AI answer check (with the
          Human / AI flag and a rich per-question table), pattern
          analysis, event timeline, behaviour fusion alerts

Data comes from integrity_report_service.build_integrity().
"""

from __future__ import annotations

from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import Paragraph, Spacer, Table, TableStyle

INK = colors.HexColor("#1F1B3A")
MUTED = colors.HexColor("#6B6785")
LINE = colors.HexColor("#E6E3F0")
PINK = colors.HexColor("#DB2777")
GREEN = colors.HexColor("#16A34A")
AMBER = colors.HexColor("#D97706")
RED = colors.HexColor("#DC2626")
SOFT = {
    "PRIORITY": colors.HexColor("#FEF2F2"),
    "REVIEW": colors.HexColor("#FFFBEB"),
    "CLEAR": colors.HexColor("#F0FDF4"),
}
STRONG = {"PRIORITY": RED, "REVIEW": AMBER, "CLEAR": GREEN}
LEVEL = {"HIGH": RED, "MEDIUM": AMBER, "LOW": GREEN}
MODE = {"READING": RED, "MIXED": AMBER, "THINKING": GREEN, "INSUFFICIENT": MUTED}
STRUCT = {"STRUCTURED": RED, "PARTLY": AMBER, "NATURAL": GREEN, "TOO_SHORT": MUTED}


def _hex(c) -> str:
    return c.hexval().replace("0x", "#")


def _styles():
    base = getSampleStyleSheet()
    cell = ParagraphStyle("ig_cell", parent=base["Normal"], fontSize=8.3,
                          leading=10.6, textColor=INK)
    return {
        "cell": cell,
        "small": ParagraphStyle("ig_small", parent=cell, fontSize=7.6,
                                leading=9.6, textColor=MUTED),
        "head": ParagraphStyle("ig_head", parent=cell, textColor=colors.white,
                               fontName="Helvetica-Bold"),
        "bold": ParagraphStyle("ig_bold", parent=cell, fontName="Helvetica-Bold"),
        "center_head": ParagraphStyle("ig_ch", parent=cell, textColor=colors.white,
                                      fontName="Helvetica-Bold", alignment=1),
        "body": ParagraphStyle("ig_body", parent=cell, fontSize=9, leading=12.5),
    }


def _p(text, style):
    return Paragraph(text, style)


def _cap(text, limit: int) -> str:
    text = str(text or "")
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _e(text) -> str:
    return escape(str(text if text is not None else "-"))


def _grid(rows, widths, head_bg=INK, extra=None, repeat=1):
    # splitInRow: a very tall row may continue on the next page (without
    # it ReportLab can loop forever on an observation longer than a page)
    try:
        t = Table(rows, colWidths=widths, repeatRows=repeat, splitInRow=1)
    except TypeError:  # older ReportLab
        t = Table(rows, colWidths=widths, repeatRows=repeat)
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), head_bg),
        ("GRID", (0, 0), (-1, -1), 0.4, LINE),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 3),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
    ] + (extra or [])))
    return t


# ---------------------------------------------------------
# PAGE 1
# ---------------------------------------------------------

def final_status_story(integrity: dict | None) -> list:
    if not integrity:
        return []
    s = _styles()
    final = integrity["final"]
    color = STRONG[final["status"]]
    why = "; ".join(final["why"]) or "no concerns from the camera, the voice or the answers"
    box = Table(
        [[_p(f"<font color='{_hex(color)}'><b>FINAL REVIEW STATUS (integrity)</b></font>", s["cell"])],
         [_p(f"<b>{_e(final['title'])}</b>", s["body"])],
         [_p(f"Why: {_e(why)}.", s["cell"])]],
        colWidths=[174 * mm],
    )
    box.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), SOFT[final["status"]]),
        ("LINEBEFORE", (0, 0), (0, -1), 3, color),
        ("LEFTPADDING", (0, 0), (-1, -1), 8),
        ("TOPPADDING", (0, 0), (-1, -1), 3),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 3),
    ]))
    return [Spacer(1, 6), box, Spacer(1, 4),
            _p(_e(integrity.get("face_line") or ""), s["small"])]


def marks_story(integrity: dict | None, st: dict) -> list:
    if not integrity or not integrity.get("marks"):
        return []
    s = _styles()

    def num(v):
        return "-" if v is None else f"{float(v):.0f}"

    small_head = ParagraphStyle("ig_mh", parent=s["head"], fontSize=7.6, leading=9)
    rows = [[_p(h, small_head) for h in
             ("Q", "Category", "Relevance", "Accuracy", "Technical", "Complete", "Comm.", "Marks /100")]]
    for m in integrity["marks"]:
        rows.append([
            _p(f"<b>{_e(m['label'])}</b>", s["cell"]), _p(_e(m["category"]), s["cell"]),
            _p(num(m["relevance"]), s["cell"]), _p(num(m["accuracy"]), s["cell"]),
            _p(num(m["technical"]), s["cell"]), _p(num(m["complete"]), s["cell"]),
            _p(num(m["comm"]), s["cell"]), _p(f"<b>{num(m['overall'])}</b>", s["cell"]),
        ])
    story = [Paragraph("Marks by question and category", st["h2"]),
             _grid(rows, [20 * mm, 42 * mm, 19 * mm, 18 * mm, 19 * mm, 18 * mm, 15 * mm, 23 * mm])]

    cats = integrity.get("categories") or []
    if cats:
        res = {"Strong": GREEN, "Fair": AMBER, "Weak": RED}
        rows = [[_p(h, s["head"]) for h in ("Category", "Questions", "Avg marks /100", "Result")]]
        for c in cats:
            rows.append([
                _p(_e(c["category"]), s["cell"]), _p(_e(c["questions"]), s["cell"]),
                _p(str(c["avg"]), s["cell"]),
                _p(f"<font color='{_hex(res[c['result']])}'><b>{c['result']}</b></font>", s["cell"]),
            ])
        story += [Paragraph("Category-wise performance", st["h2"]),
                  _grid(rows, [64 * mm, 50 * mm, 30 * mm, 30 * mm])]

    lv = integrity.get("level")
    if lv:
        color = {"ABOVE": GREEN, "MEETS": GREEN, "BELOW": RED}.get(lv["result"], MUTED)
        story += [
            Paragraph("Level-based evaluation", st["h2"]),
            _p(f"Selected level: <b>{_e(lv['level'])}</b>. What is expected: {_e(lv['expected'])}.", s["body"]),
            _p(f"<font color='{_hex(color)}'><b>{_e(lv['text'])}</b></font>", s["body"]),
            _p(_e(lv["depth"]), s["body"]),
        ]
    return story


# ---------------------------------------------------------
# PAGE 2+
# ---------------------------------------------------------

def monitoring_lines(integrity: dict | None, old_lines: list[str]) -> list[str]:
    if not integrity:
        return old_lines
    # event-count lines first (old style), then the richer review lines
    keep = [l for l in old_lines if not l.startswith("No monitoring events")]
    if any(l.startswith("Typing sounds:") for l in integrity["monitoring_lines"]):
        keep = [l for l in keep if "typing sounds" not in l.lower()]
    seen = set()
    out = []
    for line in keep + integrity["monitoring_lines"]:
        if line not in seen:
            seen.add(line)
            out.append(line)
    return out


def answer_check_story(data: dict, st: dict) -> list:
    """Eye Movement Detection + AI Answer Check (is the candidate reading?)"""

    from app.services.pdf_report_service import _human_ai_block

    integrity = data.get("integrity")
    flag = data.get("human_ai")
    gaze = data.get("gaze") or {}
    if not integrity:
        return []
    s = _styles()

    banner = Table([[_p("Eye Movement Detection + AI Answer Check (is the candidate reading?)",
                        ParagraphStyle("ig_banner", parent=s["head"], fontSize=11, leading=14))]],
                   colWidths=[174 * mm])
    banner.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), PINK),
                                ("TOPPADDING", (0, 0), (-1, -1), 6),
                                ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                                ("LEFTPADDING", (0, 0), (-1, -1), 8)]))
    story = [Spacer(1, 10), banner, Spacer(1, 6)]

    # ---- stat tiles ----
    summ = gaze.get("summary") or {}
    rows = integrity["questions"]
    reading_n = sum(1 for r in rows if r["mode"] == "READING")
    risk_rows = [r for r in rows if r["risk_level"] != "LOW"]
    max_risk = max([r["risk"] for r in rows] or [0])
    overall_risk = "HIGH" if integrity["high_count"] else "MEDIUM" if risk_rows else "LOW"
    review_score = int((flag or {}).get("ai_score") or 0)
    tiles = [
        ("Gaze on screen", f"{summ['gaze_pct']}%" if summ else "-", "Of answer time",
         GREEN if summ and summ["gaze_pct"] >= 90 else AMBER if summ and summ["gaze_pct"] >= 75 else RED if summ else MUTED),
        ("Off-screen glances", str(summ.get("glances", "-")) if summ else "-", "Total, all questions", colors.HexColor("#2563EB")),
        ("Reading pattern", f"{reading_n}/{len(rows)}", f"{reading_n} answer(s) flagged", RED if reading_n else GREEN),
        ("Heuristic review score", f"{review_score}/100", "Not a probability; camera / voice / text signals",
         RED if review_score >= 55 else AMBER if review_score >= 25 else GREEN),
        ("AI-answer risk", f"{overall_risk} ({max_risk}/100)",
         ("Review " + ", ".join(integrity["review_qs"])) if integrity["review_qs"] else "No answer flagged",
         LEVEL[overall_risk]),
    ]
    big = ParagraphStyle("ig_big", parent=s["cell"], fontSize=13, leading=16)
    t = Table([
        [_p(_e(a), s["cell"]) for a, *_ in tiles],
        [_p(f"<font color='{_hex(c)}'><b>{_e(v)}</b></font>", big) for _a, v, _n, c in tiles],
        [_p(_e(n), s["small"]) for _a, _v, n, _c in tiles],
    ], colWidths=[34.8 * mm] * 5)
    t.setStyle(TableStyle(
        [("BOX", (0, 0), (-1, -1), 0.4, LINE), ("INNERGRID", (0, 0), (-1, -1), 0.4, LINE),
         ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 3),
         ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]
        + [("LINEABOVE", (i, 0), (i, 0), 2.5, c) for i, (_a, _v, _n, c) in enumerate(tiles)]))
    story += [t, Spacer(1, 8)]

    # ---- the Human / AI flag ----
    story += _human_ai_block(flag, s["cell"], s["head"])

    # ---- per question short lines ----
    high = [r for r in rows if r["risk_level"] == "HIGH"]
    lines = []
    if high:
        lines.append(f"{len(high)} answer(s) rated HIGH (likely reading / not own words).")
    for r in rows:
        if r["risk_level"] == "LOW":
            continue
        why = ", ".join(r["r_why"][:3]) or "some signs"
        line = f"<b>{r['label']}: {r['risk_level']} ({r['risk']}/100)</b> - {_e(why)}."
        if r["ask_follow_up"]:
            line += f' Ask a follow-up on {r["label"]} ("give an example from your own project").'
        lines.append(line)
    lines.append(_e(integrity["structure_line"]))
    for l in lines:
        story.append(_p(l, s["body"]))
    story.append(Spacer(1, 6))

    # ---- big per-question table ----
    small_head = ParagraphStyle("ig_sh", parent=s["head"], fontSize=6.6, leading=8)
    head = [_p(h, small_head) for h in
            ("#", "Gaze on<br/>screen", "Looked<br/>away", "Reading",
             "Observation", "AI risk", "Answer check<br/>(Human / AI<br/>+ structure)")]
    table = [head]
    extra = []
    from app.services.human_ai_service import question_verdict
    g_rows = {r.get("question"): r for r in gaze.get("questions") or []}
    who_color = {"Human": GREEN, "Check": AMBER, "AI": RED, "-": MUTED}
    for i, r in enumerate(rows, start=1):
        st_ = r["structure"]
        obs = (
            f"<b>{_e(_cap(r['summary'], 420))}</b><br/><br/>"
            f"<b>Answer check:</b> {_e(_cap(r.get('answer_check') or '', 200))}. "
            f"{_e(_cap(r['structure_text'], 420))}"
            + (f" Follow-up: {_e(r['follow_ups'])}." if r["follow_ups"] else "")
            + f" {_e(_cap(r['wording_text'], 360))}"
            + f"<br/><br/><b>Eyes / voice / phone:</b> {_e(_cap(r['eyes_text'], 700))}"
        )
        who = r.get("who") or question_verdict(flag, r["q"], g_rows.get(r["q"]))[0]
        table.append([
            _p(f"<b>{r['label']}</b>", s["cell"]),
            _p("-" if r["gaze_pct"] is None else f"{r['gaze_pct']}%", s["cell"]),
            _p("-" if r["glances"] is None else str(r["glances"]), s["cell"]),
            _p("-" if r["reading"] is None else
               ("<font color='#DC2626'><b>Yes</b></font>" if r["reading"] or r["mode"] == "READING" else "No"), s["cell"]),
            _p(obs, s["cell"]),
            _p(f"<b>{r['risk_level']}</b><br/>{r['risk']}/100",
               ParagraphStyle("ig_risk", parent=s["center_head"], fontSize=7, leading=9)),
            _p(f"<b>{who}</b><br/><font size='6.4'>{_e(_cap(r.get('who_why') or '', 70))}"
               + ("<br/>" if r.get("who_why") else "")
               + f"{_e(r.get('structure_word') or st_['title'])}</font>",
               ParagraphStyle("ig_who", parent=s["center_head"], fontSize=8, leading=9)),
        ])
        extra += [("BACKGROUND", (5, i), (5, i), LEVEL[r["risk_level"]]),
                  ("BACKGROUND", (6, i), (6, i), who_color.get(who, MUTED))]
    story.append(_grid(table, [9 * mm, 14 * mm, 14 * mm, 14 * mm, 79 * mm, 15 * mm, 29 * mm],
                       head_bg=PINK, extra=extra + [("VALIGN", (0, 1), (-1, -1), "TOP")]))
    story += [Spacer(1, 4), _p(
        "First line of each observation = the short summary. Below it: the answer check (Human / AI and the "
        "answer structure together - ChatGPT / textbook phrases, lists, even sentences, no personal experience) "
        "and the eyes / voice / phone details. Answer check column: Human / Check / AI, why, and the structure. Indicators from the webcam and the voice, not proof. Ask a follow-up "
        "(\"give an example from your own project\") before deciding. For the interviewer only.", s["small"])]
    return story


def pattern_story(integrity: dict | None, st: dict) -> list:
    if not integrity or not integrity["questions"]:
        return []
    s = _styles()
    p = integrity["pattern"]
    story = [Paragraph("Pattern analysis (review signals, not proof)", st["h2"])]
    for label, text in (("Phone / notes beside the laptop", p["phone_side"]),
                        ("Second monitor", p["second_monitor"]),
                        ("Thinking vs reading", p["thinking"])):
        story.append(_p(f"<b>{label}:</b> {_e(text)}.", s["body"]))
    for l in p["limits"]:
        story.append(_p(f"Limit: {_e(l)}", s["small"]))
    story.append(Spacer(1, 4))
    rows = [[_p(h, s["head"]) for h in ("#", "Thinking vs reading", "Phone beside laptop", "Evidence")]]
    extra = []
    for i, r in enumerate(integrity["questions"], start=1):
        side = r["side"]
        side_txt = ("STRONG " if side and side["strong"] else "WEAK ") + side["side"] if side else "NONE"
        ev = []
        if r["r_why"]:
            ev.append("Reading clues: " + "; ".join(r["r_why"]))
        if r["t_why"]:
            ev.append("Thinking clues: " + "; ".join(r["t_why"]))
        rows.append([
            _p(f"<b>{r['label']}</b>", s["cell"]),
            _p(f"<font color='{_hex(MODE[r['mode']])}'><b>{r['mode']}</b></font> (R{r['r']}/T{r['t']})", s["cell"]),
            _p(_e(side_txt), s["cell"]),
            _p(_e(". ".join(ev) or "No clues either way") + ".", s["cell"]),
        ])
    story.append(_grid(rows, [12 * mm, 36 * mm, 28 * mm, 98 * mm], extra=[("VALIGN", (0, 1), (-1, -1), "TOP")]))
    return story


def timeline_story(integrity: dict | None, st: dict) -> list:
    if not integrity:
        return []
    s = _styles()
    story = []
    tl = integrity["timeline"]
    if tl:
        rows = [[_p(h, s["head"]) for h in ("Time", "Event", "Detail")]]
        for t in tl[:80]:
            rows.append([_p(t["time"], s["cell"]), _p(f"<b>{_e(t['event'])}</b>", s["cell"]),
                         _p(_e(t["detail"]), s["cell"])])
        story += [Paragraph("Event timeline (evidence timestamps)", st["h2"]),
                  _p("Time = minutes:seconds from the start of the interview.", s["small"]),
                  _grid(rows, [16 * mm, 42 * mm, 116 * mm])]
    fusion = integrity["fusion"]
    if fusion:
        rows = [[_p(h, s["head"]) for h in ("From - to", "Level", "Signal score*", "What agreed")]]
        extra = []
        for i, f in enumerate(fusion, start=1):
            c = RED if f["level"] == "Priority review" else AMBER
            rows.append([_p(f"{f['from']} - {f['to']}", s["cell"]),
                         _p(f"<font color='{_hex(c)}'><b>{f['level']}</b></font>", s["cell"]),
                         _p(f"{f['score']}%", s["cell"]), _p(_e(f["what"]), s["cell"])])
        story += [Paragraph("Behaviour fusion alerts (signals combined over time)", st["h2"]),
                  _p("*Signal score is a rule-based display value, not a statistically calibrated "
                     "confidence or probability.", s["small"]),
                  _grid(rows, [26 * mm, 30 * mm, 22 * mm, 96 * mm])]
    return story


def qa_extra_line(item: dict) -> str | None:
    """'Category ... | Marks by skill: ...' for the question feedback."""

    sc = item.get("scores") or {}
    parts = []
    if item.get("category"):
        parts.append("Category: " + str(item["category"]).replace("_", " "))
    vals = [("Relevance", "relevance"), ("Accuracy", "accuracy"),
            ("Technical", "technical_knowledge"), ("Completeness", "completeness"),
            ("Communication", "communication")]
    marks = [f"{n} {sc[k]:.0f}" for n, k in vals if sc.get(k) is not None]
    if marks:
        overall = item.get("overall")
        parts.append("Marks by skill: " + ", ".join(marks)
                     + (f" = {float(overall):.0f}/100" if overall is not None else ""))
    return " | ".join(parts) or None
