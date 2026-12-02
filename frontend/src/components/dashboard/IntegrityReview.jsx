/*
 * Integrity review (interviewer only) - the same review the PDF gives,
 * in the style of the Live Interview Guard report:
 * final review status + why, per question structure / thinking vs
 * reading / risk / Human-AI, behaviour fusion alerts and the timeline.
 *
 * `integrity` -> GET /hiring/candidates/{id} -> integrity
 */
import { useState } from "react";

const STATUS = {
  PRIORITY: "border-rose-500/40 bg-rose-500/10 text-rose-800",
  REVIEW: "border-amber-500/40 bg-amber-500/10 text-amber-800",
  CLEAR: "border-emerald-500/40 bg-emerald-500/10 text-emerald-800",
};
const CHIP = {
  HIGH: "bg-rose-600 text-white",
  MEDIUM: "bg-amber-500 text-white",
  LOW: "bg-emerald-600 text-white",
  READING: "text-rose-700",
  MIXED: "text-amber-700",
  THINKING: "text-emerald-700",
  INSUFFICIENT: "text-slate-500",
  AI: "bg-rose-600 text-white",
  Check: "bg-amber-500 text-white",
  Human: "bg-emerald-600 text-white",
  "-": "bg-slate-200 text-slate-600",
};

export default function IntegrityReview({ integrity }) {
  const [showTimeline, setShowTimeline] = useState(false);
  if (!integrity?.final) return null;

  const { final, questions = [], fusion = [], timeline = [] } = integrity;

  return (
    <div className="space-y-5">
      <div className={`p-4 rounded-2xl border ${STATUS[final.status] || STATUS.REVIEW}`}>
        <p className="text-[11px] uppercase tracking-wider font-bold opacity-80">
          Final review status (integrity)
        </p>
        <p className="text-base font-bold mt-1">{final.title}</p>
        {final.why?.length > 0 && (
          <p className="text-sm mt-1 opacity-90">Why: {final.why.join("; ")}.</p>
        )}
        {integrity.face_line && <p className="text-xs mt-2 opacity-70">{integrity.face_line}</p>}
      </div>

      {questions.length > 0 && (
        <div className="overflow-x-auto rounded-xl">
          <table className="w-full text-sm min-w-[720px]">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-slate-500 bg-slate-50 border-b border-slate-200">
                <th className="px-3 py-2 font-bold">#</th>
                <th className="px-3 py-2 font-bold">Thinking vs reading</th>
                <th className="px-3 py-2 font-bold">Summary</th>
                <th className="px-3 py-2 font-bold text-center">Risk</th>
                <th className="px-3 py-2 font-bold text-center">Answer check (Human / AI + structure)</th>
              </tr>
            </thead>
            <tbody>
              {questions.map((q) => (
                <tr key={q.label} className="border-b border-black/10 align-top">
                  <td className="px-3 py-2 font-bold" style={{ color: "#7c3aed" }}>{q.label}</td>
                  <td className={`px-3 py-2 text-xs font-bold ${CHIP[q.mode] || ""}`}>{q.mode}</td>
                  <td className="px-3 py-2 text-xs opacity-80">{q.summary}</td>
                  <td className="px-3 py-2 text-center">
                    <span className={`inline-block px-2 py-0.5 rounded-md text-[11px] font-bold ${CHIP[q.risk_level]}`}>
                      {q.risk_level} {q.risk}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-center">
                    <span className={`inline-block px-2 py-0.5 rounded-md text-[11px] font-bold ${CHIP[q.who] || CHIP["-"]}`}>
                      {q.who}
                    </span>
                    {q.who_why ? <p className="text-[11px] mt-1 opacity-80">{q.who_why}</p> : null}
                    <p className="text-[11px] mt-0.5 opacity-60">{q.structure_word || q.structure}</p>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {integrity.structure_line && <p className="text-xs opacity-70">{integrity.structure_line}</p>}

      {fusion.length > 0 && (
        <div>
          <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-2">
            Behaviour fusion alerts (signals at the same time)
          </p>
          <ul className="space-y-2">
            {fusion.map((f, i) => (
              <li key={i} className="flex flex-wrap items-center gap-3 text-sm px-4 py-2.5 rounded-xl bg-slate-100">
                <span className="font-mono text-xs">{f.from} - {f.to}</span>
                <span
                  className={`px-2 py-0.5 rounded-md text-[11px] font-bold ${
                    f.level === "Priority review" ? "bg-rose-600 text-white" : "bg-amber-500 text-white"
                  }`}
                >
                  {f.level}
                </span>
                <span className="opacity-80">{f.what}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {timeline.length > 0 && (
        <div>
          <button
            type="button"
            data-plain
            onClick={() => setShowTimeline((v) => !v)}
            className="text-xs font-bold text-brand-700 hover:underline"
          >
            {showTimeline ? "Hide" : "Show"} event timeline ({timeline.length})
          </button>
          {showTimeline && (
            <ul className="mt-2 space-y-1">
              {timeline.map((t, i) => (
                <li key={i} className="grid grid-cols-[56px_170px_1fr] gap-3 text-xs px-3 py-1.5 rounded-lg bg-slate-50">
                  <span className="font-mono">{t.time}</span>
                  <span className="font-bold">{t.event}</span>
                  <span className="opacity-80">{t.detail}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <p className="text-xs opacity-60">
        Review indicators from the camera, the voice and the answer text - not proof. Ask a
        follow-up ("give an example from your own project") before deciding. Full details are in
        the PDF report.
      </p>
    </div>
  );
}
