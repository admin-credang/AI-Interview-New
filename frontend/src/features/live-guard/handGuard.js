/*
 * =====================================================================
 * LIVE INTERVIEW GUARD - HAND, FINGER AND ARM MONITORING (Option C)
 * =====================================================================
 * Used by the Live Guard page (HandMonitorCard.jsx); the same file also
 * works as a drop-in in frontend/public/live-guard/.
 * Runs fully in the browser on the webcam picture; no server, no keys.
 *
 *   Level 1  Hand visibility     MediaPipe Hand Landmarker (21 points)
 *            -> per side: Visible / Partial / Arm only / Not visible
 *            -> overall:  both / one / partial / none
 *   Level 2  Finger movement     joint angles of every finger, angle
 *            speed (deg/s) and fingertip speed relative to the wrist
 *   Level 3  Upper body / arm    MediaPipe Pose Landmarker (shoulder,
 *            elbow, wrist) - keeps following the arm when the hand
 *            itself is under the desk / out of the picture
 *   Level 4  Temporal behaviour  a rolling sequence of features
 *            (last 10 s) classified every frame: normal / talking
 *            gestures / typing-like fingers / repeated movement /
 *            still / hands hidden. Rule-based now; setClassifier()
 *            lets a trained GRU / LSTM model replace the rules later.
 *
 * Alerts (clues for the interviewer - never proof of cheating):
 *   hand_near_face          hand held on / next to the face 1.5 s+
 *   repeated_hand_movement  6+ back-and-forth moves in 6 s
 *   hands_below_frame       hand leaves at the bottom 3+ times in 60 s
 *   finger_typing_motion    fingers busy (typing / texting) 3 s+ while
 *                           the wrist stays still
 *   hidden_arm_movement     hand not visible but the arm keeps moving
 *                           back and forth (phone / notes under the desk)
 *
 * Hands NOT being visible is never an alert: it only lowers the
 * "monitoring quality" in the report.
 *
 * Usage:
 *   import { createHandGuard, mountHandPanel } from "./hand-guard.js";
 *   const guard = await createHandGuard({ video, onEvent, onStatus });
 *   mountHandPanel(document.getElementById("hand-panel"), guard);
 *   await guard.calibrate(5);   // optional camera position check
 *   guard.start();
 *   ...
 *   const section = guard.summary();   // for the report
 * =====================================================================
 */

const DEFAULTS = {
  handsOff: true, // v85: hand / arm movement detection switched OFF for now (set false to bring it back)
  visionUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs",
  // same WASM as the rest of the app (matches the installed package)
  wasmUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm",
  handModel:
    "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task",
  poseModel:
    "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task",
  // light on purpose: the guard console runs face / phone detection and
  // the speech models in the same browser tab - hands must never slow
  // them down (questions not heard, answers merged)
  fps: 6, // v77: back to 6 frames / s (old hand-movement detection); the 20 % CPU limit below still protects the console
  maxBusyShare: 0.2, // hand work may use at most 20 % of the time
  usePose: true,
};

// ---------------------------------------------------------------- tuning
export const TUNING = {
  EDGE: 0.02, // a hand touching the frame edge = partial
  MOVE_MIN_SPEED: 0.15, // frame widths / s; slower = still
  REVERSAL_MIN_STEP: 0.035,
  REPEAT_WINDOW_MS: 6000,
  REPEAT_REVERSALS: 4,
  REPEAT_COOLDOWN_MS: 10000,
  NEAR_FACE_MS: 1000,
  FACE_MARGIN: 0.25,
  BELOW_EDGE_Y: 0.8,
  BELOW_WINDOW_MS: 60000,
  BELOW_COUNT: 2,
  LOST_AFTER_MS: 600,
  // fingers: typing / texting = fingers busy while the wrist is still
  FINGER_BUSY_DEG_S: 140, // mean joint-angle speed of the 5 fingers
  WRIST_STILL_HAND_S: 0.6, // wrist speed in hand-sizes per second
  TYPING_MS: 2000,
  TYPING_COOLDOWN_MS: 15000,
  // arm without a visible hand
  // v77: the OLD arm-movement detection (ai_interview_full_code_12) is back: raw joint, 3 % of the
  // frame, 5 turns in 8 s, joints just outside the picture also count. Very sensitive on purpose.
  ARM_VIS: 0.5, // pose visibility needed to trust a joint
  // a real back-and-forth: at least 30 % of the shoulder width (and 4 %
  // of the frame), measured on a smoothed joint - pose jitter on a small
  // meeting tile is not movement
  ARM_REVERSAL_STEP: 0.025, // v79: was 0.03
  ARM_STEP_SHOULDERS: 0, // old: no minimum relative to the shoulder width
  ARM_SMOOTH: 1, // old: no smoothing (1 = take the raw joint)
  ARM_INSIDE_ONLY: false, // old: a joint just outside the frame still counts
  ARM_WINDOW_MS: 8000,
  ARM_REVERSALS: 3, // v79: was 5
  ARM_COOLDOWN_MS: 8000, // v79: was 15 s
  SEQUENCE_MS: 10000,
  // mobile phone use = head bent down + phone-like hands
  HEAD_BASELINE_FRAMES: 30, // first ~5 s with a clear pose = normal head
  HEAD_DOWN_RATIO: 0.72, // nose-to-shoulder height below 72 % of normal
  HEAD_DOWN_MS: 2000,
  PHONE_WINDOW_MS: 10000, // hand clue and head-down within 10 s
  HOLD_LOW_MS: 3000, // hand still in the lower part while the head is down
  PHONE_COOLDOWN_MS: 20000,
  // shoulders: most meeting cameras show only the face and shoulders, so
  // the hands are never in the picture. A hand working below the frame
  // (phone, keyboard, notes) moves the shoulder / upper arm.
  SHOULDER_BASE_FRAMES: 20,
  SHOULDER_SMOOTH: 0.5,
  SHOULDER_STEP: 0.045, // v79: a turn of 4.5 % of the shoulder width (was 5 %)
  SHOULDER_REVERSALS: 3, // v79: 3 times (was 4)
  SHOULDER_WINDOW_MS: 8000,
  SHOULDER_COOLDOWN_MS: 8000,
  REACH_DROP: 0.12, // v79: was 0.16; // one shoulder 16 % of the shoulder width lower than normal
  REACH_MS: 1000,
  REACH_COOLDOWN_MS: 15000,
  // upper arm (shoulder -> elbow angle)
  UPPER_ARM_VIS: 0.35, // elbow may be just outside the picture
  UPPER_ARM_MIN_SW: 0.15, // shoulders at least 15 % of the picture wide
  UPPER_ARM_SMOOTH: 0.6,
  UPPER_ARM_STEP: 0.06, // v79: elbow turns 6 % of the shoulder width (was 7 %)
  UPPER_ARM_TURNS: 3, // v79: 3 times in 8 s (was 4)
  UPPER_ARM_WINDOW_MS: 8000,
  UPPER_ARM_COOLDOWN_MS: 8000,
  // v79: ANY clear arm movement (no back-and-forth needed): the elbow moves 8 % of the shoulder
  // width away from where it was resting for 0.3 s+ = one "arm_moved" alert (at most every 6 s per arm)
  MOVE_SW: 0.08,
  MOVE_MS: 300,
  MOVE_BASE_ALPHA: 0.04,
  MOVE_COOLDOWN_MS: 6000,
};

