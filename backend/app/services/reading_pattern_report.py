"""
REPEATED READING PATTERN - report section (AI Interview PDF)
============================================================

Same layout as the AI_CHEATING_DETECTION "Repeated Reading Pattern Report":
  * summary   : total comparisons, MATCH (flag raised), NO MATCH, tolerances, gap
  * comparison: 1st vs 2nd occurrence (X, Y, distance from centre in cm, duration,
                time, dX, dY, dDistance, gap, result, flag)
  * distance tolerance check (allowed range, |dDistance|, X / Y check)
  * all recorded occurrences

The numbers come from the browser (src/services/readingPattern.js) inside the
liveness totals: review.liveness["reading_pattern"].
"""

from __future__ import annotations

from datetime import datetime, timezone
from html import escape

from reportlab.lib import colors
from reportlab.lib.units import mm
from reportlab.platypus import Paragraph, Spacer, Table, TableStyle

INK = colors.HexColor("#1c1b3a")
LINE = colors.HexColor("#d9dcec")
RED = colors.HexColor("#dc2626")
GREEN = colors.HexColor("#059669")
SOFT_RED = colors.HexColor("#fdecec")


def _t(ms, started_ms) -> str:
    """mm:ss from the start of the interview (or the clock time)."""
    try:
        ms = float(ms)
    except (TypeError, ValueError):
        return "-"
    if started_ms:
        s = max(0, int(round((ms - started_ms) / 1000)))
        return f"{s // 60:02d}:{s % 60:02d}"
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%H:%M:%S")


def _f(v, sign=False) -> str:
    try:
        v = float(v)
    except (TypeError, ValueError):
        return "-"
    return f"{v:+.2f}" if sign else f"{v:.2f}"


def _started_ms(started_at) -> float | None:
    try:
        return datetime.fromisoformat(str(started_at).replace("Z", "+00:00")).timestamp() * 1000
    except Exception:
        return None


def _grid(rows, widths, extra=None):
    try:
        t = Table(rows, colWidths=widths, repeatRows=1, splitInRow=1)
    except TypeError:
        t = Table(rows, colWidths=widths, repeatRows=1)
    t.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), INK),
        ("GRID", (0, 0), (-1, -1), 0.4, LINE),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 2),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
        ("LEFTPADDING", (0, 0), (-1, -1), 2),
        ("RIGHTPADDING", (0, 0), (-1, -1), 2),
    ] + (extra or [])))
    return t


def summary_line(rp: dict | None) -> str | None:
    if not rp or not rp.get("total"):
        if rp and rp.get("occurrences"):
            return (f"Repeated reading pattern: {len(rp['occurrences'])} reading look(s) (centre -> zone -> centre), "
                    "no second look to compare.")
        return None
    return (f"Repeated reading pattern: {rp.get('matches', 0)} MATCH (flag raised) of {rp['total']} comparison(s) - "
            "the candidate looked at the SAME spot of the screen again (reading something placed there?).")


