import { useCallback, useEffect, useRef, useState } from "react";

import api from "../services/api";

/*
 * ============================================================
 * ID CARD VERIFICATION (lobby) - AUTOMATIC, WITH A LIVE GUIDE
 * ============================================================
 * Shown only when the interviewer switched ON "ID card verification".
 * The candidate always SEES what to do before any photo is taken:
 *
 *   Step 1 - Live photo. A live camera view with an oval guide and the
 *            instruction "look at the camera". The photo is taken only
 *            when exactly one face is inside the oval, close enough and
 *            still (face detector), after a short visible countdown.
 *
 *   Step 2 - ID proof. First a "get your ID card ready" view, then a
 *            card-shaped guide. The photo is taken only when the card
 *            is in the box: the small face on the card is seen next to
 *            the candidate's face, the picture is steady and sharp.
 *            The card area is cropped at full resolution so the name
 *            can be read.
 *
 *   The photos are checked on the server. If the card / face could not
 *   be seen, the candidate is told what to fix and it runs again by
 *   itself (2 more tries). The interview is NEVER blocked.
 *
 * If the face detector cannot load (offline), it falls back to timed
 * countdowns with the same instructions.
 */

const MEDIAPIPE_WASM_URL = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm";
const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite";

const DETECT_EVERY_MS = 150;
const COUNTDOWN_S = 3;
const ID_GET_READY_MS = 4000;
const ID_FALLBACK_MS = 15000; // no card face seen: take it anyway when sharp
const ID_GIVE_UP_MS = 30000; // never wait longer than this
const FACE_GIVE_UP_MS = 25000; // the interview must never get stuck here
const AUTO_RETRIES = 2;
const SELFIE_MAX_WIDTH = 720;

// guide boxes, as a share of the video frame
const OVAL = { x: 0.31, y: 0.08, w: 0.38, h: 0.84 };
const CARD = { x: 0.15, y: 0.18, w: 0.7, h: 0.64 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function grab(video, maxWidth, crop) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const sx = crop ? crop.x * vw : 0;
  const sy = crop ? crop.y * vh : 0;
  const sw = crop ? crop.w * vw : vw;
  const sh = crop ? crop.h * vh : vh;
  const scale = Math.min(1, maxWidth / sw);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(sw * scale);
  canvas.height = Math.round(sh * scale);
  canvas.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// variance of the Laplacian on a small grey copy: higher = sharper
function sharpness(canvas) {
  const w = 200;
  const h = Math.max(1, Math.round((canvas.height / canvas.width) * w));
  const small = document.createElement("canvas");
  small.width = w;
  small.height = h;
  const ctx = small.getContext("2d");
  ctx.drawImage(canvas, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0; i < w * h; i += 1) {
    g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
  }
  let sum = 0;
  let sq = 0;
  let n = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x;
      const lap = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
      sum += lap;
      sq += lap * lap;
      n += 1;
    }
  }
  return n ? sq / n - (sum / n) ** 2 : 0;
}

// mean absolute change between two small grey frames (0..255)
function frameDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 255;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += Math.abs(a[i] - b[i]);
  return s / a.length;
}

function tinyGrey(video) {
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 36;
  const ctx = c.getContext("2d");
  ctx.drawImage(video, 0, 0, 64, 36);
  const d = ctx.getImageData(0, 0, 64, 36).data;
  const g = new Uint8Array(64 * 36);
  for (let i = 0; i < g.length; i += 1) g[i] = (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3;
  return g;
}

const inside = (b, box) =>
  b.x >= box.x - 0.03 &&
  b.y >= box.y - 0.03 &&
  b.x + b.w <= box.x + box.w + 0.03 &&
  b.y + b.h <= box.y + box.h + 0.03;

async function loadDetector() {
  try {
    const { FaceDetector, FilesetResolver } = await import("@mediapipe/tasks-vision");
    const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
    return await FaceDetector.createFromOptions(vision, {
      baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "CPU" },
      runningMode: "VIDEO",
      minDetectionConfidence: 0.45,
    });
  } catch (err) {
    console.warn("Face detector not available, using timed photos:", err);
    return null;
  }
}