const T = TUNING;

// ---------------------------------------------------------------- maths
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function boxOf(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

const overlaps = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const grow = (b, s) => ({ x: b.x - b.w * s, y: b.y - b.h * s, w: b.w * (1 + 2 * s), h: b.h * (1 + 2 * s) });

// angle at b (degrees) between b->a and b->c
function angleAt(a, b, c) {
  const v1x = a.x - b.x;
  const v1y = a.y - b.y;
  const v2x = c.x - b.x;
  const v2y = c.y - b.y;
  const d = Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y);
  if (!d) return 180;
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / d));
  return (Math.acos(cos) * 180) / Math.PI;
}

// MediaPipe hand joints: [base, joint, tip-side] per finger
const FINGER_JOINTS = {
  thumb: [[1, 2, 3], [2, 3, 4]],
  index: [[5, 6, 7], [6, 7, 8]],
  middle: [[9, 10, 11], [10, 11, 12]],
  ring: [[13, 14, 15], [14, 15, 16]],
  pinky: [[17, 18, 19], [18, 19, 20]],
};

export function fingerAngles(points) {
  const out = {};
  for (const [name, joints] of Object.entries(FINGER_JOINTS)) {
    // bend = 180 - straightness, averaged over the finger's joints
    const bends = joints.map(([a, b, c]) => 180 - angleAt(points[a], points[b], points[c]));
    out[name] = bends.reduce((s, v) => s + v, 0) / bends.length;
  }
  return out;
}

// pose indices (person's own left / right)
const POSE = {
  nose: 0,
  Left: { shoulder: 11, elbow: 13, wrist: 15 },
  Right: { shoulder: 12, elbow: 14, wrist: 16 },
};

