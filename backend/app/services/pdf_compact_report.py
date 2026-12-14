"""
Short interviewer PDF (about 4 pages) - v90.

Same data as the full report (pdf_report_service.build_report_pdf(full=True)), with limits:
  page 1  details, final review status, skill scores + marks, max 3 strengths / improve tips
  page 2  ID check (small photos), monitoring summary (max 8 lines), Human / AI line,
          one short row per question (gaze, looked away, reading, AI risk, Human / AI, top reasons)
  page 3  eye movement: 6 numbers + screen map, the 10 closest MATCHes;
          event timeline (max 15 grouped rows, no duplicate "Snapshot" rows), max 3 fusion alerts
  page 4  evidence photos (max 8: one per question first, the strongest kinds first),
          question feedback (question, marks, answer max 220 characters, feedback max 260)

The full report (26+ pages with every table) is still available: report.pdf?full=1.
"""

from __future__ import annotations

import base64
import contextvars
import os
import re
from datetime import datetime
from io import BytesIO
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.platypus import Image as RLImage
from reportlab.platypus import CondPageBreak, KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from app.services import pdf_integrity_sections as sections
from app.services.pdf_integrity_sections import LEVEL, MODE, PINK, _grid, _hex
from app.services.pdf_integrity_sections import _styles as _ig_styles

INK = colors.HexColor("#1F1B3A")
MUTED = colors.HexColor("#6B6785")
LINE = colors.HexColor("#E6E3F0")
GREEN = colors.HexColor("#16A34A")
AMBER = colors.HexColor("#D97706")
RED = colors.HexColor("#DC2626")

# limits
# v91: fixed limits for detections and photos (can be changed in .env without code changes)
def _env_int(name, default):
    try:
        return max(1, int(os.environ.get(name, default)))
    except (TypeError, ValueError):
        return default


MAX_MONITORING_LINES = 12
MAX_TIPS = 3
MAX_MATCHES = _env_int("REPORT_MAX_MATCHES", 8)
MAX_TIMELINE = _env_int("REPORT_MAX_DETECTIONS", 12)          # detection rows in the timeline
DETECTIONS_PER_TYPE = _env_int("REPORT_DETECTIONS_PER_TYPE", 2)  # rows of one detection kind
MAX_DETECTION_TYPES = _env_int("REPORT_MAX_DETECTION_TYPES", 10)  # rows in the detection summary
MAX_FUSION = _env_int("REPORT_MAX_FUSION", 3)
MAX_PHOTOS = _env_int("REPORT_MAX_PHOTOS", 8)
PHOTOS_PER_TYPE = _env_int("REPORT_PHOTOS_PER_TYPE", 2)
ANSWER_CHARS = 220
FEEDBACK_CHARS = 260
REASON_CHARS = 120

# v98: squeeze levels - the report is built again with tighter limits until it fits in MAX_PAGES
MAX_PAGES = _env_int("REPORT_MAX_PAGES", 4)
_SQUEEZE = {  # level 0 / 1 / 2 / 3
    # v103: texts are never cut - only the NUMBER of rows / lines shrinks; photos stay 8
    "tips": (3, 3, 2, 1), "monitoring": (12, 10, 8, 6), "headline": (None,) * 4,
    "check": (None,) * 4, "pattern": (None,) * 4,
    "reasons_n": (6, 5, 4, 3), "reason": (None,) * 4,
    "obs_sum": (None,) * 4, "obs_eyes": (1, 1, 1, 1),
    "matches": (8, 6, 4, 3), "map_mm": (120, 110, 100, 90),
    "timeline": (12, 9, 6, 4), "types": (10, 8, 6, 5), "detail": (None,) * 4, "fusion": (3, 3, 2, 1),
    "photos": (8, 8, 8, 8), "answer": (None,) * 4, "feedback": (None,) * 4,
}
_LEVEL = contextvars.ContextVar("report_squeeze", default=0)


def L(name):
    """Current limit (the .env value is the most for level 0)."""
    v = _SQUEEZE[name][min(_LEVEL.get(), 3)]
    env = {"matches": MAX_MATCHES, "timeline": MAX_TIMELINE, "types": MAX_DETECTION_TYPES, "fusion": MAX_FUSION,
           "photos": MAX_PHOTOS, "monitoring": MAX_MONITORING_LINES}.get(name)
    return min(v, env) if env is not None else v


