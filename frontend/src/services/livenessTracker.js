/*
 * ============================================================
 * LIVENESS TRACKER  (Human or AI check, interviewer-only)
 * ============================================================
 * Runs on the face landmarks the interview already computes.
 * Counts, for the whole interview:
 *
 *   observed_ms  - time the camera was being analysed
 *   face_ms      - time exactly one face was visible
 *   blinks       - real blinks (eyes closed briefly, then open again)
 *   motion       - average head movement per second
 *                  (1/10000 of the frame; a photo / looped video ~ 0)
 *   speaking_ms  - time the candidate's voice was heard with one face
 *   lips_still_ms - of that, time the lips did NOT move (voice from
 *                  someone else, or a played-back / AI voice)
 *   sync_windows / sync_avg - lip-sync: for every 3 s of answering, how
 *                  well the mouth opening follows the voice loudness
 *                  (real speech ~0.3+, acting while another / AI voice
 *                  plays ~0)
 *   mouthing_ms  - lips moving while no voice is heard (miming)
 *   recording_face_ms - answer-recording time with the face visible
 *   camera_label - name of the camera device
 *   virtual_camera - the camera is a virtual camera app (OBS, ManyCam ...)
 *
 * Only these totals are sent to the server, never images.
 */

const VIRTUAL_CAMERA =
  /obs|virtual|manycam|snap ?camera|xsplit|camtwist|mmhmm|nvidia broadcast|vcam|splitcam|youcam|e2esoft|chromacam|avatarify|deepfake|deep ?live|xpression|facerig|morph ?cam/i;

export function isVirtualCamera(label) {
  return Boolean(label && VIRTUAL_CAMERA.test(label));
}

// blinks are judged against the candidate's OWN open-eye level (it
// differs with the eyes, glasses and the webcam angle)
const EAR_CLOSED_SHARE = 0.72; // below 72% of the open level = closed
const EAR_OPEN_SHARE = 0.85; // back above 85% = open again
const BLINK_MAX_MS = 600; // longer closures are not a blink
const MAX_FRAME_GAP_MS = 500; // ignore pauses (tab hidden, slow frames)
const LIP_WINDOW_MS = 450; // lip movement is judged over this window
const LIP_STILL_RANGE = 0.03; // mouth opening change below this = still
const LIP_MOVE_RANGE = 0.08; // mouth opening change above this = talking-like
const MIME_NO_VOICE_MS = 600; // no voice at all for this long = miming
const SYNC_WINDOW_MS = 3000;
const SYNC_VOICED_SHARE = 0.3;
const VOICE_DB = 20 * Math.log10(0.012);

function pearson(xs, ys) {
  const n = xs.length;
  if (n < 5) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 1e-9 && syy > 1e-9 ? sxy / Math.sqrt(sxx * syy) : null;
}

// best correlation with the voice up to a few frames before / after
function bestLagCorrelation(window) {
  const m = window.map((w) => w.m);
  const a = window.map((w) => w.a);
  let best = null;
  for (let lag = -2; lag <= 4; lag += 1) {
    const xs = [];
    const ys = [];
    for (let i = 0; i < m.length; i += 1) {
      const j = i + lag;
      if (j >= 0 && j < a.length) {
        xs.push(m[i]);
        ys.push(a[j]);
      }
    }
    const r = pearson(xs, ys);
    if (r !== null && (best === null || r > best)) best = r;
  }
  return best;
}

function dist(a, b) {
  return Math.hypot((a?.x || 0) - (b?.x || 0), (a?.y || 0) - (b?.y || 0));
}

function eyeRatio(lm, top, bottom, left, right) {
  const width = dist(lm[left], lm[right]);
  return width > 0 ? dist(lm[top], lm[bottom]) / width : 0;
}

// mouth opening relative to mouth width (inner lips 13 / 14, corners 78 / 308)
function mouthOpen(lm) {
  const width = dist(lm[78], lm[308]);
  return width > 0 ? dist(lm[13], lm[14]) / width : 0;
}

/**
 * isSpeaking - () => boolean, true while the candidate's voice is heard
 */