// faces as {x, y, w, h} shares of the frame (in the CAMERA picture)
function detectFaces(detector, video) {
  if (!detector || !video.videoWidth) return null;
  try {
    const res = detector.detectForVideo(video, performance.now());
    return (res?.detections || []).map((d) => ({
      x: d.boundingBox.originX / video.videoWidth,
      y: d.boundingBox.originY / video.videoHeight,
      w: d.boundingBox.width / video.videoWidth,
      h: d.boundingBox.height / video.videoHeight,
    }));
  } catch {
    return null;
  }
}

// the preview is mirrored for the candidate, the guide boxes are
// symmetric, so a box in the picture = the same box on screen
const mirrorX = (b) => ({ ...b, x: 1 - b.x - b.w });

const FIX_HINT = {
  failed:
    "We could not see your ID card clearly. Hold it closer, photo side to the camera, and keep it still.",
  mismatch:
    "The ID card did not match well. Make sure it is YOUR photo ID and the photo on it is clearly visible.",
  review: "The face on the ID could not be matched with your face. Hold YOUR photo ID close, photo side to the camera, in good light.",
};

// v121: the interview starts ONLY after a passed ID + face check
const isPassed = (v) =>
  Boolean(v && (typeof v.passed === "boolean" ? v.passed : v.status === "verified"));

/*
 * ONE camera: the lobby already has the default camera open, so this
 * step uses the lobby's stream (prop `stream`) and never opens a second
 * one (two opens of the same webcam fail on many Windows laptops). Only
 * when the lobby has no camera after a few seconds does it open the
 * default camera itself.
 */
const SHARED_STREAM_WAIT_MS = 8000;

