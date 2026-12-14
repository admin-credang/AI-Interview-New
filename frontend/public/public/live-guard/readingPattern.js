/*
 * EYE MOVEMENT TRACKER (v86) - the ML_Eye_Movement_RF report, without the server model.
 *
 * Every gaze sample (X / Y cm from the screen centre, y < 0 = up) is put in one of the project's
 * 9 directions (3 x 3 grid of the screen) and fed to a JavaScript copy of the project's
 * RepeatedReadingTracker (repeated_reading_tracker.py, rules unchanged):
 *   CENTER -> ZONE -> CENTER = one occurrence (mean X, Y; distance from the centre);
 *   it is compared with the PREVIOUS occurrence of the same zone when the gap is 5-300 s;
 *   MATCH = |dX| <= 2 and |dY| <= 2 and |dDistance| <= 2 cm  -> flag RAISED.
 * summary() returns the same shape as the server's Random Forest summary (app/services/eye_ml.py),
 * so both reports print the same "Eye Movement Detection" section. When the server's Random Forest
 * runs, its numbers are used instead; this tracker is the fallback (gaze estimated from the
 * calibrated head / eye angles).
 *
 * Pure code (no DOM). Live Guard console: window.ReadingPattern. AI Interview: src/services/readingPattern.js
 * (ES module copy). Keep both the same.
 */
