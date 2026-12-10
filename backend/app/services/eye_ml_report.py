"""
ML EYE MOVEMENT DETECTION - RANDOM FOREST: report section (AI Interview PDF)
===========================================================================

Same sections as the ML_Eye_Movement_RF "eye_movement_report" PDF:
  1 Report summary        2 Direction comparison      3 Model performance (validation)
  4 Model training info   5 First vs second occurrence comparison
  6 Evidence for flagged patterns                     7 All recorded tracker occurrences
  8 Live prediction records (sections 8 + 9 of the project are one table here: same rows)

Input: review.liveness["eye_ml"] = app.services.eye_ml.EyeMLSession.summary().
"""

from __future__ import annotations

from datetime import datetime, timezone
from html import escape

from reportlab.lib import colors
from reportlab.lib.units import mm
from reportlab.graphics.shapes import Circle, Drawing, Line, Rect, String
from reportlab.platypus import Paragraph, Spacer, Table, TableStyle

INK = colors.HexColor("#1c1b3a")
LINE = colors.HexColor("#d9dcec")
RED = colors.HexColor("#dc2626")
SOFT_RED = colors.HexColor("#fdecec")
SOFT = colors.HexColor("#f4f5fb")


def _clock(ms) -> str:
    try:
        return datetime.fromtimestamp(float(ms) / 1000, tz=timezone.utc).astimezone().strftime("%d-%m-%Y %H:%M:%S")
    except Exception:
        return "-"


def _rel(ms, start_ms) -> str:
    try:
        s = max(0.0, (float(ms) - float(start_ms)) / 1000)
        return f"{int(s // 60):02d}:{s % 60:04.1f}"
    except Exception:
        return "-"


def _f(v, d=2):
    try:
        return f"{float(v):.{d}f}"
    except (TypeError, ValueError):
        return "--"


def _grid(rows, widths, extra=None, head=True):
    try:
        t = Table(rows, colWidths=widths, repeatRows=1 if head else 0, splitInRow=1)
    except TypeError:
        t = Table(rows, colWidths=widths, repeatRows=1 if head else 0)
    style = [("GRID", (0, 0), (-1, -1), 0.4, LINE), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
             ("TOPPADDING", (0, 0), (-1, -1), 2), ("BOTTOMPADDING", (0, 0), (-1, -1), 2),
             ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3)]
    if head:
        style.append(("BACKGROUND", (0, 0), (-1, 0), INK))
    t.setStyle(TableStyle(style + (extra or [])))
    return t


def summary_line(ml: dict | None) -> str | None:
    if not ml or not (ml.get("trained") or ml.get("frames")):
        return None
    tr = ml.get("tracker") or {}
    if not ml.get("trained"):
        return (f"Eye movement (estimated gaze - the Random Forest did not run: {ml.get('why') or 'no calibration'}): "
                f"{ml.get('valid', 0)} of {ml.get('frames', 0)} frames placed on the screen, {ml.get('detected', 0)} / 9 "
                f"directions; repeated reading tracker {tr.get('match', 0)} MATCH (flag raised) of "
                f"{tr.get('total_comparisons', 0)} comparison(s).")
    return (f"ML eye movement (Random Forest, own calibration): {ml.get('valid', 0)} of {ml.get('frames', 0)} frames "
            f"predicted, {ml.get('detected', 0)} / 9 directions; repeated reading tracker {tr.get('match', 0)} MATCH "
            f"(flag raised) of {tr.get('total_comparisons', 0)} comparison(s).")


# visualization.py of the project (BGR there, RGB here)
DIRECTION_COLORS = {
    "TOP_LEFT": (0, 150, 255), "TOP": (0, 200, 255), "TOP_RIGHT": (0, 255, 200),
    "LEFT": (200, 0, 255), "CENTER": (0, 220, 0), "RIGHT": (255, 200, 0),
    "BOTTOM_LEFT": (255, 0, 180), "BOTTOM": (255, 120, 0), "BOTTOM_RIGHT": (255, 0, 0),
}
DIR_GRID = [["TOP_LEFT", "TOP", "TOP_RIGHT"], ["LEFT", "CENTER", "RIGHT"], ["BOTTOM_LEFT", "BOTTOM", "BOTTOM_RIGHT"]]