export default function IdVerificationStep({ interviewId, onChange, stream = null }) {
  const [loading, setLoading] = useState(true);
  const [required, setRequired] = useState(false);
  const [verification, setVerification] = useState(null);

  // idle | starting | face | id_ready | id | checking | retry | done | no_camera | locked | error
  const [phase, setPhase] = useState("idle");
  const [count, setCount] = useState(0);
  const [hint, setHint] = useState("");
  const [chips, setChips] = useState([]);
  const [selfie, setSelfie] = useState("");
  const [idImage, setIdImage] = useState("");
  const [faceBoxes, setFaceBoxes] = useState([]);

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const ownStreamRef = useRef(false); // true = this step opened it, so it may stop it
  const sharedRef = useRef(stream);
  sharedRef.current = stream;
  const detectorRef = useRef(null);
  const aliveRef = useRef(true);
  const startedRef = useRef(false);

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const busy = ["starting", "face", "id_ready", "id", "checking", "retry"].includes(phase);

  // finished = the ID check is over (passed, failed or skipped): the
  // lobby starts the interview by itself, whatever the result
  // v121: finished = PASSED (or the check is switched off). A failed check, no camera,
  // or a locked check keeps the interview closed.
  const passed = !required || (phase === "done" && isPassed(verification));
  const finished = !loading && passed;
  const [waitS, setWaitS] = useState(0);

  useEffect(() => {
    onChangeRef.current?.({ required, verification, loading, busy, finished, passed, phase });
  }, [required, verification, loading, busy, finished, passed, phase]);

  // locked after too many tries: count down, then the candidate may try again
  useEffect(() => {
    if (phase !== "locked" || waitS <= 0) return undefined;
    const t = setTimeout(() => setWaitS((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(t);
  }, [phase, waitS]);

  const stopCamera = useCallback(() => {
    // never stop the lobby's camera - only one this step opened itself
    if (!ownStreamRef.current) {
      streamRef.current = null;
      return;
    }
    ownStreamRef.current = false;
    streamRef.current?.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch {
        /* already stopped */
      }
    });
    streamRef.current = null;
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      stopCamera();
      try {
        detectorRef.current?.close?.();
      } catch {
        /* ignore */
      }
    };
  }, [stopCamera]);

  // the lobby re-opened its camera (e.g. another device picked): follow it
  useEffect(() => {
    if (!stream || ownStreamRef.current || !streamRef.current) return;
    const tracks = stream.getVideoTracks();
    if (!tracks.length) return;
    streamRef.current = new MediaStream(tracks);
    if (videoRef.current) {
      videoRef.current.srcObject = streamRef.current;
      videoRef.current.play().catch(() => {});
    }
  }, [stream]);

  // is the check switched on, and was it done already?
  useEffect(() => {
    let alive = true;
    api
      .get(`/hiring/interviews/${interviewId}/identity`)
      .then((res) => {
        if (!alive) return;
        setRequired(Boolean(res.data?.required));
        setVerification(res.data?.verification || null);
      })
      .catch(() => alive && setRequired(false))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [interviewId]);

  const waitForVideo = async () => {
    for (let i = 0; i < 60; i += 1) {
      const v = videoRef.current;
      if (v && v.videoWidth && v.readyState >= 2) return v;
      await sleep(100);
    }
    return null;
  };

  /*
   * Wait until `ready()` holds for a moment, then count down visibly.
   * The countdown restarts when the condition is lost.
   * check() -> { ok, chips, hint, boxes }
   */
  const guidedCapture = async (check, { fallbackMs = 0 } = {}) => {
    const started = performance.now();
    let okSince = 0;
    for (;;) {
      if (!aliveRef.current) return false;
      const now = performance.now();
      const elapsed = now - started;
      const r = check(fallbackMs > 0 && elapsed >= fallbackMs, elapsed);
      setChips(r.chips || []);
      setHint(r.hint || "");
      setFaceBoxes(r.boxes || []);
      if (r.ok) {
        if (!okSince) okSince = now;
        const left = Math.ceil(COUNTDOWN_S - (now - okSince) / 1000);
        setCount(Math.max(0, left));
        if (left <= 0) {
          setCount(0);
          return true;
        }
      } else {
        okSince = 0;
        setCount(0);
      }
      await sleep(DETECT_EVERY_MS);
    }
  };

  const run = useCallback(async () => {
    setPhase("starting");
    setHint("Starting the camera…");

    // 1) the lobby's camera (default camera, already open)
    const liveVideo = (st) => st && st.getVideoTracks().some((t) => t.readyState === "live");
    for (let waited = 0; waited < SHARED_STREAM_WAIT_MS && !liveVideo(sharedRef.current); waited += 250) {
      if (!aliveRef.current) return;
      await sleep(250);
    }
    if (liveVideo(sharedRef.current)) {
      streamRef.current = new MediaStream(sharedRef.current.getVideoTracks());
      ownStreamRef.current = false;
    } else {
      // 2) no lobby camera: open the default camera, no special settings
      try {
        streamRef.current = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        ownStreamRef.current = true;
      } catch {
        if (aliveRef.current) setPhase("no_camera");
        return;
      }
    }
    if (videoRef.current) {
      videoRef.current.srcObject = streamRef.current;
      videoRef.current.play().catch(() => {});
    }
    const video = await waitForVideo();
    if (!video) {
      if (aliveRef.current) setPhase("no_camera");
      stopCamera();
      return;
    }

    detectorRef.current = await loadDetector();
    const detector = detectorRef.current;

    for (let attempt = 0; aliveRef.current; attempt += 1) {
      setSelfie("");
      setIdImage("");

      // ---------------- STEP 1: face ----------------
      setPhase("face");
      const faceOk = await guidedCapture((timedOut, elapsed) => {
        if (elapsed >= FACE_GIVE_UP_MS) {
          return { ok: true, chips: ["Taking the photo"], hint: "Look at the camera." };
        }
        const faces = detectFaces(detector, video);
        if (faces === null) {
          // no detector: timed photo
          return { ok: true, chips: ["Look straight at the camera"], hint: "" };
        }
        const shown = faces.map(mirrorX);
        if (faces.length === 0) {
          return { ok: false, boxes: shown, chips: ["No face found"], hint: "Move into the oval and look at the camera." };
        }
        if (faces.length > 1) {
          return { ok: false, boxes: shown, chips: ["More than one face"], hint: "Only you should be in the picture." };
        }
        const f = faces[0];
        const cx = f.x + f.w / 2;
        if (f.w < 0.16) {
          return { ok: false, boxes: shown, chips: ["Face found ✓", "Too far"], hint: "Come a little closer to the camera." };
        }
        if (Math.abs(cx - 0.5) > 0.14 || !inside(f, OVAL)) {
          return { ok: false, boxes: shown, chips: ["Face found ✓", "Not centred"], hint: "Keep your face inside the oval." };
        }
        return { ok: true, boxes: shown, chips: ["Face found ✓", "Centred ✓", "Hold still"], hint: "" };
      });
      if (!faceOk) return;
      const selfieUrl = grab(video, SELFIE_MAX_WIDTH).toDataURL("image/jpeg", 0.9);
      setSelfie(selfieUrl);
      setFaceBoxes([]);

      // ---------------- STEP 2: get the card ready ----------------
      setPhase("id_ready");
      setChips([]);
      setHint("");
      for (let s = Math.ceil(ID_GET_READY_MS / 1000); s > 0; s -= 1) {
        if (!aliveRef.current) return;
        setCount(s);
        await sleep(1000);
      }
      setCount(0);

      // ---------------- STEP 2: ID card in the box ----------------
      setPhase("id");
      let prev = null;
      let blurryFor = 0;
      const idOk = await guidedCapture(
        (timedOut, elapsed) => {
          if (elapsed >= ID_GIVE_UP_MS) {
            return { ok: true, chips: ["Taking the photo"], hint: "Hold the card up to the camera." };
          }
          const grey = tinyGrey(video);
          const moving = frameDiff(grey, prev) > 6;
          prev = grey;
          const sharp = sharpness(grab(video, 640, CARD));
          const blurry = sharp < 40;
          blurryFor = blurry ? blurryFor + 1 : 0;

          const faces = detectFaces(detector, video);
          if (faces === null) {
            return {
              ok: (!moving || timedOut) && !blurry,
              chips: [moving ? "Hold still" : "Steady ✓", blurry ? "Too blurry" : "Sharp ✓"],
              hint: blurry ? "Hold the card closer and keep it still." : "",
            };
          }
          // the card photo = a SMALL face inside the card box: clearly
          // smaller than the candidate's own face, or (card held in front
          // of the face) one very small face
          const small = faces.filter((f) => f.w < 0.14 && inside(f, CARD));
          const largest = Math.max(0, ...faces.map((f) => f.w));
          const found = small.some((f) =>
            faces.length >= 2 ? f.w < 0.6 * largest : f.w < 0.1
          );
          const shown = faces.map(mirrorX);
          const chipsNow = [
            found ? "Card photo found ✓" : "Looking for the card photo…",
            moving ? "Hold still" : "Steady ✓",
            blurry ? "Too blurry" : "Sharp ✓",
          ];
          let hintNow = "";
          if (!found) hintNow = "Hold the card inside the box, PHOTO side facing the camera, close to the camera.";
          else if (moving) hintNow = "Keep the card still.";
          else if (blurry) hintNow = "Hold it a little further / steadier so it is sharp.";
          // after the fallback time a little hand shake is accepted
          const ok = (found || (timedOut && blurryFor === 0)) && (!moving || timedOut) && !blurry;
          return { ok, boxes: shown, chips: chipsNow, hint: hintNow };
        },
        { fallbackMs: ID_FALLBACK_MS },
      );
      if (!idOk) return;

      // sharpest of a few frames, cropped to the card box at full size
      let best = null;
      for (let i = 0; i < 4; i += 1) {
        const c = grab(video, 1600, CARD);
        const score = sharpness(c);
        if (!best || score > best.score) best = { url: c.toDataURL("image/jpeg", 0.92), score };
        await sleep(200);
      }
      setIdImage(best.url);
      setFaceBoxes([]);

      // ---------------- check ----------------
      setPhase("checking");
      setChips([]);
      setHint("");
      let result = null;
      try {
        const res = await api.post(
          `/hiring/interviews/${interviewId}/identity`,
          { id_image: best.url, selfie_image: selfieUrl },
          { timeout: 90000 },
        );
        result = res.data?.verification || null;
      } catch {
        result = null; // network / server problem: try again (the interview needs a passed check)
      }
      if (!aliveRef.current) return;
      if (result) setVerification(result);

      if (isPassed(result)) {
        setPhase("done");
        stopCamera();
        return;
      }
      if (!result) {
        setPhase("error");
        setHint("");
        stopCamera();
        return;
      }
      if (!result.can_retry) {
        setWaitS(result.retry_after_s || 0);
        setPhase("locked");
        setHint("");
        stopCamera();
        return;
      }

      // tell the candidate what to fix, then try again by itself
      setPhase("retry");
      setHint(FIX_HINT[result.status] || result.message || "Let's try once more.");
      await sleep(4000);
    }
  }, [interviewId, stopCamera]);

  // start by itself once we know the check is on and not done yet
  useEffect(() => {
    if (loading || !required || startedRef.current) return;
    startedRef.current = true;
    if (isPassed(verification)) {
      setPhase("done");
      return;
    }
    if (verification && verification.can_retry === false) {
      setWaitS(verification.retry_after_s || 0);
      setPhase("locked");
      return;
    }
    run();
  }, [loading, required, verification, run]);

  const tryAgain = () => {
    setSelfie("");
    setIdImage("");
    setHint("");
    run();
  };

  if (loading || !required) return null;

  const status = verification?.status;
  const showCamera = ["starting", "face", "id_ready", "id"].includes(phase);
  const step = phase === "face" || phase === "starting" ? 1 : 2;

  const title = {
    starting: "Starting the camera…",
    face: "Step 1 of 2 · Your live photo",
    id_ready: "Step 2 of 2 · Get your ID card ready",
    id: "Step 2 of 2 · Show your ID card",
  }[phase];

  const instruction = {
    face: "Look straight at the camera and keep your face inside the oval. The photo is taken automatically when your face is in place.",
    id_ready:
      "Take your photo ID (Aadhaar, PAN, passport, driving licence, voter ID or college / company ID). Next, hold it up to the camera with the PHOTO side facing the camera.",
    id: "Hold the card inside the box, close to the camera and still. The text looks reversed on your screen - that is normal, the photo will be correct.",
  }[phase];

  const box = step === 1 ? OVAL : CARD;

  return (
    <div className="p-6 rounded-3xl bg-white border border-slate-200 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">🪪 ID card verification</h4>
          <p className="text-xs text-slate-500 mt-1 max-w-2xl">
            Automatic: follow the instructions on the camera view - the photos are taken by themselves when you are in
            place. Your photos are shared only with the interviewer.
          </p>
        </div>
        <span
          className={`shrink-0 rounded-full text-white text-[11px] font-bold px-3 py-1 ${
            phase === "done" ? "bg-emerald-600" : ["locked", "error", "no_camera"].includes(phase) ? "bg-rose-600" : "bg-brand-600"
          }`}
        >
          {phase === "done" ? "Passed" : ["locked", "error", "no_camera"].includes(phase) ? "Not passed" : `Step ${step} of 2`}
        </span>
      </div>

      {/* ONE video element, always mounted, so the camera stream stays attached */}
      <div className={`space-y-3 ${showCamera ? "" : "hidden"}`}>
        {title ? <p className="text-base font-bold text-slate-900">{title}</p> : null}
        {instruction ? <p className="text-sm text-slate-700">{instruction}</p> : null}

        <div className="relative rounded-2xl overflow-hidden bg-black">
          <video ref={videoRef} playsInline muted className="w-full max-h-[420px] object-contain -scale-x-100" />

          {/* guide: oval for the face, card box for the ID */}
          <div className="pointer-events-none absolute inset-0">
            <div
              className={`absolute border-4 ${
                count > 0 ? "border-emerald-400" : "border-white/85"
              } shadow-[0_0_0_9999px_rgba(0,0,0,0.38)] ${step === 1 ? "rounded-[50%]" : "rounded-xl"}`}
              style={{
                left: `${box.x * 100}%`,
                top: `${box.y * 100}%`,
                width: `${box.w * 100}%`,
                height: `${box.h * 100}%`,
              }}
            />
            {faceBoxes.map((b, i) => (
              <div
                key={i}
                className="absolute border-2 border-sky-300/80 rounded"
                style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` }}
              />
            ))}
          </div>

          {phase === "id_ready" ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/55 text-white text-center px-6">
              <p className="text-3xl">🪪</p>
              <p className="text-lg font-bold mt-2">Get your ID card ready</p>
              <p className="text-sm opacity-90 mt-1">Photo side towards the camera</p>
            </div>
          ) : null}

          {count > 0 ? (
            <div className="absolute top-3 right-3 h-14 w-14 rounded-full bg-emerald-600 text-white text-2xl font-bold flex items-center justify-center shadow-lg">
              {count}
            </div>
          ) : null}

          {chips.length > 0 ? (
            <div className="absolute top-3 left-3 flex flex-wrap gap-1.5 max-w-[70%]">
              {chips.map((c) => (
                <span
                  key={c}
                  className={`px-2 py-1 rounded-full text-[11px] font-bold ${
                    c.includes("✓") ? "bg-emerald-600 text-white" : "bg-white/90 text-slate-800"
                  }`}
                >
                  {c}
                </span>
              ))}
            </div>
          ) : null}

          {hint ? (
            <div className="absolute bottom-0 inset-x-0 bg-black/65 px-4 py-2.5 text-center text-sm font-semibold text-white">
              {hint}
            </div>
          ) : null}
        </div>
      </div>

      {phase === "checking" || phase === "retry" ? (
        <p className="text-sm font-semibold text-slate-700 flex items-center gap-2">
          {phase === "checking" ? (
            <span className="w-4 h-4 rounded-full border-2 border-brand-200 border-t-brand-600 animate-spin" />
          ) : (
            "↻"
          )}
          {phase === "checking" ? "Checking your photos…" : hint}
        </p>
      ) : null}

      {phase === "no_camera" ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800" data-testid="id-no-camera">
          <p className="font-bold">Camera needed for the ID check.</p>
          <p className="mt-1">Allow the camera in the browser (camera icon in the address bar), close other apps that use it, then try again. The interview starts only after the ID check passes.</p>
          <button type="button" onClick={tryAgain} className="mt-2 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">Try again</button>
        </div>
      ) : null}

      {phase === "error" ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900" data-testid="id-error">
          <p className="font-bold">Your photos could not be checked (network problem).</p>
          <button type="button" onClick={tryAgain} className="mt-2 rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white">Try again</button>
        </div>
      ) : null}

      {phase === "locked" ? (
        <div className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800" data-testid="id-locked">
          <p className="font-bold">ID check not passed - the interview cannot start yet.</p>
          <p className="mt-1">
            {verification?.message ? `${verification.message} ` : ""}
            Use YOUR own photo ID with your face clearly visible, sit in good light, and keep only your face in the camera.
          </p>
          {waitS > 0 ? (
            <p className="mt-2 font-semibold">
              You can try again in {Math.floor(waitS / 60)}:{String(waitS % 60).padStart(2, "0")}. If it keeps failing, contact the interviewer.
            </p>
          ) : (
            <button type="button" onClick={tryAgain} className="mt-2 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white">Try again</button>
          )}
        </div>
      ) : null}

      {(selfie || idImage) && !showCamera ? (
        <div className="grid grid-cols-2 gap-3 max-w-md">
          {[
            ["Live photo", selfie],
            ["ID proof", idImage],
          ].map(([label, src]) =>
            src ? (
              <figure key={label} className="space-y-1">
                <img src={src} alt={label} className="w-full aspect-video object-cover rounded-xl border border-slate-200" />
                <figcaption className="text-[11px] text-center text-slate-500">{label}</figcaption>
              </figure>
            ) : null,
          )}
        </div>
      ) : null}

      {phase === "done" ? (
        <div
          className={`rounded-2xl border px-4 py-3 text-xs ${
            status === "verified"
              ? "bg-emerald-50 border-emerald-200 text-emerald-800"
              : "bg-slate-50 border-slate-200 text-slate-700"
          }`}
        >
          <p className="font-bold">
            {status === "verified" ? "Your ID is verified." : "Your face matches your ID."} Your interview starts
            automatically.
          </p>
        </div>
      ) : null}
    </div>
  );
}