# photo kinds, strongest first (phone / extra person before "looked away")
PHOTO_RANK = {
    "phone_detected": 0, "yolo_phone": 0, "phone_use_suspected": 0,
    "multiple_faces": 1, "extra_person": 1, "object_detected": 2,
    "reading_repeat": 3, "reading_pattern": 4, "looking_away": 5, "looking_down": 5,
}


def _cap(text, limit=None) -> str:
    """v103: text is never cut any more ("…" hid the reasons); only spaces are tidied."""
    return " ".join(str(text or "").split())


def _latin(text: str) -> str:
    """Helvetica has no Tamil / other scripts (they print as black boxes)."""
    text = str(text or "")
    kept = "".join(ch for ch in text if ord(ch) < 256)
    if text and len(kept.strip()) < len(text.strip()) * 0.5:
        return "(answer in another language / script - open the app to read it)"
    return kept


def _e(text) -> str:
    return escape(str(text if text is not None else "-"))


def _section(title, st):
    return Paragraph(title, st["h2"])


# ------------------------------------------------------------------ page 1

def _page_one(data, st, s, skills_summary):
    from app.services.pdf_report_service import SKILL_LABELS, _fmt_score, _fmt_started, _level_text

    cell, small = s["cell"], s["small"]
    label = ParagraphStyle("c_label", parent=cell, textColor=MUTED)
    role = data.get("role")
    if not role or role == "Unavailable":
        role = data.get("interview_title") or "Interview"
    score = data.get("overall_score")
    status = str(data.get("status") or "Unavailable").replace("_", " ").title()
    story = [
        Paragraph("Candidate Interview Report", st["title"]),
        Paragraph(f"{_e(role)} &nbsp;|&nbsp; generated {datetime.now().strftime('%d %b %Y, %H:%M')}"
                  "", st["sub"]),
    ]
    P = lambda v, sty=cell: Paragraph(_e(v), sty)
    rows = [
        [P("Candidate", label), P(data.get("candidate_name") or "-"), P("Started", label), P(_fmt_started(data.get("started_at")))],
        [P("Email", label), P(data.get("candidate_email") or "-"), P("Duration", label), P(data.get("duration") or "-")],
        [P("Level", label), P(_level_text(data.get("level")) if data.get("level") else "-"), P("Status", label), P(status)],
        [P("Overall score", label),
         Paragraph(f"<b>{_fmt_score(score)} / 100</b>" if score is not None else "-", cell), "", ""],
    ]
    t = Table(rows, colWidths=[26 * mm, 66 * mm, 22 * mm, 60 * mm])
    t.setStyle(TableStyle([("LINEBELOW", (0, 0), (-1, -1), 0.4, LINE), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                           ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]))
    story.append(t)

    integrity = data.get("integrity")
    story += sections.final_status_story(integrity)

    # skill scores in one row
    skills = data.get("skills") or {}
    head = [Paragraph(_e(v), s["head"]) for v in SKILL_LABELS.values()]
    vals = [Paragraph(f"<b>{float(skills[k]):.0f}</b>/100" if skills.get(k) is not None else "-", cell)
            for k in SKILL_LABELS]
    story += [_section("Skill scores", st), _grid([head, vals], [174 * mm / len(head)] * len(head))]

    # v102: no "Marks by question" table (the marks are in Question feedback); level result stays
    if integrity:
        lv = integrity.get("level")
        if lv:
            color = {"ABOVE": GREEN, "MEETS": GREEN, "BELOW": RED}.get(lv["result"], MUTED)
            story.append(Spacer(1, 4))
            story.append(Paragraph(f"Level: <font color='{_hex(color)}'><b>{_e(lv['text'])}</b></font>", s["body"]))

    tips = []
    for title, items in (("Strength", skills_summary["strengths"]), ("Improve", skills_summary["improve"])):
        tips += [f"<b>{title}:</b> {_e(i)}" for i in items]
    tips = tips[:L('tips')]
    if tips:
        story += [Spacer(1, 4)] + [Paragraph("• " + t_, s["body"]) for t_ in tips]
    return story


# ------------------------------------------------------------------ page 2