def _rgb(t, a=1.0):
    return colors.Color(t[0] / 255, t[1] / 255, t[2] / 255, alpha=a)


def screen_map_drawing(ml: dict, width_pt: float = 300) -> Drawing:
    """draw_screen_map() of the project's visualization.py, for the whole interview:
    dark screen, the 3 x 3 zones with 2 vertical + 2 horizontal grid lines, white border, centre cross.
    Each zone is filled in its direction colour (stronger = looked there more) with its %; grey dots =
    predicted gaze points, white/red dots = the spots looked at AGAIN (MATCH)."""
    w_cm, h_cm = (ml.get("screen_cm") or [30, 19])[:2]
    w_cm, h_cm = float(w_cm or 30), float(h_cm or 19)
    W = float(width_pt)
    H = W * h_cm / w_cm
    pad_b = 16
    d = Drawing(W, H + pad_b)
    x0, y0 = 0.0, float(pad_b)
    d.add(Rect(x0, y0, W, H, fillColor=colors.HexColor("#282828"), strokeColor=None))
    pct = {r["dir"]: float(r.get("pct") or 0) for r in ml.get("directions") or []}
    top = max(pct.values()) if pct else 0
    for r in range(3):
        for c in range(3):
            name = DIR_GRID[r][c]
            p = pct.get(name, 0)
            zx, zy = x0 + c * W / 3, y0 + (2 - r) * H / 3
            if p > 0 and top > 0:
                d.add(Rect(zx, zy, W / 3, H / 3, fillColor=_rgb(DIRECTION_COLORS[name], 0.18 + 0.67 * p / top),
                           strokeColor=None))
            d.add(String(zx + 4, zy + H / 3 - 10, name.replace("_", " "), fontName="Helvetica", fontSize=6.5,
                         fillColor=colors.white))
            d.add(String(zx + W / 3 - 4, zy + 4, f"{p:.1f}%", fontName="Helvetica-Bold", fontSize=9,
                         fillColor=colors.white, textAnchor="end"))
    grey = colors.HexColor("#a0a0a0")
    for c in (1, 2):  # 2 vertical grid lines
        d.add(Line(x0 + c * W / 3, y0, x0 + c * W / 3, y0 + H, strokeColor=grey, strokeWidth=1.2))
    for r in (1, 2):  # 2 horizontal grid lines
        d.add(Line(x0, y0 + r * H / 3, x0 + W, y0 + r * H / 3, strokeColor=grey, strokeWidth=1.2))
    d.add(Rect(x0, y0, W, H, fillColor=None, strokeColor=colors.white, strokeWidth=1.6))  # outer border
    cx, cy = x0 + W / 2, y0 + H / 2  # centre marker
    d.add(Line(cx - 5, cy, cx + 5, cy, strokeColor=grey, strokeWidth=0.8))
    d.add(Line(cx, cy - 5, cx, cy + 5, strokeColor=grey, strokeWidth=0.8))

    def to_pt(xc, yc):  # centre = (0, 0) cm, up = negative Y
        xc = max(-w_cm / 2, min(w_cm / 2, float(xc)))
        yc = max(-h_cm / 2, min(h_cm / 2, float(yc)))
        return x0 + (xc / w_cm + 0.5) * W, y0 + (0.5 - yc / h_cm) * H

    for rec in ml.get("records") or []:  # raw gaze points
        if isinstance(rec.get("x"), (int, float)) and isinstance(rec.get("y"), (int, float)):
            px, py = to_pt(rec["x"], rec["y"])
            d.add(Circle(px, py, 1.1, fillColor=colors.Color(0.85, 0.85, 0.85, alpha=0.55), strokeColor=None))
    for cmp in ml.get("comparisons") or []:  # spots looked at again
        if cmp.get("result") != "MATCH":
            continue
        for occ, rad in ((cmp.get("first") or {}, 3.2), (cmp.get("second") or {}, 4.2)):
            if isinstance(occ.get("x_cm"), (int, float)) and isinstance(occ.get("y_cm"), (int, float)):
                px, py = to_pt(occ["x_cm"], occ["y_cm"])
                d.add(Circle(px, py, rad + 1.2, fillColor=colors.black, strokeColor=None))
                d.add(Circle(px, py, rad, fillColor=colors.white, strokeColor=None))
                d.add(Circle(px, py, rad * 0.45, fillColor=RED, strokeColor=None))
    d.add(String(x0, 3, f"screen {w_cm:g} x {h_cm:g} cm  -  grey dots = gaze, white/red dots = same spot looked at again (MATCH)",
                 fontName="Helvetica", fontSize=7, fillColor=colors.HexColor("#555a70")))
    return d


