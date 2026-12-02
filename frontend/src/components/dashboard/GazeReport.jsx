/*
 * Eye Movement Detection (AI-Assisted Answer Check)
 * INTERVIEWER ONLY. The candidate never sees this.
 *
 * `gaze` comes from GET /hiring/candidates/{id} -> monitoring.gaze
 */
import HumanAiFlag, { WhoChip } from "./HumanAiReport";


const LEVEL_STYLE = {
  HIGH: { bar: "#dc2626", text: "#ef4444", chip: "bg-red-600 text-white" },
  MEDIUM: { bar: "#f59e0b", text: "#f59e0b", chip: "bg-amber-500 text-white" },
  LOW: { bar: "#10b981", text: "#10b981", chip: "bg-emerald-600 text-white" },
};

const levelOf = (label) =>
  LEVEL_STYLE[String(label || "").toUpperCase()] || LEVEL_STYLE.LOW;

function Stat({ label, value, note, color }) {
  return (
    <div
      className="rounded-xl border border-black/10 bg-slate-100 p-4 min-w-0"
      style={{ borderTop: `4px solid ${color}` }}
    >
      <p className="text-[11px] opacity-60 font-semibold mb-1">{label}</p>
      <p className="text-2xl font-bold leading-tight" style={{ color }}>
        {value}
      </p>
      <p className="text-[11px] opacity-60 mt-1 break-words">{note}</p>
    </div>
  );
}

export default function GazeReport({ gaze, eyeRequired, humanAi }) {
  if (!eyeRequired && !humanAi) {
    return null;
  }

  // Human / AI per question (same numbering as the table)
  const who = Object.fromEntries(
    (humanAi?.question_flags || []).map((f) => [f.question, f])
  );

  const header = (
    <div
      className="mb-5 flex items-center gap-2 rounded-xl border border-brand-100 bg-brand-50 px-4 py-2.5 text-sm font-semibold text-brand-800"
    >
      Eye Movement Detection (AI-Assisted Answer Check)
    </div>
  );

  if (!gaze) {
    return (
      <div>
        {header}
        <HumanAiFlag flag={humanAi} />
        <p className="text-sm opacity-70 mb-4">
          No eye-movement data was recorded for this interview (the camera
          may have been off, or the answers were not spoken).
        </p>
        {(humanAi?.question_flags || []).length > 0 && (
          <ul className="space-y-2">
            {humanAi.question_flags.map((f) => (
              <li
                key={f.question}
                className="flex items-center justify-between gap-4 text-sm px-4 py-2.5 rounded-xl bg-slate-100"
              >
                <span>
                  <b style={{ color: "#7c3aed" }}>Q{f.question}</b>
                  {f.why ? <span className="opacity-70"> — {f.why}</span> : null}
                </span>
                <WhoChip item={f} />
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }

  const s = gaze.summary;

  return (
    <div>
      {header}

      <HumanAiFlag flag={humanAi} />

      {!s ? (
        <p className="text-sm opacity-70">
          Not enough answer time to assess. Every answer was shorter than 3
          seconds.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
            <Stat
              label="Gaze on screen"
              value={`${s.gaze_pct}%`}
              note="Of answer time"
              color={s.gaze_pct >= 90 ? "#10b981" : s.gaze_pct >= 75 ? "#f59e0b" : "#dc2626"}
            />
            <Stat
              label="Off-screen glances"
              value={s.glances}
              note="Total, all questions"
              color="#7c3aed"
            />
            <Stat
              label="Reading pattern"
              value={`${s.reading_flagged} / ${s.reading_total}`}
              note={s.reading_note}
              color={s.reading_flagged ? "#dc2626" : "#10b981"}
            />
            <Stat
              label="Second-screen risk"
              value={`${s.second_screen_pct}%`}
              note={s.second_screen_label}
              color={levelOf(s.second_screen_label).bar}
            />
            <Stat
              label="AI-answer risk"
              value={s.ai_answer_risk}
              note={s.ai_answer_note}
              color={levelOf(s.ai_answer_risk).bar}
            />
          </div>

          <div className="overflow-x-auto rounded-xl">
            <table className="w-full text-sm min-w-[720px]">
              <thead>
                <tr
                  className="text-left text-[11px] uppercase tracking-wider text-slate-500 bg-slate-50 border-b border-slate-200"
                >
                  <th className="px-4 py-3 font-bold">#</th>
                  <th className="px-4 py-3 font-bold">Gaze on screen</th>
                  <th className="px-4 py-3 font-bold">Off-screen glances</th>
                  <th className="px-4 py-3 font-bold">Reading pattern</th>
                  <th className="px-4 py-3 font-bold">Observation</th>
                  <th className="px-4 py-3 font-bold text-center">AI risk</th>
                  {humanAi && (
                    <th className="px-4 py-3 font-bold text-center">Human / AI</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {gaze.questions.map((q) => (
                  <tr key={q.question} className="border-b border-black/10 align-top">
                    <td className="px-4 py-3 font-bold" style={{ color: "#7c3aed" }}>
                      Q{q.question}
                    </td>
                    <td className="px-4 py-3">
                      {q.assessed ? `${q.gaze_pct}%` : "—"}
                    </td>
                    <td className="px-4 py-3">{q.assessed ? q.glances : "—"}</td>
                    <td
                      className="px-4 py-3 font-bold"
                      style={{ color: q.reading ? "#dc2626" : undefined }}
                    >
                      {q.assessed ? (q.reading ? "Yes" : "No") : "—"}
                    </td>
                    <td className="px-4 py-3 text-xs opacity-80">{q.observation}</td>
                    <td className="px-4 py-3 text-center">
                      {q.assessed ? (
                        <span
                          className={`inline-block px-3 py-1 rounded-md text-[11px] font-bold ${levelOf(q.risk).chip}`}
                        >
                          {q.risk}
                        </span>
                      ) : (
                        "—"
                      )}
                    </td>
                    {humanAi && (
                      <td className="px-4 py-3 text-center">
                        <WhoChip item={who[q.question]} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      <p className="text-[11px] opacity-60 mt-4">
        These are indicators from the webcam, not proof. Lighting, glasses and
        camera position affect them. Review the answers before deciding.
        Candidates do not see this section.
      </p>
    </div>
  );
}