def _identity_short(identity, photos, st, s):
    if not identity or (identity.get("status") == "missing" and not identity.get("required")):
        return []
    from app.services.pdf_report_service import _ID_COLOR

    color = _ID_COLOR.get(identity.get("status"), INK)
    bits = [f"<font color='{_hex(color)}'><b>{_e(identity.get('label') or '-')}</b></font>"]
    if identity.get("checked_by") == "ai" and identity.get("face_match"):
        bits.append(f"same person? {_e(identity['face_match'].replace('_', ' '))} "
                    f"({identity.get('face_match_confidence') or 0}% sure)")
    if identity.get("reasons"):
        bits.append(_e(_cap(" ".join(identity["reasons"]), 140)))
    text = Paragraph("ID check: " + " - ".join(bits), s["body"])
    imgs = []
    for key in ("selfie", "id"):
        raw = (photos or {}).get(key)
        if not raw:
            continue
        try:
            img = RLImage(BytesIO(raw))
            ratio = img.imageHeight / float(img.imageWidth or 1)
            img.drawHeight = 24 * mm
            img.drawWidth = 24 * mm / ratio if ratio else 32 * mm
            imgs.append(img)
        except Exception:
            continue
    if imgs:
        t = Table([[text] + imgs], colWidths=[174 * mm - 36 * mm * len(imgs)] + [36 * mm] * len(imgs))
        t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("ALIGN", (1, 0), (-1, 0), "CENTER")]))
        return [_section("ID card verification", st), t]
    return [_section("ID card verification", st), text]


def _human_ai_line(flag, s):
    if not flag:
        return []
    from app.services.pdf_report_service import _VERDICT_COLOR

    color = _VERDICT_COLOR.get(flag.get("verdict"), INK)
    bar = Table([[Paragraph(
        f"HUMAN / AI FLAG: <b>{_e((flag.get('label') or '-').upper())}</b> &nbsp; "
        f"AI-signal score <b>{int(flag.get('ai_score') or 0)}</b>/100",
        ParagraphStyle("c_bar", parent=s["head"], fontSize=10, leading=13))]], colWidths=[174 * mm])
    bar.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), color), ("LEFTPADDING", (0, 0), (-1, -1), 8),
                             ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 4)]))
    out = [Spacer(1, 6), bar, Spacer(1, 2), Paragraph(_e(_cap(flag.get("headline"), L("headline"))), s["cell"]), Spacer(1, 3)]
    # v95: every check stays (live person, voice, own answers, phone / hands ...), one short line each
    checks = flag.get("checks") or []
    if checks:
        col = {"ok": GREEN, "warn": AMBER, "bad": RED}
        rows = [[Paragraph(h, s["head"]) for h in ("Check", "Result", "What was seen")]]
        for c in checks:
            rows.append([Paragraph(f"<b>{_e(c.get('title'))}</b>", s["cell"]),
                         Paragraph(f"<font color='{_hex(col.get(c.get('status'), MUTED))}'><b>{_e(c.get('result') or '-')}</b></font>", s["cell"]),
                         Paragraph(_e(_cap(c.get("detail"), L("check"))), s["small"])])
        out += [_grid(rows, [42 * mm, 18 * mm, 114 * mm], head_bg=PINK), Spacer(1, 4)]
    return out


def _pattern_lines(integrity, s):
    """v95: phone beside the laptop / second monitor / thinking vs reading - 3 short lines."""
    p = (integrity or {}).get("pattern")
    if not p:
        return []
    out = [Paragraph("Pattern checks", s["bold"])]
    for label, key in (("Phone / notes beside the laptop", "phone_side"), ("Second monitor", "second_monitor"),
                       ("Thinking vs reading", "thinking")):
        if p.get(key):
            out.append(Paragraph(f"• <b>{label}:</b> {_e(_cap(p[key], L("pattern")))}", s["cell"]))
    return out + [Spacer(1, 4)]


