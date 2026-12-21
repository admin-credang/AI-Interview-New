// v107: LOBBY - the candidate must agree to the video recording, and sees
// clearly which monitoring runs in this interview.
import { useEffect, useState } from "react";

export default function RecordingConsentStep({ info, onChange }) {
  const required = Boolean(info?.recording_required);
  const [agreed, setAgreed] = useState(false);

  useEffect(() => {
    onChange?.(!required || agreed);
  }, [required, agreed, onChange]);

  if (!required) return null;

  const items = [
    {
      on: true,
      text: info.recording_audio
        ? "Your camera and microphone are recorded as one video for the whole interview."
        : "Your camera is recorded as one video for the whole interview (no sound).",
    },
    { on: Boolean(info.monitoring_required), text: "AI monitoring checks your face, eyes and phone use." },
    { on: Boolean(info.live_guard), text: "Live Guard watches hand movements and reading-like behaviour." },
    { on: Boolean(info.screen_share_required), text: "Your shared screen is checked by AI." },
    { on: true, text: "The interviewer can pause the recording or end the interview." },
  ].filter((i) => i.on);

  return (
    <div
      className={`p-6 rounded-3xl border space-y-4 ${
        agreed ? "bg-emerald-50 border-emerald-200" : "bg-white border-violet-300 shadow-md"
      }`}
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            ⏺ Interview recording{" "}
            <span className="text-[10px] font-bold uppercase tracking-wider text-rose-600">Consent required</span>
          </h3>
          <p className="text-xs text-slate-600 mt-1 leading-relaxed">
            This interview is recorded. The video is stored privately and only the interviewer can watch it.
          </p>
        </div>
        <span
          className={`shrink-0 px-3 py-1 rounded-xl text-xs font-bold ${
            agreed
              ? "bg-emerald-500/20 text-emerald-700 border border-emerald-500/40"
              : "bg-slate-100 text-slate-600 border border-slate-300"
          }`}
        >
          {agreed ? "✓ Agreed" : "Not agreed"}
        </span>
      </div>

      <ul className="list-none text-xs text-slate-700 space-y-1 bg-slate-50 rounded-2xl p-4 border border-slate-200">
        {items.map((i) => (
          <li key={i.text}>• {i.text}</li>
        ))}
      </ul>

      <label className="flex items-start gap-3 cursor-pointer select-none">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 accent-violet-700"
          checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)}
        />
        <span className="text-xs font-semibold text-slate-800">
          I agree that this interview is video recorded and monitored as described above.
        </span>
      </label>
    </div>
  );
}