// =====================================================================
// THE ANALYZER (pure logic - no camera, testable with recorded data)
// =====================================================================
export function createHandAnalyzer({ onEvent, handsOff = false } = {}) {
  const sides = {
    Left: newSide(),
    Right: newSide(),
  };
  const stats = {
    observed_ms: 0,
    both_ms: 0,
    one_ms: 0,
    partial_ms: 0,
    none_ms: 0,
    arm_only_ms: 0,
    moving_ms: 0,
    finger_active_ms: 0,
    near_face_ms: 0,
    shoulders_ms: 0, // shoulders followed while the hands were out of view
    upper_arm_ms: 0, // upper arms (shoulder -> elbow) followed
    head_down_ms: 0,
    events: {
      hand_near_face: 0,
      repeated_hand_movement: 0,
      hands_below_frame: 0,
      finger_typing_motion: 0,
      hidden_arm_movement: 0,
      phone_use_suspected: 0,
      shoulder_arm_movement: 0,
      reaching_down: 0,
      upper_arm_movement: 0,
      arm_moved: 0,
      // YOLO object & person check (server, AI_CHEATING_DETECTION)
      yolo_phone: 0,
      yolo_extra_person: 0,
      yolo_object: 0,
    },
    timeline: [],
  };
  let startedAt = null;
  let startedWall = null;
  let lastNow = null;
  let nearFaceSince = null;
  let nearFaceFired = false;
  let bottomExits = [];
  let sequence = [];
  let classifier = null;
  let lastClass = "no_hands";
  // head position (pose): normal height of the nose above the shoulders
  const headSamples = [];
  let headBaseline = null;
  let headDownSince = null;
  let holdLowSince = null;
  let phoneQuietUntil = 0;
  let lastPhoneAt = null;
  let headDownNow = false;
  const handClues = []; // [time, type] of phone-like hand alerts
  const newAxis = () => ({ sm: null, dir: 0, lo: null, hi: null, anchor: null });
  const newArm = () => ({ x: newAxis(), y: newAxis(), flips: [], quietUntil: 0, base: null, movedSince: null, moveQuietUntil: 0 });
  const upperArms = { Left: newArm(), Right: newArm() };
  const shoulders = { sm: null, base: [], baseline: null, anchor: null, dir: 0, flips: [], quietUntil: 0, dropSince: null, reachQuietUntil: 0 };

  function newSide() {
    return {
      state: "Not visible",
      reversals: [],
      lastDir: { x: 0, y: 0 },
      anchor: null,
      armReversals: [],
      armDir: { x: 0, y: 0 },
      armAnchor: null,
      quietUntil: 0,
      armQuietUntil: 0,
      typingSince: null,
      typingQuietUntil: 0,
      fingerSpeed: 0,
    };
  }

  function fire(type, now, detail) {
    if (handsOff && !String(type).startsWith("yolo_")) return; // v85: hand / arm alerts are switched off for now
    if (["finger_typing_motion", "hidden_arm_movement", "hands_below_frame", "repeated_hand_movement", "shoulder_arm_movement", "reaching_down", "upper_arm_movement", "arm_moved", "yolo_phone"].includes(type)) {
      handClues.push([now, type]);
    }
    stats.events[type] = (stats.events[type] || 0) + 1;
    const t = Math.round((now - (startedAt ?? now)) / 1000);
    stats.timeline.push({ t, type, detail });
    if (stats.timeline.length > 300) stats.timeline.shift();
    onEvent?.(type, { t, detail });
  }

  // match each detected hand to the person's Left / Right side:
  // nearest pose wrist when pose is there, else MediaPipe's label
  // (MediaPipe labels assume a mirrored selfie picture -> swap).
  function assignSides(hands, handedness, pose) {
    const out = {};
    hands.forEach((points, i) => {
      if (!points || points.length < 21) return;
      let side = null;
      if (pose) {
        const l = pose[POSE.Left.wrist];
        const r = pose[POSE.Right.wrist];
        const w = points[0];
        const dl = l && (l.visibility ?? 1) > 0.2 ? dist(w, l) : Infinity;
        const dr = r && (r.visibility ?? 1) > 0.2 ? dist(w, r) : Infinity;
        if (dl !== Infinity || dr !== Infinity) side = dl <= dr ? "Left" : "Right";
      }
      if (!side) {
        const label = handedness?.[i]?.[0]?.categoryName;
        side = label === "Left" ? "Right" : label === "Right" ? "Left" : i === 0 ? "Right" : "Left";
      }
      if (out[side]) side = side === "Left" ? "Right" : "Left";
      out[side] = points;
    });
    return out;
  }

  function trackReversal(store, dirKey, anchorKey, x, y, step, now) {
    if (!store[anchorKey]) store[anchorKey] = { x, y };
    let flipped = false;
    for (const axis of ["x", "y"]) {
      const v = axis === "x" ? x : y;
      const d = v - store[anchorKey][axis];
      if (Math.abs(d) >= step) {
        const sign = Math.sign(d);
        if (store[dirKey][axis] && sign !== store[dirKey][axis]) flipped = true;
        store[dirKey][axis] = sign;
        store[anchorKey][axis] = v;
      }
    }
    return flipped;
  }

  /*
   * One frame.
   *   now         ms (performance.now())
   *   hands       HandLandmarker result.landmarks
   *   handedness  HandLandmarker result.handedness
   *   pose        PoseLandmarker result.landmarks[0] (33 points) or null
   */
  function process(now, hands = [], handedness = [], pose = null) {
    if (startedAt === null) {
      startedAt = now;
      startedWall = Date.now();
    }
    const dt = lastNow === null ? 0 : Math.min(1000, now - lastNow);
    lastNow = now;
    stats.observed_ms += dt;

    const bySide = assignSides(hands, handedness, pose);
    const face = faceBox(pose, hands);
    let visibleCount = 0;
    let partialCount = 0;
    let armOnly = 0;
    let anyMoving = false;
    let anyFingerBusy = false;
    let anyNearFace = false;

    for (const side of ["Left", "Right"]) {
      const s = sides[side];
      const points = bySide[side];
      const arm = pose ? POSE[side] : null;
      const wrist = arm ? pose[arm.wrist] : null;
      const elbow = arm ? pose[arm.elbow] : null;
      // a joint counts only when the pose is sure AND it is inside the picture
      // (pose guesses joints outside the frame - those wobble)
      const trusted = (j) => j && (j.visibility ?? 0) >= T.ARM_VIS && (!T.ARM_INSIDE_ONLY || (j.x >= 0 && j.x <= 1 && j.y >= 0 && j.y <= 1));
      const armSeen = trusted(wrist) || trusted(elbow);
      const ls = pose ? pose[POSE.Left.shoulder] : null;
      const rs = pose ? pose[POSE.Right.shoulder] : null;
      const shoulderW = ls && rs ? Math.abs(ls.x - rs.x) : 0;

      if (points) {
        // ---------------- Level 1: visibility
        const box = boxOf(points);
        const touchesEdge =
          box.x <= T.EDGE || box.y <= T.EDGE || box.x + box.w >= 1 - T.EDGE || box.y + box.h >= 1 - T.EDGE;
        s.state = touchesEdge ? "Partial" : "Visible";
        if (touchesEdge) partialCount += 1;
        else visibleCount += 1;

        const cx = box.x + box.w / 2;
        const cy = box.y + box.h / 2;
        const handSize = Math.max(0.02, dist(points[0], points[9])); // wrist -> middle knuckle

        if (s.cx !== undefined && dt > 0) {
          const speed = Math.hypot(cx - s.cx, cy - s.cy) / (dt / 1000);
          if (speed >= T.MOVE_MIN_SPEED) anyMoving = true;
          s.speed = speed;

          // ---------------- Level 2: fingers
          const angles = fingerAngles(points);
          if (s.angles) {
            let sum = 0;
            for (const k of Object.keys(angles)) sum += Math.abs(angles[k] - s.angles[k]);
            s.fingerSpeed = sum / 5 / (dt / 1000); // deg / s
          }
          s.angles = angles;
          // wrist point itself (finger bending moves the box, not the wrist)
          const wristSpeedHands = s.wx === undefined
            ? 0
            : Math.hypot(points[0].x - s.wx, points[0].y - s.wy) / (dt / 1000) / handSize;
          const fingersBusy = s.fingerSpeed >= T.FINGER_BUSY_DEG_S;
          if (fingersBusy) anyFingerBusy = true;
          if (fingersBusy && wristSpeedHands <= T.WRIST_STILL_HAND_S) {
            if (s.typingSince === null) s.typingSince = now;
            if (now - s.typingSince >= T.TYPING_MS && now >= s.typingQuietUntil) {
              s.typingQuietUntil = now + T.TYPING_COOLDOWN_MS;
              fire("finger_typing_motion", now, `${side} hand`);
            }
          } else {
            s.typingSince = null;
          }

          // ---------------- Level 4 (part): back-and-forth
          s.reversals = s.reversals.filter((t) => now - t <= T.REPEAT_WINDOW_MS);
          if (trackReversal(s, "lastDir", "anchor", cx, cy, T.REVERSAL_MIN_STEP, now)) s.reversals.push(now);
          if (s.reversals.length >= T.REPEAT_REVERSALS && now >= s.quietUntil) {
            s.quietUntil = now + T.REPEAT_COOLDOWN_MS;
            s.reversals = [];
            fire("repeated_hand_movement", now, `${side} hand`);
          }
        } else {
          s.angles = fingerAngles(points);
        }
        s.cx = cx;
        s.cy = cy;
        s.wx = points[0].x;
        s.wy = points[0].y;
        s.lastSeen = now;
        s.gone = false;
        s.armAnchor = null;

        // (head bent down: the face box from the pose is not reliable)
        if (face && !headDownNow && overlaps(box, grow(face, T.FACE_MARGIN))) anyNearFace = true;
      } else {
        // hand not seen: did it leave at the bottom?
        if (!s.gone && s.lastSeen !== undefined && now - s.lastSeen >= T.LOST_AFTER_MS) {
          s.gone = true;
          if (s.cy >= T.BELOW_EDGE_Y) bottomExits.push(now);
        }
        s.fingerSpeed = 0;
        s.typingSince = null;

        // ---------------- Level 3: arm only
        if (armSeen) {
          s.state = "Arm only";
          armOnly += 1;
          const raw = trusted(wrist) ? wrist : elbow;
          // smooth the joint so frame-to-frame jitter does not count
          s.armSm = s.armSm
            ? { x: s.armSm.x + T.ARM_SMOOTH * (raw.x - s.armSm.x), y: s.armSm.y + T.ARM_SMOOTH * (raw.y - s.armSm.y) }
            : { x: raw.x, y: raw.y };
          const j = s.armSm;
          const armStep = Math.max(T.ARM_REVERSAL_STEP, T.ARM_STEP_SHOULDERS * shoulderW);
          s.armReversals = s.armReversals.filter((t) => now - t <= T.ARM_WINDOW_MS);
          if (trackReversal(s, "armDir", "armAnchor", j.x, j.y, armStep, now)) s.armReversals.push(now);
          if (s.armReversals.length >= T.ARM_REVERSALS && now >= s.armQuietUntil) {
            s.armQuietUntil = now + T.ARM_COOLDOWN_MS;
            s.armReversals = [];
            fire("hidden_arm_movement", now, `${side} arm`);
          }
        } else {
          s.state = "Not visible";
          s.armAnchor = null;
          s.armSm = null;
        }
      }
    }

    bottomExits = bottomExits.filter((t) => now - t <= T.BELOW_WINDOW_MS);
    if (bottomExits.length >= T.BELOW_COUNT) {
      bottomExits = [];
      fire("hands_below_frame", now);
    }

    if (anyNearFace) {
      stats.near_face_ms += dt;
      if (nearFaceSince === null) nearFaceSince = now;
      if (!nearFaceFired && now - nearFaceSince >= T.NEAR_FACE_MS) {
        nearFaceFired = true;
        fire("hand_near_face", now);
      }
    } else {
      nearFaceSince = null;
      nearFaceFired = false;
    }

    // ---------------- upper arms: where the elbow is, relative to its own
    // shoulder, in shoulder widths. In a meeting tile the elbows are often
    // just below the picture; the pose still estimates them well enough
    // to see the arm swinging / working (smoothed, zig-zag turns).
    if (pose && !visibleCount) {
      const lsP = pose[POSE.Left.shoulder];
      const rsP = pose[POSE.Right.shoulder];
      const swArm = lsP && rsP ? Math.abs(lsP.x - rsP.x) : 0;
      for (const side of ["Left", "Right"]) {
        const sh = pose[POSE[side].shoulder];
        const el = pose[POSE[side].elbow];
        const ua = upperArms[side];
        // body big enough in the picture (zoom makes it so) and joints seen
        if (swArm < T.UPPER_ARM_MIN_SW || !sh || !el || (sh.visibility ?? 0) < 0.5 || (el.visibility ?? 0) < T.UPPER_ARM_VIS) {
          ua.x.sm = null;
          ua.y.sm = null;
          ua.x.hist = [];
          ua.y.hist = [];
          ua.base = null;
          ua.movedSince = null;
          continue;
        }
        stats.upper_arm_ms += dt / 2;
        let turned = false;
        for (const [axis, val] of [["x", (el.x - sh.x) / swArm], ["y", (el.y - sh.y) / swArm]]) {
          const z = ua[axis];
          // median of the last 3 frames first: pose jitter is a one-frame
          // spike, a real arm movement lasts several frames
          z.hist = [...(z.hist || []), val].slice(-3);
          const med = z.hist.length < 3 ? val : z.hist.slice().sort((a, b) => a - b)[1];
          z.sm = z.sm === null ? med : z.sm + T.UPPER_ARM_SMOOTH * (med - z.sm);
          if (z.dir === 0) {
            z.lo = Math.min(z.lo ?? z.sm, z.sm);
            z.hi = Math.max(z.hi ?? z.sm, z.sm);
            if (z.sm - z.lo >= T.UPPER_ARM_STEP) { z.dir = 1; z.anchor = z.sm; }
            else if (z.hi - z.sm >= T.UPPER_ARM_STEP) { z.dir = -1; z.anchor = z.sm; }
          } else if ((z.sm - z.anchor) * z.dir > 0) {
            z.anchor = z.sm;
          } else if ((z.anchor - z.sm) * z.dir >= T.UPPER_ARM_STEP) {
            turned = true;
            z.dir = -z.dir;
            z.anchor = z.sm;
          }
        }
        // v79: any clear movement away from the resting position
        if (ua.x.sm !== null && ua.y.sm !== null) {
          if (!ua.base) ua.base = { x: ua.x.sm, y: ua.y.sm };
          const away = Math.hypot(ua.x.sm - ua.base.x, ua.y.sm - ua.base.y);
          if (away >= T.MOVE_SW) {
            if (ua.movedSince === null) ua.movedSince = now;
            if (now - ua.movedSince >= T.MOVE_MS && now >= ua.moveQuietUntil) {
              ua.moveQuietUntil = now + T.MOVE_COOLDOWN_MS;
              fire("arm_moved", now, `${side} arm`);
              ua.base = { x: ua.x.sm, y: ua.y.sm }; // the new resting place
              ua.movedSince = null;
            }
          } else {
            ua.movedSince = null;
            ua.base = { x: ua.base.x + T.MOVE_BASE_ALPHA * (ua.x.sm - ua.base.x), y: ua.base.y + T.MOVE_BASE_ALPHA * (ua.y.sm - ua.base.y) };
          }
        }
        if (turned) ua.flips.push(now);
        ua.flips = ua.flips.filter((t) => now - t <= T.UPPER_ARM_WINDOW_MS);
        if (ua.flips.length >= T.UPPER_ARM_TURNS && now >= ua.quietUntil) {
          ua.quietUntil = now + T.UPPER_ARM_COOLDOWN_MS;
          ua.flips = [];
          fire("upper_arm_movement", now, `${side} arm`);
        }
      }
    }

    // ---------------- shoulders / upper arms (hands out of the picture)
    if (pose && !visibleCount && !partialCount) {
      const ls = pose[POSE.Left.shoulder];
      const rs = pose[POSE.Right.shoulder];
      const nose = pose[POSE.nose];
      if (ls && rs && nose && (ls.visibility ?? 0) > 0.5 && (rs.visibility ?? 0) > 0.5) {
        stats.shoulders_ms += dt;
        const sw = Math.abs(ls.x - rs.x) || 0.0001;
        // shoulder TILT (left minus right height, in shoulder widths): a hand
        // working below the frame lifts / drops ONE shoulder; nodding or
        // leaning moves both the same way and is not counted
        const st = shoulders;
        const v = (ls.y - rs.y) / sw;
        st.sm = st.sm === null ? v : st.sm + T.SHOULDER_SMOOTH * (v - st.sm);
        if (st.base.length < T.SHOULDER_BASE_FRAMES) {
          st.base.push(st.sm);
        } else {
          if (st.baseline === null) {
            const b = st.base.slice().sort((a, c) => a - c);
            st.baseline = b[Math.floor(b.length / 2)];
          }
          // zig-zag: a turn counts when the tilt comes back STEP from its last peak / dip
          if (st.dir === 0) {
            st.lo = Math.min(st.lo ?? st.sm, st.sm);
            st.hi = Math.max(st.hi ?? st.sm, st.sm);
            if (st.sm - st.lo >= T.SHOULDER_STEP) {
              st.dir = 1;
              st.anchor = st.sm;
            } else if (st.hi - st.sm >= T.SHOULDER_STEP) {
              st.dir = -1;
              st.anchor = st.sm;
            }
          } else {
            if ((st.sm - st.anchor) * st.dir > 0) st.anchor = st.sm; // still going the same way
            else if ((st.anchor - st.sm) * st.dir >= T.SHOULDER_STEP) {
              st.flips.push(now);
              st.dir = -st.dir;
              st.anchor = st.sm;
            }
          }
          st.flips = st.flips.filter((t) => now - t <= T.SHOULDER_WINDOW_MS);
          if (st.flips.length >= T.SHOULDER_REVERSALS && now >= st.quietUntil) {
            st.quietUntil = now + T.SHOULDER_COOLDOWN_MS;
            st.flips = [];
            fire("shoulder_arm_movement", now, "one shoulder moving up and down");
          }
          // one shoulder clearly lower than normal for a while = reaching down
          const off = st.sm - st.baseline;
          if (Math.abs(off) >= T.REACH_DROP) {
            if (st.dropSince === null) st.dropSince = now;
            if (now - st.dropSince >= T.REACH_MS && now >= st.reachQuietUntil) {
              st.reachQuietUntil = now + T.REACH_COOLDOWN_MS;
              fire("reaching_down", now, `${off > 0 ? "Left" : "Right"} arm`);
            }
          } else {
            st.dropSince = null;
          }
        }
      }
    }

    // ---------------- mobile phone use: head down + phone-like hands
    let headDown = false;
    if (pose) {
      const nose = pose[POSE.nose];
      const ls = pose[POSE.Left.shoulder];
      const rs = pose[POSE.Right.shoulder];
      if (
        nose && ls && rs &&
        (nose.visibility ?? 0) > 0.5 && (ls.visibility ?? 0) > 0.5 && (rs.visibility ?? 0) > 0.5
      ) {
        const width = Math.abs(ls.x - rs.x) || 0.0001;
        const ratio = ((ls.y + rs.y) / 2 - nose.y) / width; // head height above the shoulders
        if (headBaseline === null) {
          headSamples.push(ratio);
          if (headSamples.length >= T.HEAD_BASELINE_FRAMES) {
            const sorted = headSamples.slice().sort((a, b) => a - b);
            headBaseline = sorted[Math.floor(sorted.length / 2)];
          }
        } else {
          headDown = ratio < headBaseline * T.HEAD_DOWN_RATIO;
        }
      }
    }
    if (headDown) {
      if (headDownSince === null) headDownSince = now;
    } else {
      headDownSince = null;
    }
    const downLong = headDownSince !== null && now - headDownSince >= T.HEAD_DOWN_MS;
    headDownNow = headDown;
    if (headDown) stats.head_down_ms += dt;
    // a hand held still in the lower part of the picture while looking down
    const lowStill = ["Left", "Right"].some(
      (k) => (sides[k].state === "Visible" || sides[k].state === "Partial") && sides[k].cy >= 0.6 && (sides[k].speed || 0) < T.MOVE_MIN_SPEED,
    );
    if (headDown && lowStill) {
      if (holdLowSince === null) holdLowSince = now;
    } else {
      holdLowSince = null;
    }
    while (handClues.length && now - handClues[0][0] > T.PHONE_WINDOW_MS) handClues.shift();
    if (downLong && now >= phoneQuietUntil) {
      let why = null;
      if (handClues.length) why = `head down + ${handClues[handClues.length - 1][1].replace(/_/g, " ")}`;
      else if (holdLowSince !== null && now - holdLowSince >= T.HOLD_LOW_MS) why = "head down + hand holding something low";
      if (why) {
        phoneQuietUntil = now + T.PHONE_COOLDOWN_MS;
        lastPhoneAt = now;
        fire("phone_use_suspected", now, why);
      }
    }

    // overall visibility level
    const seen = visibleCount + partialCount;
    let level;
    if (visibleCount === 2) level = "both";
    else if (seen === 2 || (seen === 1 && partialCount === 1)) level = "partial";
    else if (seen === 1) level = "one";
    else level = "none";
    stats[`${level}_ms`] += dt;
    if (!seen && armOnly) stats.arm_only_ms += dt;
    if (anyMoving) stats.moving_ms += dt;
    if (anyFingerBusy) stats.finger_active_ms += dt;

    // ---------------- Level 4: sequence + classification
    const frame = {
      t: now,
      level,
      armOnly,
      speed: Math.max(sides.Left.speed || 0, sides.Right.speed || 0),
      finger: Math.max(sides.Left.fingerSpeed || 0, sides.Right.fingerSpeed || 0),
      reversals: sides.Left.reversals.length + sides.Right.reversals.length,
      nearFace: anyNearFace,
    };
    sequence.push(frame);
    sequence = sequence.filter((f) => now - f.t <= T.SEQUENCE_MS);
    lastClass = (classifier || ruleClassifier)(sequence);
    if (downLong && (handClues.length || holdLowSince !== null)) lastClass = "phone_use";

    return status();
  }

  // face box: from pose (nose + shoulders) - rough but enough
  function faceBox(pose) {
    if (!pose) return null;
    const nose = pose[POSE.nose];
    const ls = pose[POSE.Left.shoulder];
    const rs = pose[POSE.Right.shoulder];
    if (!nose || (nose.visibility ?? 1) < 0.5) return null;
    const width = ls && rs ? Math.abs(ls.x - rs.x) * 0.55 : 0.18;
    return { x: nose.x - width / 2, y: nose.y - width * 0.75, w: width, h: width * 1.4 };
  }

  function ruleClassifier(seq) {
    if (!seq.length) return "no_hands";
    const recent = seq.slice(-Math.max(1, Math.floor(seq.length / 3)));
    const avg = (arr, k) => arr.reduce((s, f) => s + (f[k] || 0), 0) / arr.length;
    const hidden = recent.every((f) => f.level === "none");
    if (hidden) return recent.some((f) => f.armOnly) ? "hands_hidden_arm_visible" : "no_hands";
    if (recent.some((f) => f.nearFace)) return "hand_near_face";
    if (avg(recent, "finger") >= T.FINGER_BUSY_DEG_S && avg(recent, "speed") < T.MOVE_MIN_SPEED * 2)
      return "typing_like";
    if (Math.max(...recent.map((f) => f.reversals)) >= T.REPEAT_REVERSALS - 2) return "repeated";
    if (avg(recent, "speed") >= T.MOVE_MIN_SPEED) return "gesturing";
    return "still";
  }

  const CLASS_TEXT = {
    phone_use: "Using a mobile phone?",
    no_hands: "No hands in view",
    hands_hidden_arm_visible: "Hands hidden - arm visible",
    hand_near_face: "Hand near face",
    typing_like: "Typing-like finger movement",
    repeated: "Repeated movement",
    gesturing: "Normal movement (talking gestures)",
    still: "Hands still",
  };

  function quality() {
    if (!stats.observed_ms) return "-";
    const seen = (stats.both_ms + stats.one_ms + stats.partial_ms) / stats.observed_ms;
    const withArm = seen + stats.arm_only_ms / stats.observed_ms;
    if (stats.both_ms / stats.observed_ms >= 0.6) return "Good";
    if (withArm >= 0.4) return "Partial";
    return "Low";
  }

  function status() {
    const fingerOn = ["Visible", "Partial"].some((st) => sides.Left.state === st || sides.Right.state === st);
    return {
      left: sides.Left.state,
      right: sides.Right.state,
      fingerTracking: fingerOn ? "Active" : "Waiting for a hand",
      movement: CLASS_TEXT[lastClass] || lastClass,
      movementClass: lastClass,
      quality: quality(),
      phone:
        lastClass === "phone_use" || (lastPhoneAt !== null && lastNow - lastPhoneAt < 15000)
          ? "Using a mobile phone?"
          : headDownNow
          ? "Head down"
          : "No sign",
    };
  }

  function summary() {
    const o = stats.observed_ms || 1;
    const pct = (v) => Math.round((100 * v) / o);
    return {
      observed_s: Math.round(stats.observed_ms / 1000),
      // wall-clock ms of the first analysed frame (to line up with the console's clock)
      started_wall_ms: startedWall,
      both_hands_pct: pct(stats.both_ms),
      one_hand_pct: pct(stats.one_ms),
      partial_pct: pct(stats.partial_ms),
      no_hands_pct: pct(stats.none_ms),
      arm_only_pct: pct(stats.arm_only_ms),
      moving_pct: pct(stats.moving_ms),
      finger_active_pct: pct(stats.finger_active_ms),
      shoulders_pct: pct(stats.shoulders_ms),
      upper_arm_pct: pct(stats.upper_arm_ms),
      head_down_pct: pct(stats.head_down_ms),
      monitoring_quality: quality(),
      events: { ...stats.events },
      timeline: stats.timeline.slice(),
      note:
        "Hand / arm movement are clues for the interviewer, not proof. Hands out of view only lower the monitoring quality.",
    };
  }

  return {
    process,
    status,
    summary,
    // an alert found outside the hand model (the server's YOLO object check)
    external: (type, detail) => fire(type, performance.now(), detail),
    sequence: () => sequence.slice(),
    // plug a trained GRU / LSTM here: fn(sequence) -> class key
    setClassifier: (fn) => {
      classifier = typeof fn === "function" ? fn : null;
    },
  };
}