def _question_table(data, s):
    """v97: the old "Eye Movement Detection + AI Answer Check" block, kept short:
    5 stat tiles, the main reasons per flagged answer, and one row per question with the
    observation (summary + eyes / voice / phone) and the Human / AI verdict."""
    integrity = data.get("integrity") or {}
    rows_in = integrity.get("questions") or []
    if not rows_in:
        return []
    from app.services.human_ai_service import question_verdict

    flag = data.get("human_ai")
    gaze = data.get("gaze") or {}
    g_rows = {r.get("question"): r for r in gaze.get("questions") or []}

    banner = Table([[Paragraph("Eye Movement Detection + AI Answer Check (is the candidate reading?)",
                               ParagraphStyle("c_ban", parent=s["head"], fontSize=10.5, leading=13))]],
                   colWidths=[174 * mm])
    banner.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, -1), PINK), ("TOPPADDING", (0, 0), (-1, -1), 5),
                                ("BOTTOMPADDING", (0, 0), (-1, -1), 5), ("LEFTPADDING", (0, 0), (-1, -1), 8)]))
    out = [Spacer(1, 6)]

    # stat tiles
    summ = gaze.get("summary") or {}
    reading_n = sum(1 for r in rows_in if r["mode"] == "READING")
    risk_rows = [r for r in rows_in if r["risk_level"] != "LOW"]
    max_risk = max([r["risk"] for r in rows_in] or [0])
    overall = "HIGH" if integrity.get("high_count") else "MEDIUM" if risk_rows else "LOW"
    score = int((flag or {}).get("ai_score") or 0)
    gp = summ.get("gaze_pct")
    tiles = [
        ("Gaze on screen", f"{gp}%" if gp is not None else "-", "of answer time",
         GREEN if gp is not None and gp >= 90 else AMBER if gp is not None and gp >= 75 else RED if gp is not None else MUTED),
        ("Off-screen glances", str(summ.get("glances", "-")) if summ else "-", "all questions", colors.HexColor("#2563EB")),
        ("Reading pattern", f"{reading_n}/{len(rows_in)}", f"{reading_n} answer(s) flagged", RED if reading_n else GREEN),
        ("Review score", f"{score}/100", "not a probability", RED if score >= 55 else AMBER if score >= 25 else GREEN),
        ("AI-answer risk", f"{overall} ({max_risk})", ("review " + ", ".join(integrity.get("review_qs") or [])) if integrity.get("review_qs") else "no answer flagged",
         LEVEL[overall]),
    ]
    big = ParagraphStyle("c_big", parent=s["cell"], fontSize=11.5, leading=14)
    tt = Table([[Paragraph(_e(a), s["small"]) for a, *_ in tiles],
                [Paragraph(f"<font color='{_hex(c)}'><b>{_e(v)}</b></font>", big) for _a, v, _n, c in tiles],
                [Paragraph(_e(n), s["small"]) for _a, _v, n, _c in tiles]], colWidths=[34.8 * mm] * 5)
    tt.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.4, LINE), ("INNERGRID", (0, 0), (-1, -1), 0.4, LINE),
                            ("VALIGN", (0, 0), (-1, -1), "TOP"), ("TOPPADDING", (0, 0), (-1, -1), 2),
                            ("BOTTOMPADDING", (0, 0), (-1, -1), 2)]
                           + [("LINEABOVE", (i, 0), (i, 0), 2.5, c) for i, (_a, _v, _n, c) in enumerate(tiles)]))
    out += [KeepTogether([banner, Spacer(1, 4), tt]), Spacer(1, 5)]

    # main reasons per flagged answer
    reasons = []
    high = [r for r in rows_in if r["risk_level"] == "HIGH"]
    if high:
        reasons.append(f"<b>{len(high)} answer(s) rated HIGH</b> (likely reading / not own words).")
    for r in risk_rows:
        why = ", ".join(r["r_why"][:L("reasons_n")]) or "some signs"
        line = f"<b>{r['label']}: {r['risk_level']} ({r['risk']}/100)</b> - {_e(_cap(why, L('reason')))}."
        if r.get("ask_follow_up"):
            line += f" Ask a follow-up on {r['label']}."
        reasons.append(line)
    if integrity.get("structure_line"):
        reasons.append(_e(_cap(integrity["structure_line"], L("reason"))))
    if reasons:
        out += [Paragraph("Main reasons", s["bold"])] + [Paragraph("• " + l, s["cell"]) for l in reasons] + [Spacer(1, 4)]

    # one row per question
    sh = ParagraphStyle("c_qh", parent=s["head"], fontSize=7, leading=8.4)
    ctr = ParagraphStyle("c_ctr", parent=s["center_head"], fontSize=7.2, leading=8.8)
    obs_st = ParagraphStyle("c_obs", parent=s["small"], fontSize=7.2, leading=8.9)
    head = [Paragraph(h, sh) for h in ("#", "Gaze on<br/>screen", "Looked<br/>away", "Reading?", "Observation (summary + eyes / voice / phone)", "AI risk", "Human /<br/>AI")]
    table, extra = [head], []
    who_color = {"Human": GREEN, "Check": AMBER, "AI": RED, "-": MUTED}
    for i, r in enumerate(rows_in, start=1):
        who = r.get("who") or question_verdict(flag, r["q"], g_rows.get(r["q"]))[0]
        obs = f"<b>{_e(_cap(r.get('summary') or ('no concern' if r['risk_level'] == 'LOW' else 'some signs'), L('obs_sum')))}</b>"
        eyes = _cap(r.get("eyes_text") or "")
        if eyes:
            obs += f"<br/>{_e(eyes)}"
        table.append([
            Paragraph(f"<b>{r['label']}</b>", s["cell"]),
            Paragraph("-" if r["gaze_pct"] is None else f"{r['gaze_pct']}%", s["cell"]),
            Paragraph("-" if r["glances"] is None else str(r["glances"]), s["cell"]),
            Paragraph(f"<font color='{_hex(MODE.get(r['mode'], MUTED))}'><b>{_e(r['mode'].title())}</b></font>", s["cell"]),
            Paragraph(obs, obs_st),
            Paragraph(f"<b>{r['risk_level']}</b><br/>{r['risk']}/100", ctr),
            Paragraph(f"<b>{_e(who)}</b>", ctr),
        ])
        extra += [("BACKGROUND", (5, i), (5, i), LEVEL[r["risk_level"]]),
                  ("BACKGROUND", (6, i), (6, i), who_color.get(who, MUTED))]
    out += [_grid(table, [9 * mm, 14 * mm, 13 * mm, 17 * mm, 92 * mm, 15 * mm, 14 * mm], head_bg=PINK,
                  extra=extra + [("VALIGN", (0, 1), (-1, -1), "TOP")]),
            Paragraph("Camera / voice / text signals are indicators, not proof.", s["small"])]
    return out


