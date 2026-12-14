// v72: Candidate screen share.
// The interviewer asks the candidate to share their ENTIRE screen in the meeting (Meet / Zoom / Teams).
// The meeting tab the interviewer already shares with the guard then shows two things side by side:
// the candidate's camera tile and the candidate's shared screen. This file finds the shared screen
// inside that picture (no box drawing needed), so the guard can follow it: shared / stopped,
// big changes (window / app switch) and photos of the candidate's screen for the report.
(function (root) {
  "use strict";

  // ---------------------------------------------------------------- messages for the candidate
  const STEPS = {
    meet: "In Google Meet, click the \"Present now\" / share-screen button at the bottom, choose \"Your entire screen\" (NOT a window or a tab), select your screen and click Share.",
    zoom: "In Zoom, click the green \"Share Screen\" button, choose \"Screen\" / \"Desktop\" (NOT a single window) and click Share.",
    teams: "In Microsoft Teams, click \"Share\" at the top, choose \"Screen\" (NOT a window) and select your screen.",
  };
  const VIEW_TIP = {
    meet: "Interviewer: keep the candidate's camera visible next to their screen (⋮ More options → Change layout → Sidebar). Do not pin only the presentation.",
    zoom: "Interviewer: use View → Side-by-side (Speaker) so the candidate's camera stays visible next to their screen.",
    teams: "Interviewer: keep the candidate's video visible next to the shared screen (do not use full-screen content only).",
  };
  // v74: the candidate's FACE disappears from the meeting picture while they share (the meeting app shows only the screen).
  // These settings keep the camera next to the shared screen INSIDE the meeting window the guard is watching.
  const FACE_FIX = {
    zoom: "Zoom shows only the shared screen. In YOUR Zoom window click View (top right) → \"Side-by-side: Speaker\" (or Side-by-side: Gallery). Do NOT use full screen - in full screen the videos become a separate floating window the guard cannot see. Zoom Settings → Share Screen: tick \"Side-by-side mode\" and set \"Window size when screen sharing\" to \"Maintain current size\" so it is automatic next time.",
    meet: "Meet shows only the presentation. In YOUR Meet tab click ⋮ More options → Change layout → \"Sidebar\" (or \"Tiled\"), and un-pin the presentation, so the candidate's camera stays next to the screen.",
    teams: "Teams shows only the shared content. Make sure the candidate's video is visible next to the content (do not use \"Focus on content\" / full-screen content); pin the candidate's video if needed.",
  };
  const SETUP = {
    zoom: "Before the candidate shares: Zoom Settings → Share Screen → tick \"Side-by-side mode\", and \"Window size when screen sharing\" = \"Maintain current size\". Keep the Zoom window NOT full screen.",
    meet: "Before the candidate shares: keep Meet in \"Sidebar\" or \"Tiled\" layout (⋮ → Change layout), never pin only the presentation.",
    teams: "Before the candidate shares: keep the candidate's video visible beside the content (pin them), do not use full-screen content.",
  };
  function message(platform) {
    const p = STEPS[platform] ? platform : "meet";
    return [
      "Hi, before we continue please share your ENTIRE screen (not just one window or tab).",
      STEPS[p],
      "Please keep it shared until the interview ends, keep your camera on, and close ChatGPT / notes / other chat apps. Thank you!",
    ].join("\n");
  }

  // ---------------------------------------------------------------- finding the shared screen in the meeting picture
  // px: RGBA bytes of the meeting picture scaled down to w x h (about 192 x 108).
  // face: the candidate's camera tile / face box in the same 0..1 coordinates, or null.
  // Returns { x, y, w, h (0..1), area, screenLike } or null.
  function findShare(px, w, h, face) {
    if (!px || w < 32 || h < 18) return null;
    const N = w * h, lum = new Float32Array(N), bgMask = new Uint8Array(N);
    // the meeting background colour = the most common colour on the outer border
    const bins = new Map();
    const key = (i) => ((px[i * 4] >> 4) << 8) | ((px[i * 4 + 1] >> 4) << 4) | (px[i * 4 + 2] >> 4);
    const border = [];
    for (let x = 0; x < w; x++) { border.push(x, (h - 1) * w + x, w + x, (h - 2) * w + x); }
    for (let y = 0; y < h; y++) { border.push(y * w, y * w + w - 1); }
    for (const i of border) { const k = key(i); bins.set(k, (bins.get(k) || 0) + 1); }
    let bk = -1, bn = 0; bins.forEach((n, k) => { if (n > bn) { bn = n; bk = k; } });
    if (bn < border.length * 0.3) return null; // no plain meeting background: the share fills the picture or the layout is unknown
    const br = ((bk >> 8) & 15) * 16 + 8, bg = ((bk >> 4) & 15) * 16 + 8, bb = (bk & 15) * 16 + 8;
    for (let i = 0; i < N; i++) {
      const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
      lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      bgMask[i] = Math.abs(r - br) + Math.abs(g - bg) + Math.abs(b - bb) <= 30 ? 1 : 0;
    }
    const tryMask = (bgMask) => {
    // XY-cut: split the picture at the plain background gutters between the meeting tiles
    const leaves = [];
    (function cut(x0, y0, x1, y1, depth) {
      // tight box around the non-background pixels
      let tx0 = x1, ty0 = y1, tx1 = x0, ty1 = y0, any = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (!bgMask[y * w + x]) { any++; if (x < tx0) tx0 = x; if (x > tx1) tx1 = x; if (y < ty0) ty0 = y; if (y > ty1) ty1 = y; }
      if (any < 12) return;
      x0 = tx0; y0 = ty0; x1 = tx1 + 1; y1 = ty1 + 1;
      if (depth < 5) {
        const split = (vertical) => {
          const len = vertical ? x1 - x0 : y1 - y0, across = vertical ? y1 - y0 : x1 - x0, runs = [];
          let inRun = -1;
          for (let k = 0; k < len; k++) {
            let bgN = 0;
            for (let j = 0; j < across; j++) { const x = vertical ? x0 + k : x0 + j, y = vertical ? y0 + j : y0 + k; bgN += bgMask[y * w + x]; }
            const gutter = bgN >= across * 0.96;
            if (gutter && inRun < 0) inRun = k;
            if (!gutter && inRun >= 0) { runs.push([inRun, k]); inRun = -1; }
          }
          return runs.filter(([a]) => a > 0); // inner gutters only
        };
        for (const vertical of [true, false]) {
          const g = split(vertical);
          if (g.length) {
            let s = 0;
            for (const [a, b] of g) { if (vertical) cut(x0 + s, y0, x0 + a, y1, depth + 1); else cut(x0, y0 + s, x1, y0 + a, depth + 1); s = b; }
            if (vertical) cut(x0 + s, y0, x1, y1, depth + 1); else cut(x0, y0 + s, x1, y1, depth + 1);
            return;
          }
        }
      }
      leaves.push({ x0, y0, x1, y1 });
    })(0, 0, w, h, 0);
    if (!leaves.length) return null;
    // describe every tile: size, and how much it looks like a computer screen (flat areas + sharp text edges)
    const tiles = leaves.map((t) => {
      const tw = t.x1 - t.x0, th = t.y1 - t.y0;
      let flat = 0, edge = 0, n = 0;
      for (let y = t.y0; y < t.y1 - 1; y++) for (let x = t.x0; x < t.x1 - 1; x++) {
        const i = y * w + x, d = Math.abs(lum[i] - lum[i + 1]) + Math.abs(lum[i] - lum[i + w]);
        n++; if (d < 3) flat++; if (d > 60) edge++;
      }
      const screenLike = n ? Math.min(1, (flat / n) * 1.2) * 0.6 + Math.min(1, (edge / n) / 0.06) * 0.4 : 0;
      return { x: t.x0 / w, y: t.y0 / h, w: tw / w, h: th / h, area: (tw * th) / N, screenLike: Math.round(screenLike * 100) / 100, edges: n ? edge / n : 0 };
    }).filter((t) => t.w >= 0.12 && t.h >= 0.12 && t.w / t.h <= 3.2 && t.h / t.w <= 1.4);
    const holdsFace = (t) => !!face && (face.x + face.w / 2) >= t.x && (face.x + face.w / 2) <= t.x + t.w && (face.y + face.h / 2) >= t.y && (face.y + face.h / 2) <= t.y + t.h;
    // the candidate's camera tile is never the shared screen; with only ONE tile and no known face, nothing can be told apart
    const cands = tiles.filter((t) => !holdsFace(t) && t.edges >= 0.012 && (t.area >= 0.2 || (t.area >= 0.06 && t.screenLike >= 0.55)) && (face || tiles.length >= 2 ? t.screenLike >= 0.35 : t.screenLike >= 0.6));
    if (!cands.length) return null;
    cands.sort((a, b) => b.area * (0.5 + b.screenLike) - a.area * (0.5 + a.screenLike));
    return cands[0];
    };
    // pass 1: the plain mask (light screens, any gutter). pass 2: small gaps filled (dark-mode screens look like the meeting background between text lines)
    const r1 = tryMask(bgMask); if (r1) return r1;
    const dil = new Uint8Array(N);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let b = 1;
      for (let dy = -2; dy <= 2 && b; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w && !bgMask[yy * w + xx]) { b = 0; break; } }
      dil[y * w + x] = b;
    }
    return tryMask(dil);
  }

  const iou = (a, b) => {
    if (!a || !b) return 0;
    const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y), x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
    const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0); return i / (a.w * a.h + b.w * b.h - i || 1);
  };

  // ---------------------------------------------------------------- state over time (checked every ~2 s)
  // ON after the same box is found twice; OFF after it is missing 4 times in a row (~8 s).
  function createTracker() {
    const st = { on: false, box: null, seenMs: 0, offMs: 0, hits: 0, miss: 0, lastAt: 0, starts: 0, stops: 0, firstOnAt: 0 };
    return {
      get state() { return st; },
      update(found, now) {
        const dt = st.lastAt ? Math.min(5000, now - st.lastAt) : 0; st.lastAt = now;
        if (st.on) st.seenMs += dt; else st.offMs += dt;
        let change = null;
        if (found) {
          st.miss = 0;
          if (st.box && iou(found, st.box) > 0.6) { st.hits++; st.box = { ...found, x: st.box.x * 0.5 + found.x * 0.5, y: st.box.y * 0.5 + found.y * 0.5, w: st.box.w * 0.5 + found.w * 0.5, h: st.box.h * 0.5 + found.h * 0.5 }; }
          else { if (st.on && st.hits >= 2) change = "moved"; st.box = found; st.hits = 1; }
          if (!st.on && st.hits >= 2) { st.on = true; st.starts++; if (!st.firstOnAt) st.firstOnAt = now; change = "started"; }
        } else {
          st.miss++;
          if (st.on && st.miss >= 4) { st.on = false; st.stops++; st.hits = 0; change = "stopped"; }
          if (!st.on && st.miss >= 4) st.box = null;
        }
        return change;
      },
      reset() { Object.assign(st, { on: false, box: null, seenMs: 0, offMs: 0, hits: 0, miss: 0, lastAt: 0, starts: 0, stops: 0, firstOnAt: 0 }); },
    };
  }

  root.ScreenShare = { message, STEPS, VIEW_TIP, FACE_FIX, SETUP, findShare, createTracker, iou };
})(typeof window !== "undefined" ? window : globalThis);
