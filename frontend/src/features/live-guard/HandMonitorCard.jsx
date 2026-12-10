import { useCallback, useEffect, useRef, useState } from "react";

import api from "../../services/api";
import { frameStream, hookFrameMedia, hookFrameReport } from "./guardBridge";
import { createHandGuard, HAND_EVENT_TEXT } from "./handGuard";

/*
 * ============================================================
 * LIVE GUARD - HAND, FINGER AND ARM MONITORING CARD
 * ============================================================
 * Sits on the Live Guard page next to the guard console. While the
 * console runs an interview (window.__lgRunning inside the frame) it
 * follows the candidate's hands on the shared meeting video:
 *
 *   - live status: left / right hand, finger tracking, movement,
 *     monitoring quality
 *   - alerts with a proof photo: hand at the face, repeated movement,
 *     hands going below the camera, typing-like fingers, arm moving
 *     while the hand is hidden
 *   - "Check framing" (5 s): face, shoulders and hands in the picture
 *   - when the interview ends: the hand section PDF downloads and is
 *     added to the end of the saved Live Guard report
 *
 * Hands not visible are never an alert. Everything runs in this
 * browser; it never stops or changes the guard console itself.
 * ============================================================
 */

const STORE_KEY = "lg_hand_monitor_on";
const PHOTO_WIDTH = 480;
// v85: hand / arm movement detection is switched OFF for now (handGuard DEFAULTS.handsOff)
const HANDS_OFF = true;
const MAX_PHOTOS = 24; // v82: max 4 photos per alert kind, so YOLO / phone photos are not crowded out by arm photos
const MAX_PER_KIND = 4;
const kindCount = (list, type) => list.filter((p) => p.type === type).length;
const REPORT_WAIT_MS = 20000; // console report gets the pages; else the server

// a hidden <video> on this page showing the console's own stream
function videoFor(stream) {
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.srcObject = new MediaStream(stream.getVideoTracks());
  v.play().catch(() => {});
  v.__lgStream = stream;
  return v;
}

function readOn() {
  try {
    return localStorage.getItem(STORE_KEY) !== "0";
  } catch {
    return true;
  }
}

// the meeting picture inside the guard console: the largest playing
// <video>, preferring a shared tab / screen
function findMeetingVideo(frame) {
  let doc;
  try {
    doc = frame?.contentDocument;
  } catch {
    return null;
  }
  if (!doc) return null;
  const videos = [...doc.querySelectorAll("video")].filter((v) => v.readyState >= 2 && v.videoWidth > 0);
  if (!videos.length) return null;
  const score = (v) => {
    let shared = 0;
    try {
      const track = v.srcObject?.getVideoTracks?.()[0];
      if (track?.getSettings?.().displaySurface) shared = 1;
    } catch {
      shared = 0;
    }
    return shared * 1e9 + v.videoWidth * v.videoHeight;
  };
  return videos.sort((a, b) => score(b) - score(a))[0];
}

// proof photo: zoomed on the candidate (same box the hand monitor uses),
// so the photo shows the person, not the whole meeting / desktop
function photoOf(video, zoom) {
  try {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const z = zoom && zoom.w > 0 && zoom.h > 0 ? zoom : { x: 0, y: 0, w: 1, h: 1 };
    const sx = z.x * vw;
    const sy = z.y * vh;
    const sw = z.w * vw;
    const sh = z.h * vh;
    const scale = PHOTO_WIDTH / sw;
    const c = document.createElement("canvas");
    c.width = Math.round(sw * scale);
    c.height = Math.round(sh * scale);
    c.getContext("2d").drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.75);
  } catch {
    return null;
  }
}

