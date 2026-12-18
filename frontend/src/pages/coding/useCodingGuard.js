import { useCallback, useEffect, useRef, useState } from "react";
import candidateApi from "../../api";

/*
 * v119: ANTI-CHEATING for the coding round (CodePad).
 *
 *  - leaving the test (other tab, minimised, another window / app such as
 *    ChatGPT) is counted; a photo of the SHARED SCREEN is taken while the
 *    candidate is away (shows what they opened); after `max_tab_leaves` the
 *    round is submitted automatically
 *  - the test runs in FULL SCREEN; leaving full screen shows a cover that
 *    must be clicked to go back
 *  - copying the problem text (to search it online) is blocked and recorded
 *  - pasting code copied outside the editor is blocked (CodeEditor) and recorded
 *
 * Every event goes to the interviewer's report (monitoring events).
 */

const BLUR_GRACE_MS = 2500; // a click on the address bar / a short system popup is not "leaving"

export function fullscreenAvailable() {
  return typeof document !== "undefined" && Boolean(document.fullscreenEnabled && document.documentElement.requestFullscreen);
}

export function enterFullscreen() {
  if (!fullscreenAvailable() || document.fullscreenElement) return;
  try {
    document.documentElement.requestFullscreen().catch(() => {});
  } catch {
    /* not allowed here */
  }
}

export function exitFullscreen() {
  try {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  } catch {
    /* ignore */
  }
}

export default function useCodingGuard({ sessionId, active, rules, onScreenEvidence, onTooManyLeaves }) {
  const [leaves, setLeaves] = useState(0);
  const [warning, setWarning] = useState(null);
  const [fullscreenNeeded, setFullscreenNeeded] = useState(false);

  const awayRef = useRef(false);
  const awaySinceRef = useRef(0);
  const leavesRef = useRef(0);
  const blurTimerRef = useRef(null);
  const activeRef = useRef(active);
  const rulesRef = useRef(rules || {});
  const cbRef = useRef({ onScreenEvidence, onTooManyLeaves });
  activeRef.current = active;
  rulesRef.current = rules || {};
  cbRef.current = { onScreenEvidence, onTooManyLeaves };

  const send = useCallback(
    (type, detail) => {
      if (!sessionId) return;
      candidateApi
        .post(`/hiring/sessions/${sessionId}/monitoring-event`, { type, detail: detail ? String(detail).slice(0, 200) : null })
        .catch(() => {});
    },
    [sessionId],
  );

  const startAway = useCallback(
    (how) => {
      if (awayRef.current || !activeRef.current) return;
      awayRef.current = true;
      awaySinceRef.current = Date.now();
      leavesRef.current += 1;
      setLeaves(leavesRef.current);
      const max = Number(rulesRef.current.max_tab_leaves || 0);
      send("coding_tab_left", `${how} (${leavesRef.current}${max ? ` of ${max}` : ""})`);
      // photo of the shared screen while the candidate is away
      cbRef.current.onScreenEvidence?.("tab_left", () => awayRef.current);
    },
    [send],
  );

  const endAway = useCallback(() => {
    if (blurTimerRef.current) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    if (!awayRef.current) return;
    awayRef.current = false;
    const seconds = Math.round((Date.now() - awaySinceRef.current) / 1000);
    if (!activeRef.current) return;
    const max = Number(rulesRef.current.max_tab_leaves || 0);
    if (max && leavesRef.current >= max) {
      send("coding_auto_submitted", `left the test ${leavesRef.current} times - submitted automatically`);
      setWarning({
        title: "Coding test submitted",
        text: `You left the coding test ${leavesRef.current} times. Your code was submitted automatically.`,
        final: true,
      });
      cbRef.current.onTooManyLeaves?.();
      return;
    }
    setWarning({
      title: "You left the coding test",
      text:
        `You were away for ${seconds} s (${leavesRef.current}${max ? ` of ${max}` : ""}). ` +
        "Switching to other tabs or apps is recorded and a picture of your screen was taken." +
        (max ? ` After ${max} times the test is submitted automatically.` : ""),
    });
  }, [send]);

  // tab hidden / window minimised / another window or app
  useEffect(() => {
    if (!active) return undefined;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") startAway("switched to another tab or minimised the window");
      else if (document.hasFocus()) endAway();
    };
    const onBlur = () => {
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
      blurTimerRef.current = setTimeout(() => {
        blurTimerRef.current = null;
        if (!document.hasFocus()) startAway("moved to another window or app");
      }, BLUR_GRACE_MS);
    };
    const onFocus = () => endAway();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    };
  }, [active, startAway, endAway]);

  // full screen
  useEffect(() => {
    if (!active || !rules?.require_fullscreen || !fullscreenAvailable()) {
      setFullscreenNeeded(false);
      return undefined;
    }
    let lastSent = 0;
    const check = () => {
      const inside = Boolean(document.fullscreenElement);
      setFullscreenNeeded(!inside);
      if (!inside && Date.now() - lastSent > 3000) {
        lastSent = Date.now();
        send("coding_fullscreen_exit", "left full screen during the coding test");
      }
    };
    // first look: give the Start click's full-screen request a moment
    const first = setTimeout(() => setFullscreenNeeded(!document.fullscreenElement), 800);
    document.addEventListener("fullscreenchange", check);
    return () => {
      clearTimeout(first);
      document.removeEventListener("fullscreenchange", check);
    };
  }, [active, rules?.require_fullscreen, send]);

  // copy / cut ANYWHERE outside the code editor (the problem text, examples...)
  useEffect(() => {
    if (!active) return undefined;
    const onDocCopy = (event) => {
      if (!rulesRef.current.block_copy_question) return;
      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (target?.closest?.("[data-codepad-editor]")) return; // inside the editor: fine
      if (target?.closest?.("textarea, input")) return; // own input box
      event.preventDefault();
      send("coding_copy_question", "tried to copy the problem text");
      setWarning({
        title: "Copying the problem is not allowed",
        text: "Searching the problem online is cheating. This was recorded for the interviewer.",
      });
    };
    document.addEventListener("copy", onDocCopy, true);
    document.addEventListener("cut", onDocCopy, true);
    return () => {
      document.removeEventListener("copy", onDocCopy, true);
      document.removeEventListener("cut", onDocCopy, true);
    };
  }, [active, send]);

  // the document listener above records it; this only stops the browser copy
  const onCopyQuestion = useCallback((event) => {
    if (rulesRef.current.block_copy_question) event.preventDefault();
  }, []);

  const onBlockedPaste = useCallback(
    (chars) => {
      send("coding_paste_blocked", chars ? `${chars} characters copied outside the editor` : "dragged text into the editor");
      setWarning({
        title: "Pasting code from outside is blocked",
        text: "Write the code yourself. Copy and paste works only inside the editor. This was recorded for the interviewer.",
      });
    },
    [send],
  );

  return {
    leaves,
    warning,
    clearWarning: () => setWarning(null),
    fullscreenNeeded,
    enterFullscreen,
    onCopyQuestion,
    onBlockedPaste,
  };
}