# ------------------------------------------------------------------ page 3

def _eye_short(ml, s, st):
    if not ml or not (ml.get("trained") or ml.get("frames")):
        return []
    from app.services.eye_ml_report import _f, screen_map_drawing

    trained = bool(ml.get("trained"))
    tr = ml.get("tracker") or {}
    title = "Eye movement - " + ("Random Forest" if trained else "estimated gaze")
    note = ("Random Forest trained on the candidate's own 25-dot calibration." if trained else
            f"Random Forest did not run ({_e(ml.get('why') or 'no eye calibration')}); gaze estimated from head / eye angles.")
    P = lambda v: Paragraph(_e(v), s["cell"])
    B = lambda v: Paragraph(f"<b>{_e(v)}</b>", s["cell"])
    match = tr.get("match", 0)
    kv = Table([[P("Frames (valid)"), B(f"{ml.get('frames', 0)} ({ml.get('valid', 0)})")],
                [P("Directions seen"), B(f"{ml.get('detected', 0)} / 9")],
                [P("Duration"), B(f"{_f(ml.get('duration_s'), 0)} s")],
                [P("Comparisons"), B(tr.get("total_comparisons", 0))],
                [P("MATCH (same spot again)"), Paragraph(f"<font color='#DC2626'><b>{match}</b></font>", s["cell"])],
                [P("NO MATCH"), B(tr.get("no_match", 0))]],
               colWidths=[32 * mm, 18 * mm])
    kv.setStyle(TableStyle([("LINEBELOW", (0, 0), (-1, -1), 0.4, LINE), ("TOPPADDING", (0, 0), (-1, -1), 3),
                            ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]))
    # v97: the screen map at full size (as in the long report), the numbers beside it
    side = Table([[screen_map_drawing(ml, L("map_mm") * mm), kv]], colWidths=[124 * mm, 50 * mm])
    side.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 0)]))
    out = [_section(title, st), Paragraph(note + " MATCH = looked at the same spot again 5-300 s later "
                                          "(dX, dY, dDistance all within 2 cm).", s["small"]), Spacer(1, 3), side]

    matches = [c for c in ml.get("comparisons") or [] if c.get("result") == "MATCH"]
    if matches:
        best = sorted(matches, key=lambda c: float(c.get("distance_difference_cm") or 9e9))[:L("matches")]
        best.sort(key=lambda c: float((c.get("second") or {}).get("start_time") or 0))
        rows = [[Paragraph(h, s["head"]) for h in ("Question", "Zone", "1st look (X, Y cm)", "2nd look (X, Y cm)", "dDist (cm)", "Gap")]]
        for c in best:
            a, b = c.get("first") or {}, c.get("second") or {}
            rows.append([P(b.get("tag") or "-"), P(c.get("zone")), P(f"{_f(a.get('x_cm'))}, {_f(a.get('y_cm'))}"),
                         P(f"{_f(b.get('x_cm'))}, {_f(b.get('y_cm'))}"), P(_f(c.get("distance_difference_cm"))),
                         P(f"{_f(c.get('gap_s'), 0)} s")])
        more = len(matches) - len(best)
        out += [Spacer(1, 4), KeepTogether([
                Paragraph(f"Closest {len(best)} of {len(matches)} MATCHes" + (f" ({more} more not shown)" if more else ""), s["bold"]),
                _grid(rows, [22 * mm, 26 * mm, 36 * mm, 36 * mm, 24 * mm, 30 * mm])])]
    return out


