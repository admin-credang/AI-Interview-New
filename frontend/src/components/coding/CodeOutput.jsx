import TestCasePanel from "./TestCasePanel";
import { VERDICT_TEXT } from "../../services/codingService";

/* Output box under the editor: a custom-input run, a sample run or a submit. */
export default function CodeOutput({ busy, error, result }) {
  if (busy) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm text-slate-500" data-testid="code-output">
        <span className="inline-block h-3 w-3 mr-2 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent align-middle" />
        {busy}
      </div>
    );
  }
  if (error) {
    return (
      <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800" data-testid="code-output">
        {error}
      </div>
    );
  }
  if (!result) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 bg-white p-4 text-sm text-slate-400" data-testid="code-output">
        Run your code to see the output here.
      </div>
    );
  }
  if (result.mode === "custom") {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-4 text-sm" data-testid="code-output">
        <p className="font-semibold text-slate-700">
          Output {result.exit_code != null ? <span className="font-normal text-slate-500">(exit code {result.exit_code}{result.time ? `, ${result.time}s` : ""})</span> : null}
        </p>
        <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100 whitespace-pre-wrap">
          {result.output || "(no output)"}
        </pre>
        {result.error ? (
          <pre className="mt-2 max-h-40 overflow-auto rounded-lg bg-rose-950 p-3 text-xs text-rose-100 whitespace-pre-wrap">
            {result.error}
          </pre>
        ) : null}
      </div>
    );
  }
  const passed = result.passed ?? 0;
  const total = result.total ?? 0;
  const ok = result.verdict === "accepted";
  return (
    <div className="space-y-3" data-testid="code-output">
      <div className={`rounded-xl p-3 text-sm font-semibold ${ok ? "bg-emerald-600 text-white" : "bg-slate-800 text-white"}`}>
        {result.submitted ? "Submitted: " : "Sample tests: "}
        {passed} / {total} passed - {VERDICT_TEXT[result.verdict] || result.verdict}
        {result.submitted && result.score != null ? ` - score ${Math.round(result.score)}/100` : ""}
      </div>
      {result.message ? <p className="text-sm text-amber-700">{result.message}</p> : null}
      <TestCasePanel result={result} />
    </div>
  );
}
