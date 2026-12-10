/*
 * ============================================================
 * HAND MOVEMENT MONITORING (candidate browser, AI interview)
 * ============================================================
 * MediaPipe Hand Landmarker gives 21 points per hand on each frame.
 * From the hand centre we work out, per frame:
 *
 *   distance  D = sqrt((x2-x1)^2 + (y2-y1)^2)   (share of the frame)
 *   speed     V = D / dt                       (frame widths per s)
 *   direction left / right / up / down          (biggest change)
 *
 * and turn that into a few clear patterns that are saved as
 * monitoring events (with a proof photo) for the interviewer:
 *
 *   hand_near_face          a hand stays on / next to the face 1.5 s+
 *                           (covering the mouth, holding an earphone,
 *                           whispering)
 *   repeated_hand_movement  6+ back-and-forth moves in 6 s
 *                           (scrolling / typing on a phone, notes)
 *   hands_below_frame       a hand leaves the picture at the bottom
 *                           3+ times in 60 s (reaching down to a phone
 *                           or notes under the desk)
 *
 * Fast / still / two-hands time are only counted (shown in the
 * report), they are not alerts: people talk with their hands.
 * Hand movement is a CLUE for the interviewer, never proof.
 */

export const HAND_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/latest/hand_landmarker.task";

// tuning (normalized frame units)
const MOVE_MIN_SPEED = 0.15; // slower = hand is still
const FAST_SPEED = 1.6; // frame widths per second
const REVERSAL_MIN_STEP = 0.035; // a back-and-forth must be this big
const REPEAT_WINDOW_MS = 6000;
const REPEAT_REVERSALS = 6;
const REPEAT_COOLDOWN_MS = 10000;
const NEAR_FACE_MS = 1500;
const FACE_MARGIN = 0.25; // face box grown by 25 % on each side
const BELOW_EDGE_Y = 0.8; // last seen this low, then gone = left at the bottom
const BELOW_WINDOW_MS = 60000;
const BELOW_COUNT = 3;
const LOST_AFTER_MS = 600; // hand not seen this long = left the frame

