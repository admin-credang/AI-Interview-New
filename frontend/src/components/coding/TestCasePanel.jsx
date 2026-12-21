import { VERDICT_TEXT } from "../../services/codingService";

function Pre({ children }) {
  return (
    <pre className="mt-1 max-h-32 overflow-auto rounded-lg bg-slate-900 p-2 text-xs text-slate-100 whitespace-pre-wrap">
      {children === "" || children == null ? "(empty)" : children}
    </pre>
  );
}

/* Sample tests of the question (before any run). */
export function SampleTests({ samples = [], hiddenCount = 0 }) {
  return (
    <div className="space-y-3">
      {samples.map((t, i) => (
        <div key={i} className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
          <p className="font-semibold text-slate-700">Example {i + 1}</p>
          <p className="mt-2 text-xs font-semibold text-slate-500">Input</p>
          <Pre>{t.input}</Pre>
          <p className="mt-2 text-xs font-semibold text-slate-500">Expected output</p>
          <Pre>{t.expected_output}</Pre>
        </div>
      ))}
      {hiddenCount > 0 && (
        <p className="text-xs text-slate-500">
          + {hiddenCount} hidden test case{hiddenCount > 1 ? "s" : ""} are checked when you Submit.
        </p>
      )}
    </div>
  );
}

/* Result of a run / submit (hidden tests show only pass / fail). */
export default function TestCasePanel({ result }) {
  if (!result) return null;
  const tests = result.tests || [];
  return (
    <div className="space-y-2" data-testid="test-results">
      {result.compile_error && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800">
          <p className="font-semibold">Compilation error</p>
          <Pre>{result.compile_error}</Pre>
        </div>
      )}
      {tests.map((t) => {
        const ok = t.verdict === "accepted";
        return (
          <div
            key={t.n}
            className={`rounded-xl border p-3 text-sm ${ok ? "border-emerald-300 bg-emerald-50" : "border-rose-300 bg-rose-50"}`}
          >
            <p className={`font-semibold ${ok ? "text-emerald-700" : "text-rose-700"}`}>
              {ok ? "✓" : "✗"} Test {t.n}
              {t.hidden ? " (hidden)" : ""} - {VERDICT_TEXT[t.verdict] || t.verdict}
              {t.time ? <span className="ml-2 font-normal text-slate-500">{t.time}s</span> : null}
            </p>
            {!t.hidden && (
              <div className="grid gap-2 md:grid-cols-3">
                <div>
                  <p className="mt-1 text-xs font-semibold text-slate-500">Input</p>
                  <Pre>{t.input}</Pre>
                </div>
                <div>
                  <p className="mt-1 text-xs font-semibold text-slate-500">Expected</p>
                  <Pre>{t.expected}</Pre>
                </div>
                <div>
                  <p className="mt-1 text-xs font-semibold text-slate-500">Your output</p>
                  <Pre>{t.output || t.error}</Pre>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