// =====================================================================
// CAMERA LOOP (MediaPipe Hands + Pose on a <video>)
// =====================================================================
export async function createHandGuard(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const { video } = cfg;
  if (!video) throw new Error("createHandGuard: a <video> element is needed");

  const vision = cfg.vision || (await import(/* @vite-ignore */ cfg.visionUrl));
  const files = await vision.FilesetResolver.forVisionTasks(cfg.wasmUrl);
  const hands = await vision.HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: cfg.handModel, delegate: "CPU" },
    runningMode: "VIDEO",
    numHands: 2,
    minHandDetectionConfidence: 0.5,
    minHandPresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  let pose = null;
  if (cfg.usePose) {
    try {
      pose = await vision.PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: cfg.poseModel, delegate: "CPU" },
        runningMode: "VIDEO",
        numPoses: 1,
      });
    } catch (err) {
      console.warn("Hand guard: pose model not available, arm tracking off", err);
    }
  }

  // ---- candidate zoom: on a shared meeting tab the candidate is one
  // small tile. A second pose model (IMAGE mode) finds the largest person
  // in the whole picture every 1.5 s; hands + pose then run on a zoomed
  // crop around that person, so small hands are found.
  let finder = null;
  if (cfg.autoZoom !== false) {
    try {
      finder = await vision.PoseLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: cfg.poseModel, delegate: "CPU" },
        runningMode: "IMAGE",
        numPoses: 3,
      });
    } catch (err) {
      console.warn("Hand guard: auto zoom off", err);
    }
  }
  const zoomCanvas = document.createElement("canvas");
  const zoomCtx = zoomCanvas.getContext("2d", { willReadFrequently: false });
  let zoom = null; // {x, y, w, h} share of the frame
  let zoomAt = 0;

  function findPerson() {
    const res = finder.detect(video);
    let best = null;
    for (const lm of res?.landmarks || []) {
      const ls = lm[11];
      const rs = lm[12];
      const nose = lm[0];
      if (!ls || !rs || !nose || (ls.visibility ?? 0) < 0.4 || (rs.visibility ?? 0) < 0.4) continue;
      const sw = Math.abs(ls.x - rs.x);
      // v72: a person INSIDE the candidate's shared screen (their own meeting window) is not the candidate
      const ex = typeof cfg.getExclude === "function" ? cfg.getExclude() : null;
      const px = (ls.x + rs.x) / 2;
      if (ex && px >= ex.x && px <= ex.x + ex.w && nose.y >= ex.y && nose.y <= ex.y + ex.h) continue;
      if (!best || sw > best.sw) best = { sw, cx: (ls.x + rs.x) / 2, nose };
    }
    if (!best) return null;
    // upper body + desk area around the candidate (keeps the video's shape)
    // width: 3.6 shoulder widths; height in pixels = 0.9 x the width
    // whole upper body with both arms, 4:3 picture
    const w = Math.min(1, best.sw * 4.2);
    const h = Math.min(1, (w * video.videoWidth * 0.75) / video.videoHeight);
    const top = Math.max(0, best.nose.y - best.sw * 1.0);
    const box = {
      x: Math.min(Math.max(0, best.cx - w / 2), 1 - w),
      y: Math.min(top, Math.max(0, 1 - h)),
      w,
      h,
    };
    // only worth it when the person is clearly smaller than the picture
    return w < 0.8 ? box : null;
  }

  function source() {
    if (!finder) return video;
    const now = performance.now();
    if (now - zoomAt > 4000) {
      zoomAt = now;
      try {
        const box = findPerson();
        // smooth the zoom box so it does not jump
        zoom = box && zoom
          ? {
              x: zoom.x + 0.5 * (box.x - zoom.x),
              y: zoom.y + 0.5 * (box.y - zoom.y),
              w: zoom.w + 0.5 * (box.w - zoom.w),
              h: zoom.h + 0.5 * (box.h - zoom.h),
            }
          : box;
      } catch {
        zoom = null;
      }
    }
    if (!zoom) return video;
    const sx = zoom.x * video.videoWidth;
    const sy = zoom.y * video.videoHeight;
    const sw = zoom.w * video.videoWidth;
    const sh = zoom.h * video.videoHeight;
    const scale = Math.max(1, 640 / sw);
    zoomCanvas.width = Math.round(sw * scale);
    zoomCanvas.height = Math.round(sh * scale);
    zoomCtx.drawImage(video, sx, sy, sw, sh, 0, 0, zoomCanvas.width, zoomCanvas.height);
    return zoomCanvas;
  }

  const listeners = new Set();
  const analyzer = createHandAnalyzer({
    handsOff: !!cfg.handsOff,
    onEvent: (type, info) => cfg.onEvent?.(type, info),
  });
  let timer = null;
  let last = null;

  // adaptive: measure how long a frame takes and skip frames so the hand
  // monitor stays under maxBusyShare of the page's time
  let frames = 0;
  let zoomedFrames = 0;
  let avgCost = 0;
  let skipUntil = 0;
  function tick() {
    const t0 = performance.now();
    if (t0 < skipUntil) return;
    const r = step();
    const cost = performance.now() - t0;
    avgCost = avgCost ? avgCost * 0.8 + cost * 0.2 : cost;
    const frame = 1000 / cfg.fps;
    if (avgCost > frame * cfg.maxBusyShare) {
      skipUntil = t0 + avgCost / cfg.maxBusyShare - frame; // wait long enough to stay under the share
    }
    return r;
  }

  function step() {
    if (!video.videoWidth || video.readyState < 2) return null;
    const now = performance.now();
    try {
      const img = source();
      frames += 1;
      if (img !== video) zoomedFrames += 1;
      // v85: hand / arm monitoring is switched OFF for now (handsOff): no hand model run, no hand / arm alerts.
      // The pose (candidate zoom for the YOLO check) keeps running.
      const h = cfg.handsOff ? { landmarks: [], handedness: [] } : hands.detectForVideo(img, now);
      const p = pose ? pose.detectForVideo(img, now) : null;
      const st = analyzer.process(now, h?.landmarks || [], h?.handedness || [], p?.landmarks?.[0] || null);
      last = { st, hands: h, pose: p, zoom };
      cfg.onStatus?.(st);
      listeners.forEach((fn) => fn(st));
      return last;
    } catch (err) {
      console.warn("Hand guard frame error", err);
      return null;
    }
  }

  async function calibrate(seconds = 5) {
    const end = performance.now() + seconds * 1000;
    let frames = 0;
    let face = 0;
    let shoulders = 0;
    let handFrames = 0;
    let bothFrames = 0;
    while (performance.now() < end) {
      const r = step();
      if (r) {
        frames += 1;
        const pl = r.pose?.landmarks?.[0];
        if (pl && (pl[0]?.visibility ?? 0) > 0.5) face += 1;
        if (pl && (pl[11]?.visibility ?? 0) > 0.5 && (pl[12]?.visibility ?? 0) > 0.5) shoulders += 1;
        const n = r.hands?.landmarks?.length || 0;
        if (n) handFrames += 1;
        if (n >= 2) bothFrames += 1;
      }
      await new Promise((res) => setTimeout(res, 1000 / cfg.fps));
    }
    const share = (v) => (frames ? v / frames : 0);
    const tips = [];
    if (share(face) < 0.8) tips.push("Keep your face in the middle of the camera.");
    if (pose && share(shoulders) < 0.6) tips.push("Move back a little so both shoulders are visible.");
    if (share(handFrames) < 0.5) tips.push("If comfortable, rest your hands on the desk where the camera can see them.");
    return {
      ok: tips.length === 0,
      face_pct: Math.round(100 * share(face)),
      shoulders_pct: pose ? Math.round(100 * share(shoulders)) : null,
      hands_pct: Math.round(100 * share(handFrames)),
      both_hands_pct: Math.round(100 * share(bothFrames)),
      tips: tips.length ? tips : ["Camera position is good."],
    };
  }

  return {
    start() {
      if (!timer) timer = setInterval(tick, 1000 / cfg.fps);
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
    close() {
      this.stop();
      try {
        hands.close();
        pose?.close();
        finder?.close();
      } catch {
        /* ignore */
      }
    },
    calibrate,
    status: () => analyzer.status(),
    summary: () => ({ ...analyzer.summary(), hands_off: !!cfg.handsOff, zoom_pct: frames ? Math.round((100 * zoomedFrames) / frames) : 0 }),
    external: (type, detail) => analyzer.external(type, detail),
    sequence: () => analyzer.sequence(),
    setClassifier: (fn) => analyzer.setClassifier(fn),
    onStatus: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    last: () => last,
    poseAvailable: Boolean(pose),
  };
}

