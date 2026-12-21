// v107: HR - Interview Control Panel (Live monitoring page).
// Shows the live status of the selected interview (recording + time, AI
// monitoring, Live Guard, audio) and lets the interviewer pause / resume
// the recording or end the interview. Polls every 3 s.
import { useCallback, useEffect, useState } from "react";
import api from "../../services/api";
import { formatRecTime } from "./useInterviewRecording";

const EVERY_MS = 3000;

function Pill({ on, label, value }) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white px-3 py-2">
      <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{label}</p>
      <p className={`mt-0.5 text-sm font-bold ${on ? "text-emerald-700" : "text-slate-400"}`}>{value}</p>
    </div>
  );
}

function recordingSeconds(rec) {
  if (!rec?.started_at) return 0;
  const end = rec.finished_at ? new Date(rec.finished_at) : new Date();
  let total = Math.max(0, Math.round((end - new Date(rec.started_at)) / 1000));
  // subtract paused time from the timeline
  let pausedAt = null;
  for (const t of rec.timeline || []) {
    if (t.action === "paused") pausedAt = new Date(t.at);
    if (t.action === "resumed" && pausedAt) {
      total -= Math.round((new Date(t.at) - pausedAt) / 1000);
      pausedAt = null;
    }
  }
  if (pausedAt) total -= Math.round((end - pausedAt) / 1000);
  return Math.max(0, total);
}

export default function InterviewControlPanel({ sessionId, live }) {
  const [ctl, setCtl] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [, setTick] = useState(0);

  const load = useCallback(async () => {
    if (!sessionId) return;
    try {
      const res = await api.get(`/hiring/sessions/${sessionId}/control`);
      setCtl(res.data);
      setError("");
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not load the interview controls.");
    }
  }, [sessionId]);

  useEffect(() => {
    setCtl(null);
    void load();
    if (!live) return undefined;
    const id = setInterval(load, EVERY_MS);
    const tick = setInterval(() => setTick((t) => t + 1), 1000);
    return () => {
      clearInterval(id);
      clearInterval(tick);
    };
  }, [load, live]);

  const act = async (action) => {
    if (action === "end" && !window.confirm("End this interview now? The candidate cannot continue it.")) return;
    setBusy(action);
    setError("");
    try {
      await api.post(`/hiring/sessions/${sessionId}/control`, { action });
      await load();
    } catch (err) {
      setError(err?.response?.data?.detail || "The action failed. Try again.");
    } finally {
      setBusy("");
    }
  };

  if (!sessionId) return null;
  if (!ctl) {
    return error ? <p className="rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p> : null;
  }

  const rec = ctl.recording;
  const ended = ctl.ended;
  const paused = ctl.recording_paused;
  const recValue = !ctl.recording_enabled
    ? "OFF"
    : !rec
      ? ended
        ? "No video"
        : "Waiting…"
      : rec.status === "paused" || paused
        ? `Paused · ${formatRecTime(recordingSeconds(rec))}`
        : rec.status === "recording"
          ? `● ON · ${formatRecTime(recordingSeconds(rec))}`
          : rec.status === "complete"
            ? `Saved · ${formatRecTime(recordingSeconds(rec))}`
            : rec.status === "incomplete"
              ? `Saved (${rec.missing_chunks.length} parts missing)`
              : "Interrupted";

  return (
    <div className="mb-4 space-y-3 rounded-2xl border border-violet-200 bg-violet-50/50 p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-bold text-navy-900">Interview control</p>
        <span
          className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
            ended ? "bg-slate-200 text-slate-600" : "bg-emerald-100 text-emerald-700"
          }`}
        >
          {ended ? (ctl.status === "completed" ? "Finished" : "Ended") : "● Live"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Pill on={ctl.recording_enabled && !paused && rec?.status === "recording"} label="Recording" value={recValue} />
        <Pill on={ctl.ai_monitoring} label="AI monitoring" value={ctl.ai_monitoring ? "ON · Active" : "OFF"} />
        <Pill on={ctl.live_guard} label="Live Guard" value={ctl.live_guard ? "ON · Active" : "OFF"} />
        <Pill
          on={ctl.recording_enabled && ctl.recording_audio}
          label="Audio"
          value={ctl.recording_enabled && ctl.recording_audio ? (rec?.audio === false ? "No mic" : "ON · Recording") : "OFF"}
        />
      </div>

      {!ended && (
        <div className="flex flex-wrap gap-2">
          {ctl.recording_enabled && ctl.hr_pause_allowed && (
            paused ? (
              <button
                type="button"
                onClick={() => act("resume")}
                disabled={!!busy}
                className="rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy === "resume" ? "Resuming…" : "▶ Resume recording"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => act("pause")}
                disabled={!!busy}
                className="rounded-xl bg-amber-500 px-4 py-2 text-xs font-bold text-white hover:bg-amber-400 disabled:opacity-50"
              >
                {busy === "pause" ? "Pausing…" : "⏸ Pause recording"}
              </button>
            )
          )}
          <button
            type="button"
            onClick={() => act("end")}
            disabled={!!busy}
            className="rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-500 disabled:opacity-50"
          >
            {busy === "end" ? "Ending…" : "■ End interview"}
          </button>
        </div>
      )}

      {paused && !ended && (
        <p className="text-xs text-amber-800">
          Recording is paused. The candidate sees "REC paused by interviewer"; the interview itself keeps running.
        </p>
      )}
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}
