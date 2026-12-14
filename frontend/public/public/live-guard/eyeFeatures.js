/*
 * 22 EYE FEATURES (v85) - JavaScript port of ML_Eye_Movement_RF (src/landmark_detector.py + src/features.py).
 * Same numbers as the Python project, from the MediaPipe face landmarks (478 points with the iris).
 * The picture is mirrored first (the project mirrors the webcam: MIRROR_VIEW = True).
 *
 *   EyeFeatures.extract(points, width, height)  -> { ok, status, f: [22 numbers] | null, values }
 *   EyeFeatures.createExtractor()               -> adds the project's blink filter + head-turn check
 * status: OK | NO_FACE | NO_IRIS | FACE_AT_EDGE | BAD_FEATURES | HEAD_TURNED | BLINK
 *
 * Pure code (no DOM). Used by the Live Guard console (window.EyeFeatures) and, as an ES module copy,
 * by the AI Interview (src/services/eyeFeatures.js). Keep both the same.
 */
(function (root) {
  "use strict";

  const A = { outer: 33, inner: 133, upper: [160, 159, 158], lower: [144, 145, 153], ring: [469, 470, 471, 472] };
  const B = { outer: 263, inner: 362, upper: [387, 386, 385], lower: [373, 374, 380], ring: [474, 475, 476, 477] };
  const NOSE = 1, FOREHEAD = 10, CHIN = 152;
  const EDGE_MARGIN_PX = 10, MIN_IRIS_RADIUS_PX = 2.0;
  const EAR_ABS_BLINK = 0.12, EAR_REL_BLINK = 0.6, BLINK_WINDOW = 15, BLINK_REFRACTORY = 3;
  const MAX_ABS_YAW = 25, MAX_ABS_ROLL = 20;
  const NAMES = ["iris_h", "iris_v", "iris_lid_v", "ear", "open_mid", "iris_r"];
  const COLUMNS = [...NAMES.map((n) => "left_" + n), ...NAMES.map((n) => "right_" + n),
    "mean_iris_h", "mean_iris_v", "mean_iris_lid_v", "mean_ear", "head_yaw", "head_pitch", "head_roll", "face_x", "face_y", "face_scale"];

  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  const norm = (a) => Math.hypot(a[0], a[1]);

  function makeEye(px, g) {
    const ring = g.ring.map((i) => px[i]);
    const c = [ring.reduce((s, p) => s + p[0], 0) / 4, ring.reduce((s, p) => s + p[1], 0) / 4];
    const r = ring.reduce((s, p) => s + norm(sub(p, c)), 0) / 4;
    return { outer: px[g.outer], inner: px[g.inner], upper: g.upper.map((i) => px[i]), lower: g.lower.map((i) => px[i]), iris: c, ring, r };
  }

  function eyeFeatures(e) {
    let a = e.outer, b = e.inner;
    if (a[0] > b[0]) { const t = a; a = b; b = t; }
    const width = norm(sub(b, a));
    if (width < 1e-6) return null;
    const u = [(b[0] - a[0]) / width, (b[1] - a[1]) / width];
    const v = [-u[1], u[0]];
    const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const rel = sub(e.iris, mid);
    const upV = dot(sub(e.upper[1], mid), v), loV = dot(sub(e.lower[1], mid), v), gap = loV - upV;
    const d0 = norm(sub(e.upper[0], e.lower[0])), d2 = norm(sub(e.upper[2], e.lower[2]));
    return {
      iris_h: dot(rel, u) / width,
      iris_v: dot(rel, v) / width,
      iris_lid_v: gap > 1e-6 ? (dot(rel, v) - upV) / gap : NaN,
      ear: (d0 + d2) / (2 * width),
      open_mid: norm(sub(e.upper[1], e.lower[1])) / width,
      iris_r: e.r / width,
    };
  }

  /** points: [{x,y,z}] (MediaPipe, 0..1, not mirrored), width/height in pixels. */
  function extract(points, width, height) {
    if (!points || !points.length) return { ok: false, status: "NO_FACE", f: null };
    if (points.length < 478) return { ok: false, status: "NO_IRIS", f: null };
    const w = width || 640, h = height || 480;
    // mirror like the project (selfie view): x -> 1 - x
    const P = points.map((p) => ({ x: 1 - p.x, y: p.y, z: p.z || 0 }));
    const px = P.map((p) => [p.x * w, p.y * h]);
    const ea = makeEye(px, A), eb = makeEye(px, B);
    const [left, right] = ea.iris[0] < eb.iris[0] ? [ea, eb] : [eb, ea]; // mirrored: the image-left eye is the user's left eye
    if (left.r < MIN_IRIS_RADIUS_PX || right.r < MIN_IRIS_RADIUS_PX) return { ok: false, status: "NO_IRIS", f: null };
    const all = [left, right].flatMap((e) => [e.outer, e.inner, ...e.upper, ...e.lower, ...e.ring]);
    if (all.some((p) => p[0] < EDGE_MARGIN_PX || p[1] < EDGE_MARGIN_PX || p[0] > w - EDGE_MARGIN_PX || p[1] > h - EDGE_MARGIN_PX)) return { ok: false, status: "FACE_AT_EDGE", f: null };
    const L = eyeFeatures(left), R = eyeFeatures(right);
    if (!L || !R) return { ok: false, status: "BAD_FEATURES", f: null };
    const values = {};
    NAMES.forEach((n) => { values["left_" + n] = L[n]; values["right_" + n] = R[n]; });
    ["iris_h", "iris_v", "iris_lid_v", "ear"].forEach((n) => { values["mean_" + n] = (L[n] + R[n]) / 2; });
    // head pose from the 3-D points (no camera model), as in head_features()
    const p3 = (i) => [P[i].x * w, P[i].y * h, P[i].z * w];
    let a = p3(A.outer), b = p3(B.outer);
    if (a[0] > b[0]) { const t = a; a = b; b = t; }
    const ex = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ch = p3(CHIN), fh = p3(FOREHEAD), ey = [ch[0] - fh[0], ch[1] - fh[1], ch[2] - fh[2]];
    const deg = (r) => (r * 180) / Math.PI;
    values.head_yaw = deg(Math.atan2(-ex[2], ex[0]));
    values.head_pitch = deg(Math.atan2(ey[2], ey[1]));
    values.head_roll = deg(Math.atan2(ex[1], ex[0]));
    values.face_x = P[NOSE].x - 0.5;
    values.face_y = P[NOSE].y - 0.5;
    values.face_scale = Math.hypot(ex[0], ex[1]) / w;
    const f = COLUMNS.map((c) => values[c]);
    if (!f.every((v) => Number.isFinite(v))) return { ok: false, status: "BAD_FEATURES", f: null, values };
    return { ok: true, status: "OK", f, values };
  }

  /** extract() + the project's blink filter and head-turn check (one per video stream). */
  function createExtractor() {
    const hist = [];
    let cooldown = 0;
    return {
      extract(points, width, height) {
        const r = extract(points, width, height);
        if (!r.ok) return r;
        const v = r.values;
        if (Math.abs(v.head_yaw) > MAX_ABS_YAW || Math.abs(v.head_roll) > MAX_ABS_ROLL) return { ...r, ok: false, status: "HEAD_TURNED" };
        const mean = (v.left_ear + v.right_ear) / 2;
        let closed = Math.min(v.left_ear, v.right_ear) < EAR_ABS_BLINK;
        if (!closed && hist.length >= 5) { const s = [...hist].sort((p, q) => p - q); closed = mean < EAR_REL_BLINK * s[s.length >> 1]; }
        if (closed) { cooldown = BLINK_REFRACTORY; return { ...r, ok: false, status: "BLINK" }; }
        if (cooldown > 0) { cooldown--; return { ...r, ok: false, status: "BLINK" }; }
        hist.push(mean); if (hist.length > BLINK_WINDOW) hist.shift();
        return r;
      },
      reset() { hist.length = 0; cooldown = 0; },
    };
  }

  const api = { extract, createExtractor, COLUMNS };
  root.EyeFeatures = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof window !== "undefined" ? window : globalThis);