def eye_ml_story(ml: dict | None, st: dict) -> list:
    if not ml or not (ml.get("trained") or ml.get("frames")):
        return []
    trained = bool(ml.get("trained"))
    from app.services.pdf_integrity_sections import _styles as _ig_styles
    s = {**_ig_styles(), **{k: v for k, v in (st or {}).items() if k == "h2"}}
    cell, small, head, bold = s["cell"], s["small"], s["head"], s["bold"]
    P = lambda v, sty=cell: Paragraph(escape(str(v)), sty)
    H = lambda v: Paragraph(escape(str(v)), head)
    start = ml.get("started_ms")
    tr = ml.get("tracker") or {}
    m = ml.get("metrics") or {}
    tinfo = ml.get("training") or {}
    w, h = (ml.get("screen_cm") or [30, 19])[:2]

    how = ("Random Forest classifier (9 directions) and regressor (X, Y in cm, centre = 0,0, up = negative Y) "
           f"trained on the candidate's OWN dot calibration ({w:.0f} x {h:.0f} cm screen)." if trained else
           f"The Random Forest did NOT run ({ml.get('why') or 'no eye calibration'}). X / Y are ESTIMATED from the "
           f"calibrated head / eye angles on a {w:.0f} x {h:.0f} cm screen - less exact than the trained model.")
    out = [Paragraph("Eye Movement Detection - " + ("Random Forest" if trained else "estimated gaze"), s["h2"]),
           Paragraph(how + " Repeated reading "
                     "tracker: CENTER -> ZONE -> CENTER occurrences, each compared with the previous one in the same zone "
                     "5-300 s later; MATCH = |dX|, |dY| and |dDistance| all <= the tolerance. Indicators for review, not proof.",
                     small), Spacer(1, 3)]

    # 1 summary
    out.append(Paragraph("1. Report summary", bold))
    kv = [("Total Frames Processed", ml.get("frames", 0)), ("Valid Predictions", ml.get("valid", 0)),
          ("Detection Failures", ml.get("failures", 0)), ("Directions Detected", f"{ml.get('detected', 0)} / 9"),
          ("Session Duration", f"{_f(ml.get('duration_s'), 1)} seconds"),
          ("Unique Directions", ml.get("detected", 0)),
          ("Total Comparisons", tr.get("total_comparisons", 0)), ("MATCH (flag raised)", tr.get("match", 0)),
          ("NO MATCH", tr.get("no_match", 0)), ("X tol (cm)", _f(tr.get("x_tolerance_cm"))),
          ("Y tol (cm)", _f(tr.get("y_tolerance_cm"))), ("Distance tol (cm)", _f(tr.get("distance_tolerance_cm"))),
          ("Min gap (s)", _f(tr.get("min_gap_s"))), ("Max gap (s)", _f(tr.get("max_gap_s")))]
    rows = [[H("Metric"), H("Result"), H("Metric"), H("Result")]]
    for i in range(0, len(kv), 2):
        a, b = kv[i], kv[i + 1] if i + 1 < len(kv) else ("", "")
        rows.append([P(a[0]), P(a[1]), P(b[0]), P(b[1])])
    extra = [("TEXTCOLOR", (3, 4), (3, 4), RED)] if tr.get("match") else []
    out += [_grid(rows, [45 * mm, 35 * mm, 45 * mm, 35 * mm], extra),
            Paragraph(f"Session started: {_clock(start)}   Session ended: {_clock(ml.get('ended_ms'))}"
                      + (f"   Failures by reason: {', '.join(f'{k} {v}' for k, v in (ml.get('fail_by') or {}).items())}"
                         if ml.get("fail_by") else ""), small), Spacer(1, 4)]

    # 2 directions
    out.append(Paragraph("2. Direction comparison", bold))
    rows = [[H("Direction"), H("Occurrences"), H("Percentage")]]
    for d in ml.get("directions") or []:
        rows.append([P(d["dir"]), P(d["n"]), P(f"{_f(d['pct'])}%")])
    out += [_grid(rows, [50 * mm, 35 * mm, 35 * mm]), Spacer(1, 4)]
    out += [Paragraph("Screen map - where the candidate looked on the screen during the interview", bold),
            screen_map_drawing(ml, 115 * mm), Spacer(1, 5)]

    if not trained:
        out += [Paragraph("3. Model performance / 4. Model training information", bold),
                Paragraph(f"Not available: the Random Forest was not trained ({escape(str(ml.get('why') or 'no eye calibration'))}).", small),
                Spacer(1, 4)]
    # 3 model performance
    if trained:
        out.append(Paragraph("3. Model performance - validation on the candidate's calibration (not the live session)", bold))
        rows = [[H("Classifier metric"), H("Value")],
                [P("Validation method"), P(m.get("validation", "--"))], [P("Accuracy"), P(_f(m.get("accuracy")))],
                [P("Macro precision"), P(_f(m.get("precision_macro")))], [P("Macro recall"), P(_f(m.get("recall_macro")))],
                [P("Macro F1-score"), P(_f(m.get("f1_macro")))], [P("Validation samples"), P(m.get("clf_samples", "--"))]]
        out += [_grid(rows, [60 * mm, 80 * mm]), Spacer(1, 3)]
        rows = [[H("Regressor metric"), H("Value")],
                [P("X MAE"), P(f"{_f(m.get('mae_x_cm'))} cm")], [P("Y MAE"), P(f"{_f(m.get('mae_y_cm'))} cm")],
                [P("X RMSE"), P(f"{_f(m.get('rmse_x_cm'))} cm")], [P("Y RMSE"), P(f"{_f(m.get('rmse_y_cm'))} cm")],
                [P("Mean distance error"), P(f"{_f(m.get('mean_distance_error_cm'))} cm")],
                [P("Median distance error"), P(f"{_f(m.get('median_distance_error_cm'))} cm")],
                [P("90th percentile error"), P(f"{_f(m.get('p90_distance_error_cm'))} cm")],
                [P("XY-derived direction accuracy"), P(_f(m.get("direction_accuracy_from_xy")))],
                [P("Validation samples"), P(m.get("reg_samples", "--"))]]
        out += [_grid(rows, [60 * mm, 80 * mm]), Spacer(1, 4)]

        # 4 training info
        out.append(Paragraph("4. Model training information", bold))
        rows = [[H("Training detail"), H("Value")], [P("Training samples"), P(tinfo.get("samples", "--"))],
                [P("Calibration dots"), P(tinfo.get("targets", "--"))], [P("Screen size"), P(tinfo.get("screen", "--"))],
                [P("Scikit-learn version"), P(tinfo.get("sklearn", "--"))], [P("Model created"), P(tinfo.get("created", "--"))]]
        out += [_grid(rows, [60 * mm, 80 * mm]), Spacer(1, 4)]

    # 5 comparisons
    comps = ml.get("comparisons") or []
    out.append(Paragraph("5. First vs second occurrence comparison", bold))
    if comps:
        rows = [[H(x) for x in ("ID", "Zone", "Occ.", "X", "Y", "Dist.", "Dur.", "Time", "dX", "dY", "dDist.", "Gap", "Result", "Flag")]]
        extra = []
        for c in comps:
            a, b = c.get("first") or {}, c.get("second") or {}
            hit = c.get("result") == "MATCH"
            r0 = len(rows)
            rows.append([P(c["id"]), P(c["zone"], small), P("First"), P(_f(a.get("x_cm"))), P(_f(a.get("y_cm"))),
                         P(_f(a.get("distance_cm"))), P(f"{_f(a.get('duration_s'))} s"), P(_rel(a.get("start_time", 0) * 1000, start)),
                         P("--"), P("--"), P("--"), P("--"), P("--"), P("--")])
            rows.append([P(c["id"]), P(c["zone"], small), P("Second"), P(_f(b.get("x_cm"))), P(_f(b.get("y_cm"))),
                         P(_f(b.get("distance_cm"))), P(f"{_f(b.get('duration_s'))} s"), P(_rel(b.get("start_time", 0) * 1000, start)),
                         P(_f(c.get("dx_cm"))), P(_f(c.get("dy_cm"))), P(_f(c.get("distance_difference_cm"))),
                         P(f"{_f(c.get('gap_s'))} s"), P(c.get("result")), P(c.get("flag"))])
            if hit:
                extra += [("BACKGROUND", (0, r0), (-1, r0 + 1), SOFT_RED), ("TEXTCOLOR", (12, r0 + 1), (13, r0 + 1), RED)]
        out += [_grid(rows, [8 * mm, 19 * mm, 11 * mm, 11 * mm, 11 * mm, 11 * mm, 12 * mm, 13 * mm, 10 * mm, 10 * mm,
                             11 * mm, 12 * mm, 15 * mm, 16 * mm], extra), Spacer(1, 4)]
    else:
        out += [Paragraph("No comparison: no zone was visited twice 5-300 s apart.", small), Spacer(1, 4)]

    # 6 evidence
    out.append(Paragraph("6. Evidence for flagged patterns (photos are in the evidence snapshots: 'Read the same spot again')", bold))
    flagged = [c for c in comps if c.get("result") == "MATCH"]
    rows = [[H(x) for x in ("ID", "Zone", "First occurrence", "Second occurrence", "Start", "End", "Duration")]]
    for c in flagged:
        a, b = c.get("first") or {}, c.get("second") or {}
        rows.append([P(c["id"]), P(c["zone"], small), P(f"#{a.get('id')} ({_f(a.get('x_cm'))}, {_f(a.get('y_cm'))})"),
                     P(f"#{b.get('id')} ({_f(b.get('x_cm'))}, {_f(b.get('y_cm'))})"),
                     P(_rel(b.get("start_time", 0) * 1000, start)), P(_rel(b.get("end_time", 0) * 1000, start)),
                     P(f"{_f(b.get('duration_s'))} s")])
    if not flagged:
        rows.append([P("--"), P("No flagged patterns"), P("--"), P("--"), P("--"), P("--"), P("--")])
    out += [_grid(rows, [10 * mm, 24 * mm, 34 * mm, 34 * mm, 18 * mm, 18 * mm, 18 * mm]), Spacer(1, 4)]

    # 7 occurrences
    occs = ml.get("occurrences") or []
    out.append(Paragraph("7. All recorded tracker occurrences", bold))
    rows = [[H(x) for x in ("ID", "Zone", "Occ. #", "X (cm)", "Y (cm)", "Dist. (cm)", "Start", "End", "Dur. (s)", "Samples", "Question", "Status")]]
    for o in occs:
        rows.append([P(o["id"]), P(o["zone"], small), P(o["number"]), P(_f(o["x_cm"])), P(_f(o["y_cm"])),
                     P(_f(o["distance_cm"])), P(_rel(o["start_time"] * 1000, start)), P(_rel(o["end_time"] * 1000, start)),
                     P(_f(o["duration_s"])), P(o["samples"]), P(f"Q{o['tag']}" if o.get("tag") else "-"), P(o["status"])])
    if not occs:
        rows.append([P("--")] + [P("No CENTER -> ZONE -> CENTER occurrence") ] + [P("")] * 10)
    out += [_grid(rows, [8 * mm, 22 * mm, 11 * mm, 13 * mm, 13 * mm, 14 * mm, 14 * mm, 14 * mm, 13 * mm, 13 * mm, 14 * mm, 18 * mm]),
            Spacer(1, 4)]

    # 8 live records
    recs = ml.get("records") or []
    total = ml.get("records_total", len(recs))
    out.append(Paragraph(f"8. Evidence - live prediction records ({len(recs)} of {total} kept records shown, spread over the "
                         "interview; Held = blink, the last prediction is held)", bold))
    rows = [[H(x) for x in ("Time", "Clock", "Direction", "X (cm)", "Y (cm)", "Confidence", "Status", "Question")]]
    for r in recs:
        rows.append([P(_rel(r["t"], start)), P(_clock(r["t"])[-8:]), P(r.get("dir") or "--", small), P(_f(r.get("x"))),
                     P(_f(r.get("y"))), P(_f(r.get("conf"))), P(r.get("status")), P(f"Q{r['tag']}" if r.get("tag") else "-")])
    out += [_grid(rows, [16 * mm, 18 * mm, 26 * mm, 17 * mm, 17 * mm, 18 * mm, 22 * mm, 16 * mm]), Spacer(1, 6)]
    return out
