// v104/v105: Screen sharing check for the AI interview.
//
// When the interviewer's "Screen sharing check (AI)" switch is ON, the
// candidate shares the ENTIRE screen in the LOBBY (ScreenShareStep) and the
// interview page re-uses that stream (screenShareStore). If sharing stops or
// the page was refreshed, the interview page asks again (ScreenShareGate).
// Every ~12 s one screenshot goes to /hiring/sessions/:id/screen-check, where
// an AI vision model looks for ChatGPT / search / notes / chat apps / ready
// code / remote tools. Findings + max 2 screenshots go to the report.
// The candidate never sees the verdict.
//
// Events sent to /monitoring-event: screen_share_started, screen_share_stopped,
// screen_share_denied, screen_not_entire, extra_monitor.

import { useCallback, useEffect, useRef, useState } from "react";
import api from "../../api";
import {
  getScreenStream,
  requestEntireScreen,
  screenShareSupported,
  stopScreenShare,
  subscribe,
} from "./screenShareStore";

export { screenShareSupported };

const CHECK_EVERY_MS = 12000;
const FIRST_CHECK_MS = 4000;
const MAX_WIDTH = 1280;

/**
 * @param {object} opts
 * @param {boolean} opts.required   policy.screen (interviewer switch)
 * @param {string}  opts.sessionId
 * @param {boolean} opts.stopped    interview finished / ended -> stop sharing
 * @param {() => number|null} opts.getQuestion current question number
 */