function boxOf(points) {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

const overlaps = (a, b) =>
  a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

function grow(box, share) {
  const dx = box.w * share;
  const dy = box.h * share;
  return { x: box.x - dx, y: box.y - dy, w: box.w + 2 * dx, h: box.h + 2 * dy };
}

export function createHandTracker({ onEvent } = {}) {
  // per hand side ("Left" / "Right"): last centre, direction, reversals
  const hands = {};

  const stats = {
    observed_ms: 0,
    hand_ms: 0, // at least one hand visible
    two_hands_ms: 0,
    moving_ms: 0,
    still_ms: 0, // hand visible but not moving
    fast_moves: 0,
    near_face_ms: 0,
    near_face: 0, // events
    repeated: 0, // events
    below_frame: 0, // events
    exits_bottom: 0,
    moves: { left: 0, right: 0, up: 0, down: 0 },
  };

  let lastNow = null;
  let nearFaceSince = null;
  let nearFaceFired = false;
  let bottomExits = [];
  let lastDirection = null;
  let lastSpeed = 0;

  const fire = (type) => onEvent?.(type);

  function sideOf(handedness, i) {
    const label = handedness?.[i]?.[0]?.categoryName;
    return label || `hand${i}`;
  }

  /*
   * now        performance.now()
   * landmarks  result.landmarks   (array of 21-point arrays)
   * handedness result.handedness
   * faceBox    {x, y, w, h} of the face (share of the frame) or null
   */
  function sample(now, landmarks = [], handedness = [], faceBox = null) {
    const dt = lastNow === null ? 0 : Math.min(1000, now - lastNow);
    lastNow = now;
    stats.observed_ms += dt;

    const seen = new Set();
    let anyNearFace = false;
    let anyMoving = false;

    landmarks.forEach((points, i) => {
      if (!points || points.length < 21) return;
      const side = sideOf(handedness, i);
      seen.add(side);
      const box = boxOf(points);
      const cx = box.x + box.w / 2;
      const cy = box.y + box.h / 2;

      const h = hands[side] || (hands[side] = { reversals: [], lastDir: { x: 0, y: 0 }, anchor: null });
      if (h.cx !== undefined && dt > 0) {
        const dx = cx - h.cx;
        const dy = cy - h.cy;
        const dist = Math.sqrt(dx * dx + dy * dy); // D
        const speed = dist / (dt / 1000); // V = D / dt
        lastSpeed = speed;

        if (speed >= MOVE_MIN_SPEED) {
          anyMoving = true;
          const dir = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "right" : "left") : dy > 0 ? "down" : "up";
          stats.moves[dir] += 1;
          lastDirection = dir;
        }
        if (speed >= FAST_SPEED && (h.lastSpeed || 0) >= FAST_SPEED) {
          stats.fast_moves += 1;
        }
        h.lastSpeed = speed;

        // back-and-forth: the direction flips after a big enough step
        if (!h.anchor) h.anchor = { x: h.cx, y: h.cy };
        for (const axis of ["x", "y"]) {
          const step = (axis === "x" ? cx : cy) - h.anchor[axis];
          if (Math.abs(step) >= REVERSAL_MIN_STEP) {
            const sign = Math.sign(step);
            if (h.lastDir[axis] && sign !== h.lastDir[axis]) {
              h.reversals.push(now);
            }
            h.lastDir[axis] = sign;
            h.anchor[axis] = axis === "x" ? cx : cy;
          }
        }
        h.reversals = h.reversals.filter((t) => now - t <= REPEAT_WINDOW_MS);
        if (h.reversals.length >= REPEAT_REVERSALS && now >= (h.quietUntil || 0)) {
          h.quietUntil = now + REPEAT_COOLDOWN_MS; // one event per burst
          stats.repeated += 1;
          h.reversals = [];
          fire("repeated_hand_movement");
        }
      }
      h.cx = cx;
      h.cy = cy;
      h.lastSeen = now;

      if (faceBox && overlaps(box, grow(faceBox, FACE_MARGIN))) {
        anyNearFace = true;
      }
    });

    // hands that disappeared: did they leave at the bottom?
    for (const [side, h] of Object.entries(hands)) {
      if (seen.has(side) || h.gone) continue;
      if (now - (h.lastSeen || now) >= LOST_AFTER_MS) {
        h.gone = true;
        if (h.cy >= BELOW_EDGE_Y) {
          stats.exits_bottom += 1;
          bottomExits.push(now);
        }
      }
    }
    for (const side of seen) hands[side].gone = false;
    bottomExits = bottomExits.filter((t) => now - t <= BELOW_WINDOW_MS);
    if (bottomExits.length >= BELOW_COUNT) {
      stats.below_frame += 1;
      bottomExits = [];
      fire("hands_below_frame");
    }

    if (seen.size > 0) stats.hand_ms += dt;
    if (seen.size > 1) stats.two_hands_ms += dt;
    if (seen.size > 0 && anyMoving) stats.moving_ms += dt;
    if (seen.size > 0 && !anyMoving) stats.still_ms += dt;

    if (anyNearFace) {
      stats.near_face_ms += dt;
      if (nearFaceSince === null) nearFaceSince = now;
      if (!nearFaceFired && now - nearFaceSince >= NEAR_FACE_MS) {
        nearFaceFired = true;
        stats.near_face += 1;
        fire("hand_near_face");
      }
    } else {
      nearFaceSince = null;
      nearFaceFired = false;
    }

    return {
      hands: seen.size,
      moving: anyMoving,
      direction: anyMoving ? lastDirection : null,
      speed: Math.round(lastSpeed * 100) / 100,
      nearFace: anyNearFace,
    };
  }

  function snapshot() {
    const r = (v) => Math.round(v);
    return {
      observed_ms: r(stats.observed_ms),
      hand_ms: r(stats.hand_ms),
      two_hands_ms: r(stats.two_hands_ms),
      moving_ms: r(stats.moving_ms),
      still_ms: r(stats.still_ms),
      near_face_ms: r(stats.near_face_ms),
      fast_moves: stats.fast_moves,
      near_face: stats.near_face,
      repeated: stats.repeated,
      below_frame: stats.below_frame,
      exits_bottom: stats.exits_bottom,
      moves: { ...stats.moves },
    };
  }

  return { sample, snapshot };
}

// face box from MediaPipe face landmarks (share of the frame)
export function faceBoxFrom(faceLandmarks) {
  if (!faceLandmarks || !faceLandmarks.length) return null;
  return boxOf(faceLandmarks);
}