_Q = re.compile(r"\bQ(\d+)\b")


def _timeline_short(integrity, s, st):
    if not integrity:
        return []
    out = []
    groups = {}
    for t in integrity.get("timeline") or []:
        if t.get("type") == "snapshot":
            continue  # the photo page shows them
        m = _Q.search(t.get("detail") or "")
        key = (t["event"], m.group(1) if m else None)
        g = groups.get(key)
        if g:
            g["n"] += 1
        else:
            groups[key] = {"time": t.get("time"), "sec": t.get("sec"), "event": t["event"],
                           "q": key[1], "detail": t.get("detail") or "", "n": 1}
    rows_all = sorted(groups.values(), key=lambda g: (g["sec"] is None, g["sec"] or 0))
    # detection summary: every kind once with its full count (nothing is hidden, only the rows are limited)
    kinds = {}
    for g in rows_all:
        k = kinds.setdefault(g["event"], {"n": 0, "qs": [], "time": g["time"]})
        k["n"] += g["n"]
        if g["q"] and f"Q{g['q']}" not in k["qs"]:
            k["qs"].append(f"Q{g['q']}")
    if kinds:
        top = sorted(kinds.items(), key=lambda kv: -kv[1]["n"])
        rows = [[Paragraph(h, s["head"]) for h in ("Detection", "Times", "In questions", "First at")]]
        for name, k in top[:L('types')]:
            rows.append([Paragraph(f"<b>{_e(name)}</b>", s["cell"]), Paragraph(str(k["n"]), s["cell"]),
                         Paragraph(_e(", ".join(sorted(k["qs"], key=lambda q: int(q[1:]))) or "-"), s["cell"]),
                         Paragraph(_e(k["time"]), s["cell"])])
        if len(top) > L('types'):
            rest = sum(k["n"] for _, k in top[L('types'):])
            rows.append([Paragraph(f"{len(top) - L('types')} other kind(s)", s["cell"]), Paragraph(str(rest), s["cell"]),
                         Paragraph("-", s["cell"]), Paragraph("", s["cell"])])
        out += [_section("Detections (summary)", st), _grid(rows, [62 * mm, 18 * mm, 70 * mm, 24 * mm]), Spacer(1, 4)]
    # timeline rows: max DETECTIONS_PER_TYPE per kind, max MAX_TIMELINE in all
    per, rows_cut = {}, []
    for g in rows_all:
        if per.get(g["event"], 0) >= DETECTIONS_PER_TYPE:
            continue
        per[g["event"]] = per.get(g["event"], 0) + 1
        rows_cut.append(g)
        if len(rows_cut) >= L("timeline"):
            break
    if rows_cut:
        rows = [[Paragraph(h, s["head"]) for h in ("Time", "Event", "Detail")]]
        for g in rows_cut:
            detail = re.sub(r"^Q\d+:\s*", "", g["detail"])
            q = f"Q{g['q']}: " if g["q"] else ""
            times = f"<b>x{g['n']}</b> " if g["n"] > 1 else ""
            rows.append([Paragraph(_e(g["time"]), s["cell"]), Paragraph(f"<b>{_e(g['event'])}</b>", s["cell"]),
                         Paragraph(times + _e(_cap(q + detail, L("detail"))), s["cell"])])
        more = len(rows_all) - len(rows_cut)
        out += [Paragraph("Event timeline (first examples)", s["bold"]),
                Paragraph(f"Max {DETECTIONS_PER_TYPE} rows per detection, {L('timeline')} in all. Time = minutes:seconds from the start; "
                          "x N = how many times in that question." + (f" {more} more row(s) not shown." if more else ""), s["small"]),
                _grid(rows, [16 * mm, 46 * mm, 112 * mm])]
    fusion = (integrity.get("fusion") or [])[:L("fusion")]
    if fusion:
        rows = [[Paragraph(h, s["head"]) for h in ("From - to", "Level", "What agreed")]]
        for f in fusion:
            c = RED if f["level"] == "Priority review" else AMBER
            rows.append([Paragraph(f"{f['from']} - {f['to']}", s["cell"]),
                         Paragraph(f"<font color='{_hex(c)}'><b>{_e(f['level'])}</b></font>", s["cell"]),
                         Paragraph(_e(_cap(f["what"], 140)), s["cell"])])
        n = len(integrity.get("fusion") or [])
        out += [Spacer(1, 4), KeepTogether([Paragraph(f"Behaviour fusion alerts ({len(fusion)} of {n})", s["bold"]), Spacer(1, 2),
                                            _grid(rows, [26 * mm, 30 * mm, 118 * mm])])]
    return out