export default function useScreenShare({ required, sessionId, stopped, getQuestion }) {
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [everShared, setEverShared] = useState(false);

  const streamRef = useRef(null);
  const videoRef = useRef(null);
  const timerRef = useRef(null);
  const firstTimerRef = useRef(null);
  const busyRef = useRef(false);
  const offRef = useRef(false); // server said: check is off / not configured
  const pendingEventsRef = useRef([]);
  const sessionRef = useRef(sessionId);
  const getQuestionRef = useRef(getQuestion);
  const stoppingRef = useRef(false);
  const extraMonitorSentRef = useRef(false);
  const requiredRef = useRef(required);

  sessionRef.current = sessionId;
  getQuestionRef.current = getQuestion;
  requiredRef.current = required;

  const sendEvent = useCallback((type, detail) => {
    const sid = sessionRef.current;
    const body = { type, detail: detail ? String(detail).slice(0, 200) : null };
    if (!sid) {
      pendingEventsRef.current.push(body);
      return;
    }
    api.post(`/hiring/sessions/${sid}/monitoring-event`, body).catch(() => {});
  }, []);

  // events recorded before the session id was known
  useEffect(() => {
    if (!sessionId || !pendingEventsRef.current.length) return;
    const items = pendingEventsRef.current.splice(0);
    items.forEach((body) =>
      api.post(`/hiring/sessions/${sessionId}/monitoring-event`, body).catch(() => {}),
    );
  }, [sessionId]);

  const clearTimers = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (firstTimerRef.current) clearTimeout(firstTimerRef.current);
    timerRef.current = null;
    firstTimerRef.current = null;
  };

  const captureAndCheck = useCallback(async (reason = null) => {
    const sid = sessionRef.current;
    const video = videoRef.current;
    const urgent = reason === "tab_left";
    if (
      (busyRef.current && !urgent) ||
      (offRef.current && !urgent) ||
      !sid ||
      !streamRef.current ||
      !video ||
      video.readyState < 2 ||
      !video.videoWidth
    ) {
      return;
    }
    busyRef.current = true;
    try {
      const w = Math.min(MAX_WIDTH, video.videoWidth);
      const h = Math.round((video.videoHeight * w) / video.videoWidth);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(video, 0, 0, w, h);
      const image = canvas.toDataURL("image/jpeg", 0.72);
      const res = await api.post(
        `/hiring/sessions/${sid}/screen-check`,
        { image, question: getQuestionRef.current?.() || null, ...(reason ? { reason } : {}) },
        { timeout: 30000 },
      );
      if (!urgent && res?.data && res.data.enabled === false) {
        // server has no AI key or the switch is off: stop sending pictures
        // (sharing itself stays required while the switch is on)
        offRef.current = true;
      }
    } catch {
      // network / server busy: try again next time
    } finally {
      busyRef.current = false;
    }
  }, []);

  // start watching a (lobby or new) stream
  const attach = useCallback(
    async (stream, where) => {
      if (!stream || streamRef.current === stream) return;
      streamRef.current = stream;
      stoppingRef.current = false;
      offRef.current = false;

      if (!videoRef.current) {
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        videoRef.current = v;
      }
      videoRef.current.srcObject = stream;
      try {
        await videoRef.current.play();
      } catch {
        /* the frame is still drawable once data arrives */
      }

      const track = stream.getVideoTracks()[0];
      const s = track?.getSettings?.() || {};
      let detail = `entire screen ${s.width || "?"}x${s.height || "?"} (${where})`;
      if (typeof window !== "undefined" && window.screen?.isExtended) {
        detail += ", more than one monitor connected";
        if (!extraMonitorSentRef.current) {
          extraMonitorSentRef.current = true;
          sendEvent("extra_monitor", "the computer has a second monitor connected (only one screen is shared)");
        }
      }
      sendEvent("screen_share_started", detail);

      setError("");
      setActive(true);
      setEverShared(true);
      clearTimers();
      firstTimerRef.current = setTimeout(() => captureAndCheck(), FIRST_CHECK_MS);
      timerRef.current = setInterval(() => captureAndCheck(), CHECK_EVERY_MS);
    },
    [captureAndCheck, sendEvent],
  );

  // the shared stream ended (candidate clicked "Stop sharing")
  useEffect(
    () =>
      subscribe((stream) => {
        if (stream || !streamRef.current) return;
        streamRef.current = null;
        clearTimers();
        setActive(false);
        if (!stoppingRef.current && requiredRef.current) {
          sendEvent("screen_share_stopped", "the candidate stopped sharing the screen");
          setError("Screen sharing stopped. Share your entire screen again to continue the interview.");
        }
      }),
    [sendEvent],
  );

  // re-use the stream shared in the lobby
  useEffect(() => {
    if (!required || stopped) return;
    const existing = getScreenStream();
    if (existing) void attach(existing, "shared in the lobby");
  }, [required, stopped, attach]);

  const start = useCallback(async () => {
    if (starting || streamRef.current) return;
    setError("");
    setStarting(true);
    try {
      const stream = await requestEntireScreen();
      await attach(stream, "shared on the interview page");
    } catch (err) {
      if (err?.code === "not_entire") {
        sendEvent("screen_not_entire", `shared a ${err.surface || "window"} instead of the entire screen`);
      } else if (err?.code === "denied" || err?.code === "failed") {
        sendEvent("screen_share_denied", err.code === "denied" ? "permission refused" : "could not start");
      }
      setError(err?.message || "Screen sharing could not start.");
    } finally {
      setStarting(false);
    }
  }, [attach, sendEvent, starting]);

  const stop = useCallback(() => {
    stoppingRef.current = true;
    clearTimers();
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    stopScreenShare();
    setActive(false);
  }, []);

  // stop when the interview ends or the switch is off
  useEffect(() => {
    if (stopped || (required === false && streamRef.current)) {
      if (streamRef.current || getScreenStream()) stop();
    }
  }, [stopped, required, stop]);

  // leaving the interview page ends the share. Deferred, so React
  // StrictMode's test unmount/remount (dev mode) does not kill the stream.
  const pendingStopRef = useRef(null);
  useEffect(() => {
    if (pendingStopRef.current) {
      clearTimeout(pendingStopRef.current);
      pendingStopRef.current = null;
    }
    return () => {
      pendingStopRef.current = setTimeout(() => {
        pendingStopRef.current = null;
        stop();
      }, 0);
    };
  }, [stop]);

  // v119: take a screen photo NOW (the candidate left the coding test):
  // once after 1.5 s and once after 5 s, so the other tab / app is on the picture
  const captureNow = useCallback(
    (reason = "tab_left", stillAway = () => true) => {
      setTimeout(() => {
        if (stillAway()) void captureAndCheck(reason);
      }, 1500);
      setTimeout(() => {
        if (stillAway()) void captureAndCheck(reason);
      }, 5000);
    },
    [captureAndCheck],
  );

  return {
    required: Boolean(required),
    supported: screenShareSupported(),
    captureNow,
    active,
    starting,
    error,
    everShared,
    start,
    stop,
  };
}
