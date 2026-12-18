import { useState } from "react";
import CodeEditor from "../coding/CodeEditor";
import { LANG_LABEL, VERDICT_TEXT } from "../../services/codingService";

/* v112: coding round in the candidate report (HR only). */
const MONACO = { cpp: "cpp", cpp20: "cpp", "python-pandas": "python", bash: "shell", objc: "objective-c", vbnet: "vb", freebasic: "vb", sqlite: "sql", duckdb: "sql", commonlisp: "scheme", racket: "scheme", crystal: "ruby", groovy: "java" };

function fmtTime(sec) {
  if (sec == null) return "-";
  return `${Math.floor(sec / 60)} min ${String(sec % 60).padStart(2, "0")} s`;
}

const MODE_TEXT = {
  fixed: "Same problems for every candidate (interviewer's list).",
  ai_pick: "AI picked these problems from your list based on the candidate's interview answers.",
  ai_generate: "AI wrote these problems for this candidate from the interview answers (expected outputs were produced by running a reference solution).",
};

export default function CodingReportSection({ coding, aiScore = null }) {
  const [open, setOpen] = useState(null);
  if (!coding) return null;
  const items = coding.questions || [];
  const profile = coding.profile || {};

  if (coding.status === "pending") {
    return (
      <p className="text-sm text-amber-700" data-testid="coding-report">
        ⏳ AI interview finished - the coding round is <b>pending</b> (the candidate has not started it yet).
        It appears here when the candidate finishes it.
      </p>
    );
  }
  if (coding.status === "not_started") {
    return (
      <p className="text-sm opacity-70" data-testid="coding-report">
        The candidate did not reach the coding round (left the interview before it, or it ended early).
      </p>
    );
  }
  const combined =
    aiScore != null && !Number.isNaN(Number(aiScore)) && coding.status === "completed"
      ? Math.round((Number(aiScore) + Number(coding.score || 0)) / 2)
      : null;

  return (
    <div className="space-y-4" data-testid="coding-report">
      <div className="flex flex-wrap gap-3">
        <div className="rounded-xl bg-indigo-600 px-4 py-3 text-white">
          <p className="text-xs opacity-80">Coding score</p>
          <p className="text-2xl font-bold">{Math.round(coding.score || 0)}/100</p>
        </div>
        {combined != null && (
          <div className="rounded-xl bg-slate-900 px-4 py-3 text-white" title="Average of the AI interview score and the coding score">
            <p className="text-xs opacity-80">AI interview + coding</p>
            <p className="text-2xl font-bold">{combined}/100</p>
          </div>
        )}
        <div className="rounded-xl border border-slate-200 px-4 py-3 text-sm">
          <p className="text-xs opacity-60">Time used</p>
          <p className="font-semibold">
            {fmtTime(coding.time_used_s)} of {coding.duration_min} min
            {coding.finish_reason === "time_up" ? " (time ran out)" : ""}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 px-4 py-3 text-sm">
          <p className="text-xs opacity-60">Status</p>
          <p className="font-semibold capitalize">{(coding.status || "").replace("_", " ")}</p>
        </div>
        <div className="rounded-xl border border-slate-200 px-4 py-3 text-sm">
          <p className="text-xs opacity-60">Test runs</p>
          <p className="font-semibold">{coding.runs || 0}</p>
        </div>
      </div>

      {coding.integrity?.flagged || coding.integrity?.coding_fullscreen_exit ? (
        <div className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800" data-testid="coding-integrity">
          <b>⚠ Cheating signs during coding:</b>
          <ul className="mt-1 list-disc pl-5 text-xs">
            {coding.integrity.coding_copy_question ? (
              <li>Tried to copy the problem text {coding.integrity.coding_copy_question} time(s) (to search it online?)</li>
            ) : null}
            {coding.integrity.coding_paste_blocked ? (
              <li>Tried to paste code from outside the editor {coding.integrity.coding_paste_blocked} time(s) - blocked</li>
            ) : null}
            {coding.integrity.coding_tab_left ? (
              <li>
                Left the coding test {coding.integrity.coding_tab_left} time(s)
                {coding.integrity.tab_left_photos ? ` - ${coding.integrity.tab_left_photos} screen photo(s) in the PDF / evidence` : ""}
              </li>
            ) : null}
            {coding.integrity.coding_fullscreen_exit ? <li>Left full screen {coding.integrity.coding_fullscreen_exit} time(s)</li> : null}
            {coding.integrity.coding_auto_submitted ? <li>The test was submitted automatically (left too many times)</li> : null}
          </ul>
        </div>
      ) : coding.integrity ? (
        <p className="text-xs text-emerald-700">During coding: no copying, no outside paste, did not leave the test.</p>
      ) : null}

      <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600" data-testid="coding-mode">
        <b>How the problems were chosen:</b> {MODE_TEXT[coding.mode] || MODE_TEXT.fixed}
        {profile.level ? (
          <>
            {" "}AI read the answers as <b className="capitalize">{profile.level}</b> level
            {profile.skills?.length ? <> (skills seen: {profile.skills.join(", ")})</> : null}.
          </>
        ) : null}
        {coding.note ? <p className="mt-1 text-amber-700">{coding.note}</p> : null}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs opacity-60">
              <th className="py-2 pr-3">Problem</th>
              <th className="py-2 pr-3">Language</th>
              <th className="py-2 pr-3">Tests passed</th>
              <th className="py-2 pr-3">Score</th>
              <th className="py-2 pr-3">Status</th>
              <th className="py-2 pr-3">Submitted</th>
              <th className="py-2 pr-3">Code</th>
            </tr>
          </thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.question_id} className="border-t border-slate-200/60 align-top">
                <td className="py-2 pr-3">
                  <b>{it.title}</b> <span className="text-xs opacity-60">({it.difficulty})</span>
                  {it.made_by_ai ? <span className="ml-1 rounded bg-indigo-100 px-1 text-[10px] font-bold text-indigo-700">AI made</span> : null}
                  {it.why ? <p className="text-xs italic text-indigo-700">Why: {it.why}</p> : null}
                  <p className="text-xs opacity-60">{it.attempts} submit(s)</p>
                  {it.paste_chars >= 200 && (
                    <p className="text-xs font-semibold text-amber-600">⚠ pasted {it.paste_chars} characters</p>
                  )}
                </td>
                <td className="py-2 pr-3">{it.language_label || LANG_LABEL[it.language] || it.language || "-"}</td>
                <td className="py-2 pr-3">{it.passed} / {it.total}</td>
                <td className="py-2 pr-3 font-semibold">{Math.round(it.score || 0)}</td>
                <td className="py-2 pr-3">
                  <span className={it.status === "accepted" ? "text-emerald-600 font-semibold" : ""}>
                    {VERDICT_TEXT[it.status] || it.status}
                  </span>
                  {it.auto_submitted ? <span className="text-xs opacity-60"> (auto)</span> : null}
                </td>
                <td className="py-2 pr-3 text-xs">{it.submitted_at ? new Date(it.submitted_at).toLocaleTimeString() : "-"}</td>
                <td className="py-2 pr-3">
                  {it.best?.code ? (
                    <button className="text-xs font-semibold text-indigo-600 underline" onClick={() => setOpen(open === it.question_id ? null : it.question_id)}>
                      {open === it.question_id ? "Hide" : "View code"}
                    </button>
                  ) : (
                    "-"
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {items
        .filter((it) => it.question_id === open && it.best?.code)
        .map((it) => (
          <div key={it.question_id} className="space-y-2">
            <p className="text-sm font-semibold">
              Best submission - {it.title} ({it.language_label || LANG_LABEL[it.language] || it.language})
            </p>
            <CodeEditor value={it.best.code} language={MONACO[it.language] || it.language} readOnly height={320} />
            {(it.best.result?.tests || []).length > 0 && (
              <p className="text-xs opacity-70">
                Tests:{" "}
                {it.best.result.tests.map((tc) => `${tc.n}${tc.hidden ? "h" : ""} ${tc.verdict === "accepted" ? "✓" : "✗"}`).join("  ")}
              </p>
            )}
            {it.best.result?.compile_error ? (
              <pre className="max-h-32 overflow-auto rounded-lg bg-rose-950 p-2 text-xs text-rose-100">{it.best.result.compile_error}</pre>
            ) : null}
          </div>
        ))}
    </div>
  );
}