// =====================================================================
// LIVE PANEL ("Hand Monitoring - Live Status")
// =====================================================================
const EVENT_TEXT = {
  shoulder_arm_movement: "Shoulder / arm moving while the hands are out of view",
  upper_arm_movement: "Upper arm swinging / working while the hands are out of view",
  arm_moved: "Arm / elbow moved (hand out of view)",
  reaching_down: "Reaching down below the camera (one shoulder dropped)",
  phone_use_suspected: "Mobile phone use suspected (head down + phone-like hands)",
  hand_near_face: "Hand held at the face",
  repeated_hand_movement: "Repeated back-and-forth hand movement",
  hands_below_frame: "Hands went below the camera again and again",
  finger_typing_motion: "Typing-like finger movement",
  hidden_arm_movement: "Arm moving while the hand is hidden",
  yolo_phone: "Mobile phone seen at the candidate (YOLO object check)",
  yolo_extra_person: "Extra person next to the candidate (YOLO)",
  yolo_object: "Book / notes, second laptop or second screen (YOLO)",
};
export const HAND_EVENT_TEXT = EVENT_TEXT;

export function mountHandPanel(container, guard) {
  container.innerHTML = `
    <div class="hg-panel" style="font:13px/1.4 system-ui,sans-serif;border:1px solid #e2e8f0;border-radius:14px;padding:12px 14px;background:#fff">
      <div style="font-weight:700;margin-bottom:8px">Hand Monitoring – Live Status</div>
      <div class="hg-rows" style="display:grid;grid-template-columns:1fr auto;gap:6px 12px"></div>
      <div style="font-weight:700;margin:10px 0 4px">Alerts</div>
      <ul class="hg-log" style="margin:0;padding-left:18px;max-height:120px;overflow:auto;color:#475569"><li>None yet</li></ul>
      <div style="margin-top:8px;color:#94a3b8;font-size:11px">Clues for the interviewer, not proof. Hands out of view only lower the monitoring quality.</div>
    </div>`;
  const rows = container.querySelector(".hg-rows");
  const log = container.querySelector(".hg-log");
  const colour = (v) =>
    /Visible|Active|Good|Normal|still/i.test(v)
      ? "#059669"
      : /Partial|Arm only|Waiting/i.test(v)
      ? "#d97706"
      : /Typing|Repeated|near face|Low/i.test(v)
      ? "#dc2626"
      : "#64748b";
  const render = (st) => {
    const items = [
      ["Left hand", st.left],
      ["Right hand", st.right],
      ["Finger tracking", st.fingerTracking],
      ["Movement", st.movement],
      ["Monitoring quality", st.quality],
    ];
    rows.innerHTML = items
      .map(
        ([k, v]) =>
          `<div style="color:#475569">${k}</div><div style="font-weight:700;color:${colour(v)}">${v}</div>`,
      )
      .join("");
  };
  render(guard.status());
  const off = guard.onStatus(render);
  let lastCount = 0;
  const poll = setInterval(() => {
    const tl = guard.summary().timeline;
    if (tl.length === lastCount) return;
    lastCount = tl.length;
    log.innerHTML = tl
      .slice(-8)
      .reverse()
      .map((e) => {
        const mm = String(Math.floor(e.t / 60)).padStart(2, "0");
        const ss = String(e.t % 60).padStart(2, "0");
        return `<li>${mm}:${ss} – ${EVENT_TEXT[e.type] || e.type}${e.detail ? ` (${e.detail})` : ""}</li>`;
      })
      .join("");
  }, 1000);
  return () => {
    off();
    clearInterval(poll);
  };
}