const mmss = (t) => `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;

function tone(v) {
  if (/Visible|Active|Good|Normal|still/i.test(v || "")) return "text-emerald-700";
  if (/Partial|Arm only|Waiting/i.test(v || "")) return "text-amber-700";
  if (/Typing|Repeated|near face|Low/i.test(v || "")) return "text-rose-700";
  return "text-slate-500";
}

export default function HandMonitorCard({ frameRef }) {
  const [on, setOn] = useState(readOn);
  // idle | waiting | loading | running | sending | done | error
  const [phase, setPhase] = useState("idle");
  const [status, setStatus] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [note, setNote] = useState("");
  const [calib, setCalib] = useState(null);
  const [pdfUrl, setPdfUrl] = useState("");

  const [open, setOpen] = useState(false);
  const [showView, setShowView] = useState(true);
  const viewRef = useRef(null);
  const [phoneCount, setPhoneCount] = useState(0);

  const guardRef = useRef(null);
  const videoRef = useRef(null);
  const photosRef = useRef([]);
  const busyRef = useRef(false);
  const lastSummaryRef = useRef(null);
  const runStartRef = useRef(null); // wall clock when the console started the interview
  const inReportRef = useRef(false);
  const fallbackTimer = useRef(null);

  const toggle = () => {
    const next = !on;
    setOn(next);
    try {
      localStorage.setItem(STORE_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
  };

  const stopGuard = useCallback(() => {
    try {
      guardRef.current?.close();
    } catch {
      /* ignore */
    }
    guardRef.current = null;
    videoRef.current = null;
  }, []);

  useEffect(() => () => stopGuard(), [stopGuard]);

  const startGuard = useCallback(async (video) => {
    busyRef.current = true;
    setPhase("loading");
    setAlerts([]);
    setPdfUrl("");
    setNote("");
    setPhoneCount(0);
    photosRef.current = [];
    lastSummaryRef.current = null;
    inReportRef.current = false;
    clearTimeout(fallbackTimer.current);
    try {
      const vision = await import("@mediapipe/tasks-vision");
      const guard = await createHandGuard({
        video,
        vision,
        // the candidate's shared screen (found by the console) is never the candidate's camera
        getExclude: () => {
          try {
            return frameRef.current?.contentWindow?.__lgShareBox || null;
          } catch {
            return null;
          }
        },
        onStatus: setStatus,
        onEvent: (type, info) => {
          setAlerts((list) => [{ type, ...info }, ...list].slice(0, 30));
          if (type === "phone_use_suspected" || type === "yolo_phone") setPhoneCount((n) => n + 1);
          // YOLO alerts bring their own photo (boxes drawn by the server)
          if (!type.startsWith("yolo_") && photosRef.current.length < MAX_PHOTOS && kindCount(photosRef.current, type) < MAX_PER_KIND) {
            const image = photoOf(video, guardRef.current?.last()?.zoom);
            if (image) photosRef.current.push({ type, t: info.t, image });
          }
        },
      });
      guardRef.current = guard;
      videoRef.current = video;
      guard.start();
      setPhase("running");
    } catch (err) {
      console.warn("Hand monitoring could not start:", err);
      setNote("Hand monitoring could not start in this browser (models not loaded). The guard console keeps working.");
      setPhase("error");
    } finally {
      busyRef.current = false;
    }
  }, []);

  // server copy: only when the console's own PDF did not get the pages
  const sendToServer = useCallback(async () => {
    const summary = lastSummaryRef.current;
    if (!summary || inReportRef.current) return;
    setPhase("sending");
    try {
      const res = await api.post(
        "/live-guard/hand-report",
        { summary, photos: photosRef.current, title: "Live Interview Guard" },
        { responseType: "blob", timeout: 60000 },
      );
      setPdfUrl(URL.createObjectURL(res.data));
      const who = res.headers?.["x-attached-to"];
      setNote(
        who
          ? `Hand / phone section added to the saved Live Guard report (${who}).`
          : "Hand / phone section saved - it is added to the Live Guard report as soon as that report is saved.",
      );
      setPhase("done");
    } catch (err) {
      console.warn("Hand report upload failed:", err);
      setNote("Could not save the hand section (server not reachable). The guard console report is not affected.");
      setPhase("error");
    }
  }, []);

  const finish = useCallback(() => {
    const guard = guardRef.current;
    if (!guard) return;
    const summary = guard.summary();
    stopGuard();
    if (!summary.observed_s) {
      setPhase("idle");
      return;
    }
    lastSummaryRef.current = summary;
    setPhase("done");
    if (inReportRef.current) {
      setNote("Hand / phone section added to the guard console's report.");
      return;
    }
    setNote("Interview ended - the hand / phone section is added when the console builds its report.");
    clearTimeout(fallbackTimer.current);
    fallbackTimer.current = setTimeout(sendToServer, REPORT_WAIT_MS);
  }, [stopGuard, sendToServer]);

  useEffect(() => () => clearTimeout(fallbackTimer.current), []);

  // ---- YOLO object & person check (server, from AI_CHEATING_DETECTION) ----
  // every 2 s the candidate's zoomed picture goes to the server: phone, extra
  // person, book / second laptop / second screen. Alerts join the hand alerts
  // (same timeline, same report page, same HIGH level) with the server photo.
  const [yolo, setYolo] = useState("");
  useEffect(() => {
    if (phase !== "running") return undefined;
    let stop = false;
    let busy = false;
    const run = `r${Date.now()}`;
    const canvas = document.createElement("canvas");
    const KIND = { phone_detected: "yolo_phone", multiple_faces: "yolo_extra_person", object_detected: "yolo_object" };
    const tick = async () => {
      const video = videoRef.current;
      const guard = guardRef.current;
      if (stop || busy || !video || !guard || !video.videoWidth) return;
      busy = true;
      try {
        const zoom = guard.last()?.zoom;
        const z = zoom && zoom.w > 0 && zoom.h > 0 ? zoom : { x: 0, y: 0, w: 1, h: 1 };
        const sw = z.w * video.videoWidth;
        const sh = z.h * video.videoHeight;
        const scale = Math.min(1, 640 / sw);
        canvas.width = Math.round(sw * scale);
        canvas.height = Math.round(sh * scale);
        canvas.getContext("2d").drawImage(video, z.x * video.videoWidth, z.y * video.videoHeight, sw, sh, 0, 0, canvas.width, canvas.height);
        const look = guard.status?.()?.phone === "Head down" ? "down" : "forward";
        const res = await api.post(
          "/live-guard/object-check",
          // without the zoom the picture is the whole meeting (other tiles): do not count persons then
          { image: canvas.toDataURL("image/jpeg", 0.72), look, run, count_persons: !!zoom },
          { timeout: 15000 },
        );
        const d = res.data || {};
        if (stop) return;
        if (!d.enabled) {
          stop = true;
          setYolo("not installed on the server");
          return;
        }
        for (const a of d.alerts || []) {
          const type = KIND[a.type] || "yolo_object";
          guardRef.current?.external(type, `${a.message} (${Number(a.conf || 0).toFixed(2)})`);
          if (a.image && photosRef.current.length < MAX_PHOTOS && kindCount(photosRef.current, type) < MAX_PER_KIND) {
            const tl = guardRef.current?.summary?.()?.timeline || [];
            photosRef.current.push({ type, t: tl.length ? tl[tl.length - 1].t : 0, image: a.image });
          }
        }
        const names = [...new Set((d.objects || []).map((o) => o.name).filter((n) => n !== "cell phone"))];
        setYolo(
          d.alerts?.length
            ? d.alerts.map((a) => a.message).join(" / ")
            : d.phones
            ? "phone in view"
            : zoom && d.persons > 1
            ? `${d.persons} persons`
            : names.length
            ? names.join(", ")
            : "clear",
        );
      } catch {
        /* server busy: next time */
      } finally {
        busy = false;
      }
    };
    setYolo("starting…");
    const id = window.setInterval(tick, 2000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [phase]);

  // follow the guard console: start with the interview, finish with it
  useEffect(() => {
    if (!on) {
      stopGuard();
      setPhase("idle");
      return undefined;
    }
    const tick = () => {
      // reach into the console: its streams and its PDF report
      hookFrameMedia(frameRef.current);
      hookFrameReport(
        frameRef.current,
        () => {
          const raw = guardRef.current?.summary() || lastSummaryRef.current;
          if (!raw) return null;
          // hand times count from the first analysed frame; the console's
          // report counts from its own start -> shift onto its clock
          const shift =
            runStartRef.current && raw.started_wall_ms
              ? Math.max(0, Math.round((raw.started_wall_ms - runStartRef.current) / 1000))
              : 0;
          const summary = {
            ...raw,
            timeline: (raw.timeline || []).map((e) => ({ ...e, t: e.t + shift })),
          };
          const photos = photosRef.current.map((p) => ({ ...p, t: p.t + shift }));
          return { summary, photos };
        },
        () => {
          inReportRef.current = true;
          clearTimeout(fallbackTimer.current);
          setNote("Hand / phone section added to the guard console's report.");
        },
      );
      // v82: give the console the hand / arm / YOLO alerts with their wall-clock time, so its per-question AI risk can use them
      try {
        const sum = guardRef.current?.summary() || lastSummaryRef.current;
        const win = frameRef.current?.contentWindow;
        if (win && sum?.started_wall_ms) {
          win.__lgHandEvents = (sum.timeline || []).map((e) => ({ type: e.type, at: sum.started_wall_ms + e.t * 1000, detail: e.detail }));
        }
      } catch {
        /* other origin / not ready */
      }
      if (busyRef.current) return;
      let running = false;
      try {
        running = !!frameRef.current?.contentWindow?.__lgRunning;
      } catch {
        running = false;
      }
      const guard = guardRef.current;
      if (running && !runStartRef.current) runStartRef.current = Date.now();
      if (!running && !guard) runStartRef.current = null;
      if (running) {
        // the console's own stream (shared meeting tab / camera) first
        const stream = frameStream(frameRef.current);
        let video = null;
        if (stream) {
          video = videoRef.current?.__lgStream === stream ? videoRef.current : videoFor(stream);
        } else {
          video = findMeetingVideo(frameRef.current);
        }
        if (!video) {
          if (!guard) setPhase("waiting");
          return;
        }
        if (!guard) startGuard(video);
        else if (video !== videoRef.current) {
          // the console switched to another picture: follow it
          stopGuard();
          startGuard(video);
        }
      } else if (guard) {
        finish();
      }
    };
    const id = window.setInterval(tick, 1000);
    tick();
    return () => window.clearInterval(id);
  }, [on, frameRef, startGuard, stopGuard, finish]);

  // ---- candidate view: the meeting picture zoomed on the candidate (the
  // same box the hand monitor uses), with the tracked shoulders / arms /
  // hands drawn on it - so the interviewer sees exactly what is followed
  useEffect(() => {
    if (!showView || phase !== "running") return undefined;
    let raf = 0;
    let last = 0;
    const LINKS = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [0, 17], [17, 18], [18, 19], [19, 20]];
    const draw = (t) => {
      raf = requestAnimationFrame(draw);
      if (t - last < 100) return; // 10 pictures a second is enough
      last = t;
      const c = viewRef.current;
      const v = videoRef.current;
      if (!c || !v || !v.videoWidth) return;
      const info = guardRef.current?.last?.() || {};
      const z = info.zoom || { x: 0, y: 0, w: 1, h: 1 };
      const W = c.clientWidth || 480;
      const H = Math.round((W * 3) / 4);
      if (c.width !== W) c.width = W;
      if (c.height !== H) c.height = H;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#0b1020";
      ctx.fillRect(0, 0, W, H);
      // fit the zoom box into the 4:3 view
      const sw = z.w * v.videoWidth;
      const sh = z.h * v.videoHeight;
      const k = Math.min(W / sw, H / sh);
      const dw = sw * k;
      const dh = sh * k;
      const ox = (W - dw) / 2;
      const oy = (H - dh) / 2;
      ctx.drawImage(v, z.x * v.videoWidth, z.y * v.videoHeight, sw, sh, ox, oy, dw, dh);
      const P = (p) => [ox + p.x * dw, oy + p.y * dh]; // landmarks are in the zoom picture
      const pose = info.pose?.landmarks?.[0];
      if (pose) {
        ctx.lineWidth = 4;
        ctx.strokeStyle = "rgba(163,230,53,0.9)";
        for (const [a, b] of [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16]]) {
          if ((pose[a]?.visibility ?? 0) < 0.35 || (pose[b]?.visibility ?? 0) < 0.35) continue;
          ctx.beginPath();
          ctx.moveTo(...P(pose[a]));
          ctx.lineTo(...P(pose[b]));
          ctx.stroke();
        }
      }
      for (const pts of info.hands?.landmarks || []) {
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = "rgba(34,211,238,0.95)";
        for (const [a, b] of LINKS) {
          ctx.beginPath();
          ctx.moveTo(...P(pts[a]));
          ctx.lineTo(...P(pts[b]));
          ctx.stroke();
        }
      }
      // corner label
      ctx.fillStyle = "rgba(15,23,42,0.7)";
      ctx.fillRect(8, 8, 150, 22);
      ctx.fillStyle = "#fff";
      ctx.font = "bold 12px system-ui, sans-serif";
      ctx.fillText(info.zoom ? "Candidate (auto zoom)" : "Meeting picture", 14, 23);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [showView, phase]);

  const checkFraming = async () => {
    const guard = guardRef.current;
    if (!guard) return;
    setCalib({ busy: true });
    const r = await guard.calibrate(5);
    setCalib(r);
  };

  const phoneText = phoneCount
    ? `Suspected ${phoneCount}x`
    : status?.phone === "Head down"
    ? "Head down"
    : status
    ? "No sign"
    : "-";

  const chips = [
    ["Left hand", status?.left || "-"],
    ["Right hand", status?.right || "-"],
    ["Fingers", status?.fingerTracking || "-"],
    ["Movement", status?.movement || "-"],
    ["Quality", status?.quality || "-"],
  ];

  const phaseText = {
    idle: on ? "starts with the interview" : "off",
    waiting: "waiting for the meeting picture…",
    loading: "loading pose models…",
    running: "live",
    sending: "saving…",
    done: "interview ended",
    error: "not available",
  }[phase];

  // one strip inside the guard console (not a separate card)
  return (
    <div className="border-b border-slate-200/80 bg-white/90 px-4 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-bold text-navy-900">
          <span aria-hidden="true">🔍</span> Candidate view, phone &amp; objects
          {phase === "running" ? (
            <span className="lgp-blink h-1.5 w-1.5 rounded-full bg-emerald-500" />
          ) : null}
          <span className="font-normal text-slate-400">· {phaseText}</span>
        </span>

        <span
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-bold ring-1 ${
            phoneCount
              ? "bg-rose-50 text-rose-700 ring-rose-200"
              : status?.phone === "Head down"
              ? "bg-amber-50 text-amber-700 ring-amber-200"
              : "bg-slate-50 text-slate-600 ring-slate-200"
          }`}
        >
          📱 Mobile phone use: {phaseText === "off" ? "-" : phoneText}
        </span>

        {phase === "running" && yolo ? (
          <span
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-bold ring-1 ${
              /Phone|phone|person|Book|laptop|screen/.test(yolo) && yolo !== "clear"
                ? "bg-rose-50 text-rose-700 ring-rose-200"
                : "bg-slate-50 text-slate-600 ring-slate-200"
            }`}
            title="YOLOv8 object & person check on the server (phone, extra person, book, second laptop / screen)"
          >
            🔍 Objects (YOLO): {yolo}
          </span>
        ) : null}

        {on && !HANDS_OFF
          ? chips.map(([k, v]) => (
              <span key={k} className="inline-flex items-center gap-1 rounded-full bg-slate-50 px-2.5 py-0.5 ring-1 ring-slate-200">
                <span className="text-slate-500">{k}</span>
                <span className={`font-bold ${tone(v)}`}>{v}</span>
              </span>
            ))
          : null}

        <span className="ml-auto flex items-center gap-2">
          {phase === "running" ? (
            <button type="button" data-plain onClick={checkFraming} disabled={calib?.busy} className="ui-btn-ghost rounded-lg px-2.5 py-1 text-[11px] font-semibold">
              {calib?.busy ? "Checking…" : "Check framing"}
            </button>
          ) : null}
          {phase === "running" ? (
            <button type="button" data-plain onClick={() => setShowView((v) => !v)} className="ui-btn-ghost rounded-lg px-2.5 py-1 text-[11px] font-semibold">
              {showView ? "Hide view" : "Candidate view"}
            </button>
          ) : null}
          <button type="button" data-plain onClick={() => setOpen((v) => !v)} className="ui-btn-ghost rounded-lg px-2.5 py-1 text-[11px] font-semibold">
            Alerts ({alerts.length}) {open ? "▲" : "▼"}
          </button>
          <label className="inline-flex cursor-pointer items-center gap-1.5 font-semibold text-slate-600">
            <input type="checkbox" checked={on} onChange={toggle} className="h-3.5 w-3.5 accent-indigo-600" />
            On
          </label>
        </span>
      </div>

      {showView && phase === "running" ? (
        <div className="mt-2 flex flex-wrap items-start gap-3">
          <canvas ref={viewRef} className="aspect-[4/3] w-full max-w-[520px] rounded-xl bg-slate-900 shadow-inner" />
          <p className="max-w-xs text-[11px] leading-relaxed text-slate-500">
            The candidate, zoomed from the shared meeting. <span className="font-semibold text-lime-600">Green</span> = shoulders /
            arms followed, <span className="font-semibold text-cyan-600">blue</span> = hands. For the best result the candidate sits so
            the upper body and both arms are in their camera.
          </p>
        </div>
      ) : null}

      {open ? (
        <div className="mt-2 rounded-xl bg-slate-50 px-3 py-2">
          {alerts.length ? (
            <ul className="max-h-36 space-y-0.5 overflow-auto">
              {alerts.map((a, i) => (
                <li key={`${a.t}-${i}`} className="flex gap-2">
                  <span className="font-mono text-slate-400">{mmss(a.t)}</span>
                  <span className={`font-semibold ${a.type === "phone_use_suspected" ? "text-rose-700" : "text-amber-700"}`}>
                    {HAND_EVENT_TEXT[a.type] || a.type}
                  </span>
                  {a.detail ? <span className="text-slate-500">({a.detail})</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-slate-500">No hand / phone alerts yet.</p>
          )}
          <p className="mt-1 text-[10px] text-slate-400">
            Clues to check, never proof. Hands out of view only lower the quality. The section is added at the end of the console's PDF report.
          </p>
        </div>
      ) : null}

      {calib && !calib.busy ? (
        <p className={`mt-2 rounded-lg px-3 py-1.5 ${calib.ok ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-800"}`}>
          <b>{calib.ok ? "Framing is good." : "Ask the candidate to adjust:"}</b> {calib.tips.join(" ")}
        </p>
      ) : null}

      {note ? (
        <p className="mt-1.5 text-slate-600">
          {note}
          {pdfUrl ? (
            <a href={pdfUrl} download="Hand_Monitoring_Report.pdf" className="ml-2 font-bold text-indigo-600 underline">
              Download
            </a>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}
