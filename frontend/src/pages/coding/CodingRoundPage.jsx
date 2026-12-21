import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import api from "../../api";
import CodingWorkspace from "./CodingWorkspace";
import { coding } from "../../services/codingService";
import useInterviewRecording, { formatRecTime } from "../../features/recording/useInterviewRecording";
import useScreenShare from "../../features/screen-share/useScreenShare";
import ScreenShareGate from "../../features/screen-share/ScreenShareGate";

/*
 * v115: CODING ROUND opened again later (the candidate finished the AI
 * interview, then closed the browser / lost the network). Same session, same
 * attempt: the server keeps the clock and the saved code, so it can never be
 * started twice. Camera + recording (when HR turned them on) and tab-switch
 * monitoring run here too.
 */
export default function CodingRoundPage() {
  const { interviewId, sessionId } = useParams();
  const navigate = useNavigate();
  const [policy, setPolicy] = useState(null);
  const [done, setDone] = useState("");
  const [doneNote, setDoneNote] = useState("");
  const [camError, setCamError] = useState("");
  const streamRef = useRef(null);
  const videoRef = useRef(null);

  useEffect(() => {
    let alive = true;
    coding
      .round(sessionId)
      .then((data) => alive && setPolicy({ recording: !!data.recording, audio: !!data.recording_audio, screen: !!data.screen, codingOnly: !!data.coding_only }))
      .catch(() => alive && setPolicy({ recording: false, audio: false, screen: false }));
    return () => {
      alive = false;
    };
  }, [sessionId]);

  // camera (monitoring + recording)
  useEffect(() => {
    if (!policy || done) return undefined;
    let cancelled = false;
    navigator.mediaDevices
      ?.getUserMedia({ video: { width: 640, height: 480 }, audio: false })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;
        api.post(`/hiring/sessions/${sessionId}/monitoring-event`, { type: "monitoring_started" }).catch(() => {});
      })
      .catch(() => {
        setCamError("Camera is off - please allow the camera for this page.");
        api.post(`/hiring/sessions/${sessionId}/monitoring-event`, { type: "camera_denied" }).catch(() => {});
      });
    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [policy, done, sessionId]);

  // leaving the tab is recorded (same event as in the AI interview)
  useEffect(() => {
    if (done) return undefined;
    let last = 0;
    const onHide = () => {
      if (document.visibilityState !== "hidden" || Date.now() - last < 15000) return;
      last = Date.now();
      api
        .post(`/hiring/sessions/${sessionId}/monitoring-event`, { type: "tab_left", detail: "coding round" })
        .catch(() => {});
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [done, sessionId]);

  const recording = useInterviewRecording({
    enabled: Boolean(policy?.recording),
    audio: Boolean(policy?.audio),
    sessionId,
    active: Boolean(policy) && !done,
    ended: Boolean(done),
    getCameraStream: () => streamRef.current,
    onEndedByInterviewer: () => setDone("ended"),
  });

  // v120: entire-screen share (same as the AI interview) - checked by AI, photo when leaving the test
  const screenShare = useScreenShare({
    required: Boolean(policy?.screen),
    sessionId,
    stopped: Boolean(done),
    getQuestion: () => null,
  });

  const onDone = useCallback(
    (reason, note) => {
      setDoneNote(note || "");
      setDone(reason || "done");
      if (reason !== "no_coding") {
        // tells the interviewer the report is ready (once)
        api.post(`/hiring/sessions/${sessionId}/submitted`).catch(() => {});
      }
    },
    [sessionId],
  );

  if (done) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f5f7fa] p-6">
        <div className="max-w-md rounded-3xl bg-white p-8 text-center shadow-xl" data-testid="coding-page-done">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-600 text-3xl text-white">✓</div>
          <h1 className="mt-4 text-2xl font-bold text-slate-900">
            {done === "no_coding" ? "No coding round for this interview" : "Coding round submitted"}
          </h1>
          <p className="mt-2 text-sm text-slate-600">
            {done === "no_coding"
              ? "This interview does not have a coding round right now."
              : "Thank you! Your interview and coding answers were sent to the interviewer. You can close this page."}
          </p>
          {done === "no_coding" && doneNote ? (
            <p className="mt-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-800" data-testid="coding-off-reason">
              {doneNote}
            </p>
          ) : null}
          <button className="mt-6 rounded-xl border border-slate-300 px-4 py-2 text-sm" onClick={() => navigate(`/interviews/${interviewId}`)}>
            Back
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      <CodingWorkspace
        sessionId={sessionId}
        onDone={onDone}
        onScreenEvidence={(reason, stillAway) => screenShare.captureNow?.(reason, stillAway)}
        topRight={
          policy?.recording && recording.state !== "off" ? (
            <span className="rounded-md bg-slate-900 px-2 py-1 text-[10px] font-bold text-white">
              {recording.state === "paused" ? "⏸ REC paused" : `⏺ REC ${formatRecTime(recording.seconds)}`}
            </span>
          ) : null
        }
      />
      <div className="fixed bottom-4 right-4 z-40 w-44 overflow-hidden rounded-xl border-2 border-white bg-black shadow-2xl">
        <video ref={videoRef} autoPlay playsInline muted className="h-28 w-full object-cover -scale-x-100" />
        {camError && <p className="bg-amber-100 p-1 text-[10px] text-amber-800">{camError}</p>}
      </div>
      {policy?.screen ? <ScreenShareGate share={screenShare} show /> : null}
    </>
  );
}
