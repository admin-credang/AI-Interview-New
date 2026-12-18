// v107: FULL INTERVIEW VIDEO RECORDING (candidate side).
//
// * Records the SAME camera that AI monitoring / Live Guard use (a clone of
//   its video track) + the microphone when "recording_audio" is ON.
// * Starts by itself when the interview starts, stops when it ends.
// * One chunk every 10 s -> POST /hiring/sessions/:id/recording/chunk
//   (in order, with retries; a failed chunk stays queued and is retried).
// * Every 4 s asks the server for the interviewer's controls:
//   pause / resume the recording, or end the interview.
// * At the end -> POST /recording/finish, so the server can tell
//   "complete" from "incomplete" (missing chunks) or "interrupted".

import { useCallback, useEffect, useRef, useState } from "react";
import api from "../../api";

const CHUNK_MS = 10000;
const CONTROL_EVERY_MS = 4000;
const FINISH_WAIT_MS = 20000;

function pickMime(withAudio) {
  if (typeof MediaRecorder === "undefined") return "";
  const list = withAudio
    ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm", "video/mp4"]
    : ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm", "video/mp4"];
  return list.find((m) => MediaRecorder.isTypeSupported?.(m)) || "";
}

function liveVideoTrack(stream) {
  const t = stream?.getVideoTracks?.()[0];
  return t && t.readyState === "live" ? t : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o
 * @param {boolean} o.enabled      policy.recording
 * @param {boolean} o.audio        policy.recordingAudio
 * @param {string}  o.sessionId
 * @param {boolean} o.active       the interview has started and is running
 * @param {boolean} o.ended        completed / terminated
 * @param {() => MediaStream|null} o.getCameraStream  monitoring camera
 * @param {() => void} o.onEndedByInterviewer
 */
export default function useInterviewRecording({
  enabled,
  audio,
  sessionId,
  active,
  ended,
  getCameraStream,
  onEndedByInterviewer,
}) {
  const [state, setState] = useState("off"); // off | starting | recording | paused | finishing | done | error
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState("");
  const [pendingUploads, setPendingUploads] = useState(0);

  const recRef = useRef(null);
  const tracksRef = useRef([]); // tracks WE own (clone + mic)
  const segmentRef = useRef(null);
  const seqRef = useRef(0);
  const queueRef = useRef([]);
  const pumpingRef = useRef(false);
  const startingRef = useRef(false);
  const stoppedRef = useRef(false);
  const offRef = useRef(false);
  const tickRef = useRef(null);
  const pausedByHrRef = useRef(false);
  const sessionRef = useRef(sessionId);
  const cbRef = useRef({ getCameraStream, onEndedByInterviewer });
  const mimeRef = useRef("");
  const audioRef = useRef(false);
  const lastUploadErrorRef = useRef("");

  sessionRef.current = sessionId;
  cbRef.current = { getCameraStream, onEndedByInterviewer };

  // v108: tell the server what the recorder is doing (explains a missing video)
  const reportStatus = useCallback((state, detail = "") => {
    const sid = sessionRef.current;
    if (!sid) return;
    api
      .post(`/hiring/sessions/${sid}/recording/status`, { state, detail: String(detail).slice(0, 200) })
      .catch(() => {});
    if (state === "failed" || state === "unsupported" || state === "upload_failed") {
      console.warn("[recording]", state, detail);
    } else {
      console.info("[recording]", state, detail);
    }
  }, []);

  const mark = useCallback((action) => {
    const sid = sessionRef.current;
    if (!sid || !segmentRef.current) return;
    api
      .post(`/hiring/sessions/${sid}/recording/mark`, { segment: segmentRef.current, action })
      .catch(() => {});
  }, []);

  const applyControl = useCallback(
    (data) => {
      if (!data) return;
      // v116: only the interviewer's End button shows "the interviewer has ended
      // this interview". 'completed' (AI questions done -> coding round) is not that.
      const byInterviewer =
        data.ended_by_interviewer === true ||
        (data.ended_by_interviewer === undefined && data.status === "terminated" && data.ended);
      if (byInterviewer) {
        cbRef.current.onEndedByInterviewer?.();
        return;
      }
      if (data.ended) return;
      const rec = recRef.current;
      const wantPause = Boolean(data.recording_paused);
      pausedByHrRef.current = wantPause;
      if (!rec) return;
      if (wantPause && rec.state === "recording") {
        try {
          rec.requestData?.(); // flush what we have before pausing
          rec.pause();
          setState("paused");
          mark("paused");
        } catch {
          /* ignore */
        }
      } else if (!wantPause && rec.state === "paused") {
        try {
          rec.resume();
          setState("recording");
          mark("resumed");
        } catch {
          /* ignore */
        }
      }
    },
    [mark],
  );

  const pump = useCallback(async () => {
    if (pumpingRef.current) return;
    pumpingRef.current = true;
    try {
      while (queueRef.current.length) {
        const sid = sessionRef.current;
        const item = queueRef.current[0];
        if (!sid || offRef.current) break;
        let ok = false;
        for (let attempt = 0; attempt < 3 && !ok; attempt += 1) {
          try {
            const params = new URLSearchParams({
              segment: segmentRef.current,
              seq: String(item.seq),
              audio: audioRef.current ? "true" : "false",
              mime: mimeRef.current || "video/webm",
            });
            const res = await api.post(
              `/hiring/sessions/${sid}/recording/chunk?${params}`,
              item.blob,
              { headers: { "Content-Type": "application/octet-stream" }, timeout: 60000 },
            );
            ok = true;
            if (res?.data?.enabled === false) {
              offRef.current = true; // switched off on the server
            } else {
              applyControl(res?.data);
            }
          } catch (err) {
            if (err?.response?.status === 413 || err?.response?.status === 422) {
              ok = true; // this chunk can never be stored; skip it
            } else if (err?.response?.status === 404 || err?.response?.status === 405) {
              // v108: the backend has no recording API (old app folder)
              offRef.current = true;
              queueRef.current = [];
              setPendingUploads(0);
              setState("error");
              setError("The server cannot save the video (update the backend).");
              console.warn("[recording] /recording/chunk not found - the backend is an older version.");
              return;
            } else {
              lastUploadErrorRef.current = err?.response
                ? `HTTP ${err.response.status} ${String(err.response.data?.detail || "").slice(0, 120)}`
                : `no response from the server (${err?.code || err?.message || "network"})`;
              await sleep(1500 * (attempt + 1));
            }
          }
        }
        if (!ok) {
          reportStatus("upload_failed", lastUploadErrorRef.current || "network error");
          break; // network down: keep it queued, retry later
        }
        queueRef.current.shift();
        setPendingUploads(queueRef.current.length);
      }
    } finally {
      pumpingRef.current = false;
    }
  }, [applyControl, reportStatus]);

  const releaseTracks = () => {
    tracksRef.current.forEach((t) => {
      try {
        t.stop();
      } catch {
        /* ignore */
      }
    });
    tracksRef.current = [];
  };

  const start = useCallback(async () => {
    if (startingRef.current || recRef.current || stoppedRef.current) return;
    if (typeof MediaRecorder === "undefined") {
      setState("error");
      setError("This browser cannot record video.");
      reportStatus("unsupported", `no MediaRecorder in ${navigator.userAgent.slice(0, 120)}`);
      return;
    }
    reportStatus("ready", cbRef.current.getCameraStream?.() ? "monitoring camera available" : "no monitoring camera yet");
    startingRef.current = true;
    setState("starting");
    try {
      // 1) the monitoring camera (same capture source) - wait a little for it
      let cam = null;
      for (let i = 0; i < 6 && !cam; i += 1) {
        cam = liveVideoTrack(cbRef.current.getCameraStream?.());
        if (!cam) await sleep(1000);
      }
      let video;
      if (cam) {
        video = cam.clone(); // own copy: camera restarts do not cut the video
      } else {
        const own = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24, max: 30 } },
          audio: false,
        });
        video = own.getVideoTracks()[0];
      }
      const tracks = [video];

      // 2) microphone
      let withAudio = false;
      if (audio) {
        try {
          const mic = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
            video: false,
          });
          const a = mic.getAudioTracks()[0];
          if (a) {
            tracks.push(a);
            withAudio = true;
          }
        } catch {
          /* no mic for the video: video only */
        }
      }
      tracksRef.current = tracks;
      if (stoppedRef.current) {
        releaseTracks();
        return;
      }

      const mime = pickMime(withAudio);
      mimeRef.current = mime || "video/webm";
      audioRef.current = withAudio;
      const rec = new MediaRecorder(new MediaStream(tracks), {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 400000,
        audioBitsPerSecond: 48000,
      });
      segmentRef.current = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
      seqRef.current = 0;

      rec.ondataavailable = (e) => {
        if (!e.data || !e.data.size) return;
        queueRef.current.push({ seq: seqRef.current, blob: e.data });
        seqRef.current += 1;
        setPendingUploads(queueRef.current.length);
        void pump();
      };
      video.addEventListener("ended", () => mark("camera_lost"));

      recRef.current = rec;
      rec.start(CHUNK_MS);
      reportStatus("started", `${mimeRef.current}${withAudio ? ", with microphone" : ", video only"}${cam ? ", monitoring camera" : ", own camera"}`);
      setState("recording");
      setError("");
      if (pausedByHrRef.current) applyControl({ recording_paused: true });
    } catch (err) {
      releaseTracks();
      reportStatus("failed", `${err?.name || "Error"}: ${err?.message || "could not start"}`);
      setState("error");
      setError(
        err?.name === "NotAllowedError"
          ? "Camera permission is needed to record the interview."
          : "The interview recording could not start.",
      );
    } finally {
      startingRef.current = false;
    }
  }, [audio, applyControl, mark, pump, reportStatus]);

  const stop = useCallback(
    async (reason = "interview ended") => {
      if (stoppedRef.current) return;
      stoppedRef.current = true;
      const rec = recRef.current;
      recRef.current = null;
      if (!rec) {
        releaseTracks();
        return;
      }
      setState("finishing");
      await new Promise((resolve) => {
        rec.addEventListener("stop", () => resolve(), { once: true });
        try {
          rec.stop();
        } catch {
          resolve();
        }
        setTimeout(resolve, 3000);
      });
      releaseTracks();
      const until = Date.now() + FINISH_WAIT_MS;
      while (queueRef.current.length && Date.now() < until) {
        await pump();
        if (queueRef.current.length) await sleep(1000);
      }
      const sid = sessionRef.current;
      if (sid && segmentRef.current) {
        try {
          await api.post(`/hiring/sessions/${sid}/recording/finish`, {
            segment: segmentRef.current,
            last_seq: seqRef.current - 1,
            reason,
          });
        } catch {
          /* the server shows it as interrupted / incomplete */
        }
      }
      setState("done");
    },
    [pump],
  );

  // start / stop with the interview
  useEffect(() => {
    if (!enabled || !sessionId) return;
    if (active && !ended) void start();
    if (ended) void stop("interview ended");
  }, [enabled, sessionId, active, ended, start, stop]);

  // interviewer controls (pause / resume / end)
  useEffect(() => {
    if (!sessionId || !active || ended) return undefined;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api.get(`/hiring/sessions/${sessionId}/control`, { timeout: 8000 });
        if (!cancelled) applyControl(res?.data);
      } catch {
        /* next time */
      }
    };
    void poll();
    const id = setInterval(poll, CONTROL_EVERY_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [sessionId, active, ended, applyControl]);

  // queued chunks after a network drop
  useEffect(() => {
    if (!enabled) return undefined;
    const id = setInterval(() => {
      if (queueRef.current.length) void pump();
    }, CHUNK_MS);
    return () => clearInterval(id);
  }, [enabled, pump]);

  // REC timer
  useEffect(() => {
    if (state !== "recording") return undefined;
    tickRef.current = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(tickRef.current);
  }, [state]);

  // page left: stop (StrictMode-safe: deferred)
  const pendingRef = useRef(null);
  useEffect(() => {
    if (pendingRef.current) {
      clearTimeout(pendingRef.current);
      pendingRef.current = null;
    }
    return () => {
      pendingRef.current = setTimeout(() => void stop("page closed"), 0);
    };
  }, [stop]);

  return { state, seconds, error, pendingUploads, pausedByInterviewer: state === "paused" };
}

export function formatRecTime(total) {
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