(function (root) {
  "use strict";

  const DIRECTIONS = ["TOP_LEFT", "TOP", "TOP_RIGHT", "LEFT", "CENTER", "RIGHT", "BOTTOM_LEFT", "BOTTOM", "BOTTOM_RIGHT"];
  const GRID = [["TOP_LEFT", "TOP", "TOP_RIGHT"], ["LEFT", "CENTER", "RIGHT"], ["BOTTOM_LEFT", "BOTTOM", "BOTTOM_RIGHT"]];
  const DEFAULTS = { screenW: 30, screenH: 19, tolX: 2, tolY: 2, tolD: 2, minGapS: 5, maxGapS: 300, maxRecords: 1200, recordEveryMs: 250 };

  const zoneIdx = (v, size) => { const third = size / 6; return v < -third ? 0 : v > third ? 2 : 1; };
  function directionOf(x, y, w = DEFAULTS.screenW, h = DEFAULTS.screenH) { return GRID[zoneIdx(y, h)][zoneIdx(x, w)]; }
  const r2 = (v) => Math.round(v * 100) / 100;

  /** JavaScript copy of the project's RepeatedReadingTracker (times in seconds). */
  function createTracker(c) {
    const occurrences = [], comparisons = [], prevByZone = {}, counts = {};
    let current = null, nextId = 1, waiting = false;
    function finish(ts) {
      const it = current; current = null;
      if (!it || !it.xs.length) return null;
      const n = it.xs.length, x = it.xs.reduce((a, b) => a + b, 0) / n, y = it.ys.reduce((a, b) => a + b, 0) / n;
      const num = (counts[it.zone] = (counts[it.zone] || 0) + 1);
      const occ = { id: nextId++, zone: it.zone, number: num, x_cm: r2(x), y_cm: r2(y), distance_cm: r2(Math.hypot(x, y)), start_time: it.start, end_time: ts, duration_s: r2(ts - it.start), samples: n, status: "RECORDED", tag: it.tag };
      occurrences.push(occ);
      const prev = prevByZone[it.zone];
      let cmp = null;
      if (prev) {
        const gap = occ.start_time - prev.end_time;
        if (gap >= c.minGapS && gap <= c.maxGapS) {
          const dx = Math.abs(occ.x_cm - prev.x_cm), dy = Math.abs(occ.y_cm - prev.y_cm), dd = Math.abs(occ.distance_cm - prev.distance_cm);
          const m = dx <= c.tolX && dy <= c.tolY && dd <= c.tolD;
          cmp = { id: occ.id, zone: it.zone, first: { ...prev }, second: { ...occ }, dx_cm: r2(dx), dy_cm: r2(dy), distance_difference_cm: r2(dd), gap_s: r2(gap), result: m ? "MATCH" : "NO MATCH", flag: m ? "RAISED" : "NOT RAISED" };
          comparisons.push(cmp);
        }
      }
      prevByZone[it.zone] = occ;
      return cmp;
    }
    return {
      occurrences, comparisons,
      update(x, y, dir, ts, tag) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || !dir) return null;
        if (dir === "CENTER") { const d = current ? finish(ts) : null; waiting = true; return d; }
        if (!current) { if (!waiting) return null; current = { zone: dir, start: ts, xs: [], ys: [], tag }; waiting = false; }
        else if (current.zone !== dir) { current = null; waiting = false; return null; }
        current.xs.push(x); current.ys.push(y);
        return null;
      },
      summary() { const t = comparisons.length, m = comparisons.filter((x) => x.result === "MATCH").length; return { total_comparisons: t, match: m, no_match: t - m, x_tolerance_cm: c.tolX, y_tolerance_cm: c.tolY, distance_tolerance_cm: c.tolD, min_gap_s: c.minGapS, max_gap_s: c.maxGapS }; },
    };
  }

  function create(opts) {
    const c = { ...DEFAULTS, ...(opts || {}) };
    const onMatch = typeof c.onMatch === "function" ? c.onMatch : null;
    const tracker = createTracker(c);
    const dirCounts = Object.fromEntries(DIRECTIONS.map((d) => [d, 0]));
    const failBy = {};
    const records = [];
    let frames = 0, valid = 0, failures = 0, first = null, last = null, lastRec = -1e15;
    return {
      config: c,
      /** t: ms, x / y: cm from the centre (y < 0 = up); ok = usable sample; status = why not (NO_FACE, BLINK ...) */
      push(t, x, y, ok = true, tag = null, status = "") {
        frames++; if (first === null) first = t; last = t;
        const good = ok && Number.isFinite(x) && Number.isFinite(y);
        let dir = null;
        if (good) {
          const cx = Math.max(-c.screenW / 2, Math.min(c.screenW / 2, x)), cy = Math.max(-c.screenH / 2, Math.min(c.screenH / 2, y));
          dir = directionOf(cx, cy, c.screenW, c.screenH);
          valid++; dirCounts[dir]++;
          const cmp = tracker.update(cx, cy, dir, t / 1000, tag);
          if (cmp && cmp.result === "MATCH" && onMatch) { try { onMatch(cmp); } catch {} }
          x = cx; y = cy;
        } else { failures++; const k = status || "NO_GAZE"; failBy[k] = (failBy[k] || 0) + 1; }
        if (t - lastRec >= c.recordEveryMs || !good) {
          lastRec = t;
          records.push({ t: Math.round(t), status: good ? "Detected" : status || "NO_GAZE", dir, x: good ? r2(x) : null, y: good ? r2(y) : null, conf: null, tag });
          if (records.length > c.maxRecords) records.splice(0, records.length - c.maxRecords);
        }
      },
      summary(maxRecords = 400) {
        const tot = DIRECTIONS.reduce((s, d) => s + dirCounts[d], 0);
        let recs = records;
        if (recs.length > maxRecords) { const step = recs.length / maxRecords; recs = Array.from({ length: maxRecords }, (_, i) => records[Math.floor(i * step)]); }
        return {
          trained: false, method: "estimate", screen_cm: [c.screenW, c.screenH],
          frames, valid, failures, fail_by: { ...failBy },
          duration_s: first !== null ? r2((last - first) / 1000) : 0, started_ms: first, ended_ms: last,
          directions: DIRECTIONS.map((d) => ({ dir: d, n: dirCounts[d], pct: tot ? r2((100 * dirCounts[d]) / tot) : 0 })),
          detected: DIRECTIONS.filter((d) => dirCounts[d]).length,
          tracker: tracker.summary(), comparisons: tracker.comparisons.slice(-60), occurrences: tracker.occurrences.slice(-150),
          metrics: {}, training: {}, records: recs, records_total: records.length,
          // v84 names, still read by the per-answer risk
          total: tracker.comparisons.length, matches: tracker.comparisons.filter((x) => x.result === "MATCH").length,
        };
      },
    };
  }

  // v87: draw_screen_map() of the project's visualization.py (canvas): dark screen, the selected
  // direction zone filled in its colour, 2 vertical + 2 horizontal grid lines, white border, centre
  // cross, grey dot = raw prediction, white/red dot = the smoothed gaze point.
  const COLORS = { TOP_LEFT: "rgb(0,150,255)", TOP: "rgb(0,200,255)", TOP_RIGHT: "rgb(0,255,200)", LEFT: "rgb(200,0,255)", CENTER: "rgb(0,220,0)", RIGHT: "rgb(255,200,0)", BOTTOM_LEFT: "rgb(255,0,180)", BOTTOM: "rgb(255,120,0)", BOTTOM_RIGHT: "rgb(255,0,0)" };
  function drawScreenMap(ctx, o) {
    const w = o.w, h = o.h, wc = o.screenW || 30, hc = o.screenH || 19;
    ctx.clearRect(0, 0, w, h + 18);
    ctx.fillStyle = "rgb(40,40,40)"; ctx.fillRect(0, 0, w, h);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      if (GRID[r][c] === o.direction) { ctx.fillStyle = COLORS[o.direction]; ctx.fillRect(Math.floor(c * w / 3), Math.floor(r * h / 3), Math.ceil(w / 3), Math.ceil(h / 3)); }
    }
    ctx.strokeStyle = "rgb(160,160,160)"; ctx.lineWidth = 2; ctx.beginPath();
    for (let c = 1; c < 3; c++) { ctx.moveTo(c * w / 3, 0); ctx.lineTo(c * w / 3, h); }
    for (let r = 1; r < 3; r++) { ctx.moveTo(0, r * h / 3); ctx.lineTo(w, r * h / 3); }
    ctx.stroke();
    ctx.strokeStyle = "#fff"; ctx.strokeRect(1, 1, w - 2, h - 2);
    ctx.strokeStyle = "rgb(160,160,160)"; ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(w / 2 - 5, h / 2); ctx.lineTo(w / 2 + 5, h / 2); ctx.moveTo(w / 2, h / 2 - 5); ctx.lineTo(w / 2, h / 2 + 5); ctx.stroke();
    const px = (x, y) => [(Math.max(-wc / 2, Math.min(wc / 2, x)) / wc + 0.5) * w, (Math.max(-hc / 2, Math.min(hc / 2, y)) / hc + 0.5) * h];
    const dot = (p, r, col) => { ctx.fillStyle = col; ctx.beginPath(); ctx.arc(p[0], p[1], r, 0, Math.PI * 2); ctx.fill(); };
    if (typeof o.rawX === "number" && typeof o.rawY === "number") dot(px(o.rawX, o.rawY), 3, "rgb(160,160,160)");
    if (typeof o.x === "number" && typeof o.y === "number") { const p = px(o.x, o.y); dot(p, 9, "#000"); dot(p, 7, "#fff"); dot(p, 3, "rgb(255,0,0)"); }
    ctx.fillStyle = "rgb(110,110,110)"; ctx.font = "11px sans-serif";
    ctx.fillText(`screen ${wc} x ${hc} cm${o.direction ? "  ·  " + o.direction : ""}${o.label ? "  ·  " + o.label : ""}`, 0, h + 13);
  }

  const api = { create, createTracker, directionOf, drawScreenMap, DIRECTIONS, DEFAULTS, COLORS };
  root.ReadingPattern = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