export function createLivenessTracker({ isSpeaking, isRecording, level } = {}) {
  let observedMs = 0;
  let faceMs = 0;
  let blinks = 0;
  let motionSum = 0; // normalised distance
  let motionMs = 0;
  let lastTime = 0;
  let lastNose = null;
  let closedSince = 0;
  let openEar = 0; // learned open-eye level
  let cameraLabel = "";
  let speakingMs = 0;
  let lipsStillMs = 0;
  let mouth = []; // [{t, v}]
  let syncBuf = []; // [{t, m, a}] while recording
  let syncWindows = 0;
  let syncSum = 0;
  let mouthingMs = 0;
  let recordingFaceMs = 0;
  let lastSpeakingAt = 0;

  return {
    setCamera(label) {
      cameraLabel = String(label || "").slice(0, 120);
    },

    /**
     * now   - performance.now()
     * faces - array of landmark arrays (MediaPipe face mesh)
     */
    sample(now, faces) {
      const dt = lastTime ? now - lastTime : 0;
      lastTime = now;

      if (dt <= 0 || dt > MAX_FRAME_GAP_MS) {
        lastNose = null;
        return;
      }

      observedMs += dt;

      if (!Array.isArray(faces) || faces.length !== 1) {
        lastNose = null;
        closedSince = 0;
        mouth = [];
        syncBuf = [];
        return;
      }

      const lm = faces[0];
      if (!lm || !lm[1]) return;

      faceMs += dt;

      // ---- head movement (nose tip) ----
      const nose = lm[1];
      if (lastNose) {
        motionSum += dist(nose, lastNose);
        motionMs += dt;
      }
      lastNose = { x: nose.x, y: nose.y };

      // ---- voice vs lips (lip-sync) ----
      if (lm[13] && lm[14] && lm[78] && lm[308]) {
        mouth.push({ t: now, v: mouthOpen(lm) });
        while (mouth.length && now - mouth[0].t > LIP_WINDOW_MS) mouth.shift();

        const recording =
          typeof isRecording === "function" && isRecording();
        const speakingNow =
          typeof isSpeaking === "function" && isSpeaking();

        if (speakingNow) lastSpeakingAt = now;

        if (recording) {
          recordingFaceMs += dt;

          // lips moving although no voice is heard = miming
          if (
            !speakingNow &&
            now - lastSpeakingAt > MIME_NO_VOICE_MS &&
            mouth.length >= 3
          ) {
            let lo = Infinity;
            let hi = -Infinity;
            for (const x of mouth) {
              if (x.v < lo) lo = x.v;
              if (x.v > hi) hi = x.v;
            }
            if (hi - lo >= LIP_MOVE_RANGE) mouthingMs += dt;
          }

          // lip-sync: mouth opening vs voice loudness, per 3 s window
          const a = typeof level === "function" ? level() : -80;
          syncBuf.push({ t: now, m: mouth[mouth.length - 1].v, a });
          if (now - syncBuf[0].t >= SYNC_WINDOW_MS) {
            const voiced =
              syncBuf.filter((x) => x.a > VOICE_DB).length / syncBuf.length;
            if (voiced >= SYNC_VOICED_SHARE) {
              const r = bestLagCorrelation(syncBuf);
              if (r !== null) {
                syncWindows += 1;
                syncSum += r;
              }
            }
            syncBuf = [];
          }
        } else {
          syncBuf = [];
        }

        if (speakingNow) {
          speakingMs += dt;
          if (mouth.length >= 3) {
            let lo = Infinity;
            let hi = -Infinity;
            for (const m of mouth) {
              if (m.v < lo) lo = m.v;
              if (m.v > hi) hi = m.v;
            }
            if (hi - lo < LIP_STILL_RANGE) lipsStillMs += dt;
          }
        }
      }

      // ---- blinks ----
      const ear =
        (eyeRatio(lm, 159, 145, 33, 133) + eyeRatio(lm, 386, 374, 362, 263)) /
        2;

      if (ear > 0) {
        // follow the open-eye level slowly (only while the eyes are open)
        if (!openEar) openEar = ear;
        else if (ear > openEar * 0.9) openEar += (ear - openEar) * 0.02;
      }

      if (openEar && ear < openEar * EAR_CLOSED_SHARE) {
        if (!closedSince) closedSince = now;
      } else if (openEar && ear > openEar * EAR_OPEN_SHARE && closedSince) {
        if (now - closedSince <= BLINK_MAX_MS) blinks += 1;
        closedSince = 0;
      }
    },

    snapshot() {
      const perSecond = motionMs > 0 ? motionSum / (motionMs / 1000) : 0;
      return {
        observed_ms: Math.round(observedMs),
        face_ms: Math.round(Math.min(faceMs, observedMs)),
        blinks,
        motion: Math.round(perSecond * 10000),
        sync_windows: syncWindows,
        sync_avg: syncWindows
          ? Math.round((syncSum / syncWindows) * 100) / 100
          : null,
        mouthing_ms: Math.round(mouthingMs),
        recording_face_ms: Math.round(recordingFaceMs),
        speaking_ms: Math.round(speakingMs),
        lips_still_ms: Math.round(Math.min(lipsStillMs, speakingMs)),
        camera_label: cameraLabel || null,
        virtual_camera: isVirtualCamera(cameraLabel),
      };
    },
  };
}