def reading_pattern_story(rp: dict | None, st: dict, started_at=None) -> list:
    """ReportLab flowables; [] when nothing was recorded."""
    if not rp or not (rp.get("occurrences") or rp.get("comparisons")):
        return []
    started = _started_ms(started_at)
    cfg = rp.get("config") or {}
    tol_x, tol_y, tol_d = cfg.get("tolX", 2.0), cfg.get("tolY", 2.0), cfg.get("tolD", 2.0)
    from app.services.pdf_integrity_sections import _styles as _ig_styles
    st = {**_ig_styles(), **{k: v for k, v in (st or {}).items() if k == "h2"}}
    cell = st["cell"]
    small = st["small"]
    head = st["head"]
    P = lambda v, s=cell: Paragraph(escape(str(v)), s)
    H = lambda v: Paragraph(escape(str(v)), head)

    out = [Paragraph("Repeated Reading Pattern (where on the screen the candidate keeps reading)", st["h2"]),
           Paragraph(
               "Each reading activity is a CENTER -> ZONE -> CENTER gaze sequence. The first occurrence in a zone is "
               "stored as the reference; the next occurrence is compared using its X, Y and distance from the centre "
               f"(estimated cm on a {cfg.get('screenW', 34.5)} x {cfg.get('screenH', 19.4)} cm screen). A MATCH is an "
               "indicator for review and is not proof of cheating.", small),
           Spacer(1, 3)]

    # ---- summary
    rows = [[H("Total comparisons"), H("MATCH (flag raised)"), H("NO MATCH"), H("X tol (cm)"), H("Y tol (cm)"),
             H("Distance tol (cm)"), H("Min / Max gap (s)")],
            [P(rp.get("total", 0)), P(rp.get("matches", 0)), P(rp.get("noMatch", 0)), P(_f(tol_x)), P(_f(tol_y)),
             P(_f(tol_d)), P(f"{cfg.get('minGapS', 5)} / {cfg.get('maxGapS', 300)}")]]
    extra = [("TEXTCOLOR", (1, 1), (1, 1), RED)] if rp.get("matches") else []
    out += [_grid(rows, [24 * mm, 26 * mm, 20 * mm, 18 * mm, 18 * mm, 24 * mm, 26 * mm], extra), Spacer(1, 5)]

    comps = (rp.get("comparisons") or [])[:40]
    if comps:
        out.append(Paragraph("First vs second occurrence (duration shown only for a MATCH)", st["bold"]))
        rows = [[H(h) for h in ("Zone", "Occ.", "X (cm)", "Y (cm)", "Dist. (cm)", "Dur. (s)", "Time", "dX", "dY",
                                "dDist.", "Gap (s)", "Result", "Flag")]]
        extra = []
        for c in comps:
            a, b = c.get("ref") or {}, c.get("occ") or {}
            m = bool(c.get("match"))
            r0 = len(rows)
            rows.append([P(c.get("zone"), small), P("1st"), P(_f(a.get("x"))), P(_f(a.get("y"))), P(_f(a.get("dist"))),
                         P(_f(a.get("dur")) if m else "-"), P(_t(a.get("start"), started)), P(_f(c.get("dX"), True)),
                         P(_f(c.get("dY"), True)), P(_f(c.get("dD"), True)), P(c.get("gap")),
                         P("MATCH" if m else "NO MATCH"), P("RAISED" if m else "NOT RAISED")])
            rows.append([P(""), P("2nd"), P(_f(b.get("x"))), P(_f(b.get("y"))), P(_f(b.get("dist"))),
                         P(_f(b.get("dur")) if m else "-"), P(_t(b.get("start"), started)), P(""), P(""), P(""), P(""),
                         P(""), P("")])
            for col in (0, 7, 8, 9, 10, 11, 12):
                extra.append(("SPAN", (col, r0), (col, r0 + 1)))
            if m:
                extra.append(("BACKGROUND", (0, r0), (-1, r0 + 1), SOFT_RED))
                extra.append(("TEXTCOLOR", (11, r0), (12, r0), RED))
        out += [_grid(rows, [22 * mm, 9 * mm, 12 * mm, 12 * mm, 13 * mm, 11 * mm, 12 * mm, 11 * mm, 11 * mm, 12 * mm,
                             11 * mm, 15 * mm, 15 * mm], extra), Spacer(1, 5)]

        out.append(Paragraph(
            f"Distance tolerance check: MATCH when |2nd distance - 1st distance| <= {_f(tol_d)} cm (boundaries "
            "included). The overall result is decided by the distance only; the X and Y checks are for information.",
            small))
        rows = [[H(h) for h in ("Zone", "1st dist.", "Allowed range (cm)", "2nd dist.", "|dDist.|", "Distance",
                                "X check", "Y check", "Overall", "Flag")]]
        extra = []
        for c in comps:
            a, b = c.get("ref") or {}, c.get("occ") or {}
            m = bool(c.get("match"))
            rows.append([P(c.get("zone"), small), P(_f(a.get("dist"))), P(f"{_f(c.get('lo'))} - {_f(c.get('hi'))}"),
                         P(_f(b.get("dist"))), P(_f(abs(float(c.get("dD") or 0)))), P("MATCH" if m else "NO MATCH"),
                         P("OK" if c.get("xOk") else "FAIL"), P("OK" if c.get("yOk") else "FAIL"),
                         P("MATCH" if m else "NO MATCH"), P("RAISED" if m else "NOT RAISED")])
            if m:
                extra.append(("BACKGROUND", (0, len(rows) - 1), (-1, len(rows) - 1), SOFT_RED))
        out += [_grid(rows, [24 * mm, 15 * mm, 26 * mm, 15 * mm, 15 * mm, 18 * mm, 15 * mm, 15 * mm, 18 * mm, 20 * mm],
                      extra), Spacer(1, 5)]

    occs = (rp.get("occurrences") or [])[:80]
    if occs:
        out.append(Paragraph("All recorded occurrences (photos of the MATCH moments are in the evidence snapshots)",
                             st["bold"]))
        rows = [[H(h) for h in ("Zone", "#", "X (cm)", "Y (cm)", "Dist. (cm)", "Start", "End", "Dur. (s)", "Samples",
                                "Question", "Status")]]
        for o in occs:
            rows.append([P(o.get("zone"), small), P(o.get("n")), P(_f(o.get("x"))), P(_f(o.get("y"))),
                         P(_f(o.get("dist"))), P(_t(o.get("start"), started)), P(_t(o.get("end"), started)),
                         P(_f(o.get("dur"))), P(o.get("samples")), P(f"Q{o['tag']}" if o.get("tag") else "-"),
                         P(o.get("status"), small)])
        out += [_grid(rows, [24 * mm, 7 * mm, 13 * mm, 13 * mm, 15 * mm, 13 * mm, 13 * mm, 13 * mm, 14 * mm, 15 * mm,
                             36 * mm]), Spacer(1, 6)]
    return out