# ------------------------------------------------------------------ page 4

def pick_photos(items, limit=None, per_type=PHOTOS_PER_TYPE):
    """Max `limit` photos and max `per_type` of one detection kind; every kind first (strongest first),
    then other questions, in time order."""
    limit = limit or L("photos")
    items = [e for e in (items or []) if isinstance(e, dict) and e.get("image")]
    items.sort(key=lambda e: (PHOTO_RANK.get(e.get("type"), 9), str(e.get("at") or "")))
    chosen, n_type, seen_q = [], {}, set()

    def take(e):
        t = e.get("type")
        if len(chosen) >= limit or e in chosen or n_type.get(t, 0) >= per_type:
            return
        n_type[t] = n_type.get(t, 0) + 1
        seen_q.add(e.get("question"))
        chosen.append(e)

    for e in items:  # pass 1: one photo of every detection kind
        if e.get("type") not in n_type:
            take(e)
    for e in items:  # pass 2: questions without a photo yet
        if e.get("question") not in seen_q:
            take(e)
    for e in items:  # pass 3: fill up (still max per_type per kind)
        take(e)
    chosen.sort(key=lambda e: str(e.get("at") or ""))
    return chosen, len(items)


def _photos_short(data, s, st):
    from app.services.integrity_report_service import SNAPSHOT_LABELS, _dt, _rel, mmss
    from app.services.pdf_report_service import EVENT_LABELS

    chosen, total = pick_photos(data.get("evidence"))
    if not chosen:
        return []
    start = _dt(data.get("started_at"))
    cap = ParagraphStyle("c_cap", parent=s["small"], alignment=1, fontSize=7.2, leading=8.8)
    cells = []
    for e in chosen:
        try:
            raw = base64.b64decode(e["image"].split(",", 1)[-1])
            img = RLImage(BytesIO(raw))
            ratio = img.imageHeight / float(img.imageWidth or 1)
            # v103: bigger photos, 3 per row
            img.drawWidth = 50 * mm
            img.drawHeight = min(37 * mm, 50 * mm * ratio)
            img.drawWidth = img.drawHeight / ratio if ratio else 50 * mm
        except Exception:
            continue
        label = SNAPSHOT_LABELS.get(e.get("type")) or EVENT_LABELS.get(e.get("type"), str(e.get("type") or ""))
        rel = _rel(e.get("at"), start)
        when = mmss(rel) if rel is not None else ""
        q = f"Q{e['question']} · " if e.get("question") else ""
        cells.append([img, Paragraph(f"<b>{_e(label)}</b><br/>{_e(q + when)}", cap)])
    if not cells:
        return []
    rows = []
    for i in range(0, len(cells), 3):
        chunk = cells[i:i + 3] + [["", ""]] * (3 - len(cells[i:i + 3]))
        rows += [[c[0] for c in chunk], [c[1] for c in chunk]]
    t = Table(rows, colWidths=[58 * mm] * 3)
    t.setStyle(TableStyle([("ALIGN", (0, 0), (-1, -1), "CENTER"), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                           ("TOPPADDING", (0, 0), (-1, -1), 2), ("BOTTOMPADDING", (0, 0), (-1, -1), 2)]))
    more = total - len(cells)
    return [_section("Evidence photos", st),
            Paragraph(f"{len(cells)} of {total} photos (max {L('photos')}, max {PHOTOS_PER_TYPE} per detection; every kind first, "
                      "the strongest signs first)" + (f"; {more} more not shown." if more > 0 else "."), s["small"]),
            Spacer(1, 2), t]


