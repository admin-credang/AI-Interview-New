// v107: candidate report - the full interview video(s) + status + timeline.
import { useEffect, useState } from "react";
import api from "../../services/api";
import API_BASE_URL from "../../apiBaseUrl";
import { formatRecTime } from "./useInterviewRecording";

const STATUS = {
  complete: { text: "Complete", cls: "bg-emerald-100 text-emerald-700" },
  incomplete: { text: "Some parts missing", cls: "bg-amber-100 text-amber-800" },
  interrupted: { text: "Interrupted (browser closed / network lost)", cls: "bg-rose-100 text-rose-700" },
  recording: { text: "Recording now", cls: "bg-violet-100 text-violet-700" },
  paused: { text: "Paused", cls: "bg-amber-100 text-amber-800" },
};

const ACTION_TEXT = {
  started: "Recording started",
  paused: "Recording paused",
  resumed: "Recording resumed",
  finished: "Recording finished",
  camera_lost: "Camera stopped",
  camera_back: "Camera back",
  pause: "Interviewer clicked Pause",
  resume: "Interviewer clicked Resume",
  end: "Interviewer ended the interview",
};

function time(at) {
  try {
    return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return at;
  }
}

export default function InterviewRecordingSection({ sessionId }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [dlError, setDlError] = useState("");

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    api
      .get(`/hiring/sessions/${sessionId}/recordings`)
      .then((res) => !cancelled && setData(res.data))
      .catch((err) =>
        !cancelled &&
        setError(
          err?.response?.status === 404
            ? "The server has no recording feature yet - replace backend\\app with the latest app.zip and restart the backend."
            : err?.response?.data?.detail || "Could not load the recording.",
        ),
      );
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  if (error) {
    return <p className="rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</p>;
  }
  if (!data) return null;
  if (!data.recordings?.length) {
    return (
      <p className="text-sm text-slate-500">
        {data.recording_enabled
          ? `No video. ${data.why_no_video || "No video reached the server."}`
          : "Video recording was switched off for this interview."}
      </p>
    );
  }

  const base = String(API_BASE_URL || "").replace(/\/+$/, "");

  // v109: logged-in download (like the PDF), MP4 when the server can
  const download = async (r, i) => {
    setBusyId(r.id);
    setDlError("");
    try {
      const format = data.mp4_available ? "mp4" : "webm";
      const file = await api.get(`${r.download_url}?format=${format}`, {
        responseType: "blob",
        timeout: 15 * 60 * 1000,
      });
      const type = file.headers?.["content-type"] || "video/webm";
      const url = window.URL.createObjectURL(new Blob([file.data], { type }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `interview_video${data.recordings.length > 1 ? `_part${i + 1}` : ""}.${type.includes("mp4") ? "mp4" : "webm"}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => window.URL.revokeObjectURL(url), 60000);
    } catch {
      setDlError("Could not download the video. Try again.");
    } finally {
      setBusyId("");
    }
  };
  const hr = data.hr_timeline || [];

  return (
    <div className="space-y-6">
      {data.recordings.map((r, i) => {
        const st = STATUS[r.status] || STATUS.recording;
        const events = [...(r.timeline || []), ...(i === 0 ? hr : [])].sort((a, b) =>
          String(a.at).localeCompare(String(b.at)),
        );
        return (
          <div key={r.id} className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <b className="text-navy-900">
                {data.recordings.length > 1 ? `Part ${i + 1}` : "Full interview video"}
              </b>
              <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${st.cls}`}>{st.text}</span>
              <span className="text-xs text-slate-500">
                ~{formatRecTime(r.approx_seconds)} · {(r.bytes / 1024 / 1024).toFixed(1)} MB ·{" "}
                {r.audio ? "with sound" : "no sound"}
              </span>
              <button
                type="button"
                onClick={() => void download(r, i)}
                disabled={busyId === r.id}
                className="ml-auto text-xs font-semibold text-violet-700 hover:underline disabled:opacity-50"
              >
                {busyId === r.id ? "Preparing video..." : `Download video${data.mp4_available ? " (MP4)" : ""}`}
              </button>
            </div>
            {dlError && <p className="text-xs text-rose-700">{dlError}</p>}
            <video
              controls
              preload="metadata"
              src={`${base}${r.play_url}`}
              className="w-full max-h-[480px] rounded-2xl bg-black"
            />
            {r.missing_chunks?.length > 0 && (
              <p className="text-xs text-amber-800">
                {r.missing_chunks.length} part(s) of 10 s did not reach the server (network), so the video
                has small gaps.
              </p>
            )}
            {events.length > 0 && (
              <ol className="list-none space-y-1 text-xs text-slate-600">
                {events.map((e, k) => (
                  <li key={`${e.at}-${k}`}>
                    <span className="font-mono text-slate-400">{time(e.at)}</span> ·{" "}
                    {ACTION_TEXT[e.action] || e.action}
                    {e.by ? ` (${e.by})` : ""}
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
    </div>
  );
}