def _feedback_short(data, s, st):
    """v102: every question with the candidate's FULL answer and the full feedback (never cut)."""
    questions = list(data.get("qa") or [])
    out = [_section("Question feedback (every answer, in full)", st)]
    if not questions:
        return out + [Paragraph("No answered questions were recorded.", s["small"])]
    qst = ParagraphStyle("c_q", parent=s["bold"], fontSize=8.8, leading=11, spaceBefore=4)
    for i, item in enumerate(questions, start=1):
        label = "Follow-up" if item.get("is_follow_up") else f"Q{item.get('order') or i}"
        overall = item.get("overall")
        mark = f" <font color='#6D3BEA'>[{float(overall):.0f}/100]</font>" if overall is not None else ""
        answer = " ".join(_latin(item.get("answer")).split()) or "(no answer given)"
        block = [Paragraph(f"{label}: {_e(_latin(item.get('question')))}{mark}", qst),
                 Paragraph(f"<b>Answer:</b> {_e(answer)}", s["cell"])]
        fb = " ".join(str(item.get("feedback") or "").split())
        if fb:
            block.append(Paragraph(f"<b>Feedback:</b> {_e(fb)}", s["cell"]))
        out += block
    return out


# ------------------------------------------------------------------ build

def build_compact_report_pdf(data: dict) -> bytes:
    """v98: built again with tighter limits (level 0 -> 3) until it fits in MAX_PAGES (4)."""
    pdf = b""
    for level in range(4):
        token = _LEVEL.set(level)
        try:
            pdf, pages = _build_once(data)
        finally:
            _LEVEL.reset(token)
        if pages <= MAX_PAGES:
            break
    return pdf


def _build_once(data: dict):
    from app.services.eye_ml_report import summary_line as eml_summary_line
    from app.services.pdf_report_service import _eye_movement_data, _monitoring_lines, _skill_summary, _styles
    from app.services.reading_pattern_report import summary_line as rp_summary_line

    st = _styles()
    s = _ig_styles()
    integrity = data.get("integrity")
    buffer = BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=14 * mm,
                            bottomMargin=14 * mm,
                            title=f"Interview report - {data.get('candidate_name') or 'Candidate'}")

    story = _page_one(data, st, s, _skill_summary(data.get("skills") or {}))

    # integrity (flows on from page 1, no forced page break)
    story += [CondPageBreak(60 * mm)]
    story += _identity_short(data.get("identity"), data.get("identity_photos"), st, s)
    eml = _eye_movement_data(data)
    lines = sections.monitoring_lines(integrity, _monitoring_lines(data))
    extra = eml_summary_line(eml) or rp_summary_line(data.get("reading_pattern"))
    lines = [l for l in lines if not l.startswith("The review score is")]  # said once below the table
    lines = lines[:L("monitoring") - (1 if extra else 0)] + ([extra] if extra else [])
    story += [_section("Monitoring summary", st)] + [Paragraph("• " + _e(_cap(l, 230)), s["body"]) for l in lines]
    story += _human_ai_line(data.get("human_ai"), s)
    story += _question_table(data, s)
    story += [Spacer(1, 4)] + _pattern_lines(integrity, s)

    # eye movement + timeline
    story += [CondPageBreak(110 * mm)]
    eye = _eye_short(eml, s, st)
    if not eye:  # v95: never drop the section silently - say why it is empty
        why = ((data.get("eye_ml") or {}).get("why") or (data.get("reading_pattern") or {}).get("why") or "").strip()
        eye = [_section("Eye movement", st),
               Paragraph("<b>Not measured for this interview.</b> " + _e(why or "No eye-movement data reached the server: the 25-dot "
                         "eye calibration was skipped or failed, the camera was off, or the page was reloaded / left during the "
                         "interview.") + " Gaze on screen and looked-away counts per question are still in the table above.",
                         s["body"])]
    story += eye
    story += [CondPageBreak(50 * mm)]
    story += _timeline_short(integrity, s, st)

    # photos + feedback
    story += [CondPageBreak(95 * mm)]
    story += _photos_short(data, s, st)
    story += _feedback_short(data, s, st)
    story += [Spacer(1, 6), Paragraph("Webcam and voice signals are indicators, not proof.", s["small"])]
    doc.build(story)
    return buffer.getvalue(), doc.page
