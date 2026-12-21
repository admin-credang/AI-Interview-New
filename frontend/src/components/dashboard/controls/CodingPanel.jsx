import { useEffect, useState } from "react";
import { Toggle } from "../hiring";
import CodeEditor from "../../coding/CodeEditor";
import { codingError, codingHr, VERDICT_TEXT } from "../../../services/codingService";

/*
 * v112: CODING ASSESSMENT settings for ONE interview (Interview Controls -> Coding).
 * ON / OFF, languages, duration, number of problems, auto evaluation,
 * hidden tests, and the problems with their test cases.
 * Hidden test cases are only visible here (never to the candidate).
 */

const EMPTY_TEST = { input: "", expected_output: "", hidden: false, weight: 1 };
const EXAMPLE = {
  title: "Sum of two numbers",
  description:
    "Read two integers A and B from one line (separated by a space) and print A + B.\n\nConstraints: -10^9 <= A, B <= 10^9",
  difficulty: "easy",
  checker: "trim",
  time_limit: 2,
  starter_code: {},
  tests: [
    { input: "2 3", expected_output: "5", hidden: false, weight: 1 },
    { input: "-4 10", expected_output: "6", hidden: false, weight: 1 },
    { input: "1000000000 1000000000", expected_output: "2000000000", hidden: true, weight: 1 },
    { input: "0 0", expected_output: "0", hidden: true, weight: 1 },
  ],
};
const EXAMPLE_SOLUTION = "a, b = map(int, input().split())\nprint(a + b)\n";

function Field({ label, children, hint }) {
  return (
    <label className="block text-sm">
      <span className="font-semibold text-slate-700">{label}</span>
      {children}
      {hint ? <span className="mt-1 block text-xs text-slate-500">{hint}</span> : null}
    </label>
  );
}

/* v113: every OnlineCompiler.io language - popular first, search, select all */
function LanguagePicker({ all = [], value = [], onChange }) {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const chosen = new Set(value);
  const toggle = (key, on) => onChange(on ? [...value.filter((k) => k !== key), key] : value.filter((k) => k !== key));
  const q = query.trim().toLowerCase();
  const match = (l) => !q || l.label.toLowerCase().includes(q) || l.key.includes(q) || (l.compiler || "").includes(q);
  const popular = all.filter((l) => l.group === "popular" && match(l));
  const more = all.filter((l) => l.group !== "popular" && match(l));
  const box = (l) => (
    <label key={l.key} className="flex items-center gap-1.5 text-sm" title={l.compiler}>
      <input type="checkbox" checked={chosen.has(l.key)} onChange={(e) => toggle(l.key, e.target.checked)} />
      {l.label}
    </label>
  );
  return (
    <div data-testid="language-picker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-semibold text-slate-700">
          Languages the candidate can use <span className="font-normal text-slate-500">({value.length} of {all.length} selected)</span>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <input className="w-48 rounded-lg border border-slate-300 px-2 py-1 text-sm" placeholder="Search language..." value={query}
            onChange={(e) => { setQuery(e.target.value); if (e.target.value) setShowAll(true); }} />
          <button type="button" className="rounded-lg border border-slate-300 px-2 py-1 text-xs font-semibold" onClick={() => onChange(all.map((l) => l.key))}>Select all</button>
          <button type="button" className="rounded-lg border border-slate-300 px-2 py-1 text-xs font-semibold" onClick={() => onChange(all.filter((l) => l.group === "popular").map((l) => l.key))}>Popular only</button>
          <button type="button" className="rounded-lg border border-slate-300 px-2 py-1 text-xs font-semibold" onClick={() => onChange([])}>Clear</button>
        </div>
      </div>
      <p className="mt-3 text-xs font-bold uppercase tracking-wide text-slate-500">Popular</p>
      <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3 lg:grid-cols-5">{popular.map(box)}</div>
      <button type="button" className="mt-3 text-xs font-bold uppercase tracking-wide text-indigo-600" onClick={() => setShowAll((v) => !v)}>
        {showAll ? "▾" : "▸"} All other languages ({more.length})
      </button>
      {showAll && <div className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-3 lg:grid-cols-5">{more.map(box)}</div>}
      {value.length === 0 && <p className="mt-2 text-xs text-rose-600">Choose at least one language (Python, Java, C++ and JavaScript are used if none).</p>}
    </div>
  );
}

function QuestionEditor({ initial, languages, allLanguages = [], onSave, onCancel, onDelete, saving }) {
  const [starterLang, setStarterLang] = useState(languages[0]?.key || "python");
  const [q, setQ] = useState(() => ({ ...EXAMPLE, ...initial, tests: (initial?.tests || EXAMPLE.tests).map((t) => ({ ...t })) }));
  const [refLang, setRefLang] = useState("python");
  const [refCode, setRefCode] = useState(initial?.id ? "" : EXAMPLE_SOLUTION);
  const [check, setCheck] = useState(null);
  const [checking, setChecking] = useState(false);

  // a new problem got its id after the first save (same editor stays open)
  useEffect(() => {
    if (initial?.id && !q.id) setQ((old) => ({ ...old, id: initial.id }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial?.id]);

  const setTest = (i, patch) => setQ((old) => ({ ...old, tests: old.tests.map((t, j) => (j === i ? { ...t, ...patch } : t)) }));

  const runCheck = async () => {
    if (!q.id) {
      setCheck({ error: "Save the problem first, then check it with a correct solution." });
      return;
    }
    setChecking(true);
    setCheck(null);
    try {
      setCheck(await codingHr.check(q.id, { language: refLang, code: refCode }));
    } catch (err) {
      setCheck({ error: codingError(err, "Check failed") });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4 rounded-2xl border border-indigo-200 bg-indigo-50/40 p-4" data-testid="coding-question-editor">
      <div className="grid gap-3 md:grid-cols-[1fr_140px_120px]">
        <Field label="Title">
          <input className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={q.title} onChange={(e) => setQ({ ...q, title: e.target.value })} />
        </Field>
        <Field label="Difficulty">
          <select className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={q.difficulty} onChange={(e) => setQ({ ...q, difficulty: e.target.value })}>
            <option value="easy">Easy</option>
            <option value="medium">Medium</option>
            <option value="hard">Hard</option>
          </select>
        </Field>
        <Field label="Time / test (s)">
          <input type="number" min={1} max={10} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={q.time_limit}
            onChange={(e) => setQ({ ...q, time_limit: Math.max(1, Math.min(10, Number(e.target.value) || 2)) })} />
        </Field>
      </div>
      <Field label="Problem statement" hint="Say how the input is given (stdin) and what to print.">
        <textarea rows={6} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm" value={q.description}
          onChange={(e) => setQ({ ...q, description: e.target.value })} />
      </Field>
      <Field label="Output check">
        <select className="mt-1 w-64 rounded-lg border border-slate-300 px-3 py-2" value={q.checker} onChange={(e) => setQ({ ...q, checker: e.target.value })}>
          <option value="trim">Same text (spaces at the ends ignored)</option>
          <option value="tokens">Same words / numbers (any spacing)</option>
          <option value="exact">Exactly the same</option>
          <option value="float">Numbers with small rounding allowed</option>
          <option value="rows">Same lines in any order</option>
        </select>
      </Field>

      <div>
        <p className="text-sm font-semibold text-slate-700">Test cases</p>
        <p className="text-xs text-slate-500">Visible tests are shown to the candidate as examples. Hidden tests are checked only on Submit.</p>
        <div className="mt-2 space-y-2">
          {q.tests.map((t, i) => (
            <div key={i} className="grid gap-2 rounded-xl border border-slate-200 bg-white p-2 md:grid-cols-[1fr_1fr_auto]">
              <textarea rows={2} placeholder="Input" className="rounded-lg border border-slate-200 px-2 py-1 font-mono text-xs" value={t.input}
                onChange={(e) => setTest(i, { input: e.target.value })} />
              <textarea rows={2} placeholder="Expected output" className="rounded-lg border border-slate-200 px-2 py-1 font-mono text-xs" value={t.expected_output}
                onChange={(e) => setTest(i, { expected_output: e.target.value })} />
              <div className="flex flex-col gap-1 text-xs">
                <label className="flex items-center gap-1">
                  <input type="checkbox" checked={!!t.hidden} onChange={(e) => setTest(i, { hidden: e.target.checked })} /> Hidden
                </label>
                <label className="flex items-center gap-1">
                  Weight
                  <input type="number" min={0.1} step={0.5} className="w-14 rounded border border-slate-200 px-1" value={t.weight ?? 1}
                    onChange={(e) => setTest(i, { weight: Number(e.target.value) || 1 })} />
                </label>
                <button className="text-left text-rose-600" onClick={() => setQ({ ...q, tests: q.tests.filter((_, j) => j !== i) })}>Remove</button>
              </div>
            </div>
          ))}
        </div>
        <button className="mt-2 rounded-lg border border-slate-300 bg-white px-3 py-1 text-xs font-semibold" onClick={() => setQ({ ...q, tests: [...q.tests, { ...EMPTY_TEST }] })}>
          + Add test case
        </button>
      </div>

      <details className="rounded-xl border border-slate-200 bg-white p-3">
        <summary className="cursor-pointer text-sm font-semibold text-slate-700">Starter code (optional)</summary>
        <p className="mt-1 text-xs text-slate-500">Empty = a simple template that reads stdin. Java code must use <code>public class Main</code>.</p>
        <div className="mt-2 space-y-2">
          <select className="rounded-lg border border-slate-300 px-2 py-1 text-sm" value={starterLang} onChange={(e) => setStarterLang(e.target.value)}>
            {languages.map((l) => (
              <option key={l.key} value={l.key}>
                {l.label}{q.starter_code?.[l.key] ? " (custom)" : ""}
              </option>
            ))}
          </select>
          <textarea rows={5} className="w-full rounded-lg border border-slate-200 px-2 py-1 font-mono text-xs"
            placeholder="Empty = the default template for this language"
            value={q.starter_code?.[starterLang] || ""}
            onChange={(e) => setQ({ ...q, starter_code: { ...(q.starter_code || {}), [starterLang]: e.target.value } })} />
        </div>
      </details>

      <div className="flex flex-wrap gap-2">
        <button data-testid="coding-q-save" disabled={saving} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60" onClick={() => onSave(q)}>
          {saving ? "Saving..." : "Save problem"}
        </button>
        <button className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm" onClick={onCancel}>Close</button>
        {q.id && onDelete ? (
          <button className="ml-auto rounded-lg border border-rose-300 bg-white px-4 py-2 text-sm text-rose-700" onClick={() => onDelete(q)}>Delete</button>
        ) : null}
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-3">
        <p className="text-sm font-semibold text-slate-700">Check the tests with a correct solution</p>
        <p className="text-xs text-slate-500">Runs your solution on every test (hidden ones too) so you know the expected outputs are right.</p>
        <div className="mt-2 flex items-center gap-2">
          <select className="rounded-lg border border-slate-300 px-2 py-1 text-sm" value={refLang} onChange={(e) => setRefLang(e.target.value)}>
            {allLanguages.map((l) => <option key={l.key} value={l.key}>{l.label}</option>)}
          </select>
          <button disabled={checking} className="rounded-lg bg-slate-800 px-3 py-1 text-sm font-semibold text-white disabled:opacity-60" onClick={runCheck}>
            {checking ? "Checking..." : "Check solution"}
          </button>
        </div>
        <div className="mt-2">
          <CodeEditor value={refCode} onChange={setRefCode} language={allLanguages.find((l) => l.key === refLang)?.monaco || "plaintext"} height={180} />
        </div>
        {check?.error && <p className="mt-2 text-sm text-amber-700">{check.error}</p>}
        {check && !check.error && (
          <p className={`mt-2 text-sm font-semibold ${check.verdict === "accepted" ? "text-emerald-700" : "text-rose-700"}`}>
            {check.passed}/{check.total} tests passed - {VERDICT_TEXT[check.verdict] || check.verdict}
            {check.compile_error ? ` - ${check.compile_error.slice(0, 200)}` : ""}
          </p>
        )}
      </div>
    </div>
  );
}

export default function CodingPanel({ interviewId }) {
  const [data, setData] = useState(null);
  const [settings, setSettings] = useState(null);
  const [editing, setEditing] = useState(null); // question object or {} for new
  const [editKey, setEditKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState({ ok: "", err: "" });

  const load = async () => {
    try {
      const res = await codingHr.settings(interviewId);
      setData(res);
      setSettings(res.settings);
    } catch (err) {
      setMsg({ ok: "", err: codingError(err, "Could not load coding settings") });
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interviewId]);

  const save = async (next) => {
    setSaving(true);
    setMsg({ ok: "", err: "" });
    try {
      const res = await codingHr.saveSettings(interviewId, next);
      setSettings(res.settings);
      setMsg({ ok: "Coding settings saved.", err: "" });
    } catch (err) {
      setMsg({ ok: "", err: codingError(err, "Could not save") });
    } finally {
      setSaving(false);
    }
  };

  const saveQuestion = async (q) => {
    setSaving(true);
    setMsg({ ok: "", err: "" });
    const body = {
      title: q.title,
      description: q.description,
      difficulty: q.difficulty,
      starter_code: q.starter_code || {},
      tests: q.tests,
      checker: q.checker,
      time_limit: q.time_limit,
    };
    try {
      const saved = q.id ? await codingHr.editQuestion(q.id, body) : await codingHr.addQuestion(interviewId, body);
      setEditing(saved);
      setMsg({ ok: "Problem saved.", err: "" });
      await load();
    } catch (err) {
      setMsg({ ok: "", err: codingError(err, "Could not save the problem") });
    } finally {
      setSaving(false);
    }
  };

  const deleteQuestion = async (q) => {
    try {
      await codingHr.deleteQuestion(q.id);
      setEditing(null);
      await load();
    } catch (err) {
      setMsg({ ok: "", err: codingError(err, "Could not delete") });
    }
  };

  if (!data || !settings) {
    return <p className="p-4 text-sm text-slate-500">{msg.err || "Loading coding settings..."}</p>;
  }

  const questions = data.questions || [];
  const set = (patch) => setSettings((old) => ({ ...old, ...patch }));

  return (
    <div className="space-y-5 p-1" data-testid="coding-panel">
      {!data.configured && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          <b>Code runner not connected.</b> Add <code>ONLINECOMPILER_API_KEY=your_key</code> to the backend <code>.env</code> and
          restart the backend. Until then candidates can write and submit code, but it cannot be run or scored.
        </div>
      )}

      <div className="flex items-center justify-between rounded-2xl border border-slate-200 bg-white p-4">
        <div>
          <p className="font-semibold text-slate-900">Coding assessment</p>
          <p className="text-xs text-slate-500">After the AI questions the candidate solves coding problems in CodePad (same interview, monitoring and recording stay on).</p>
        </div>
        <Toggle checked={!!settings.enabled} label="Coding assessment" onChange={(v) => save({ ...settings, enabled: v })} disabled={saving} />
      </div>

      <div className="grid gap-4 rounded-2xl border border-slate-200 bg-white p-4 md:grid-cols-2">
        <div className="md:col-span-2" data-testid="question-mode">
          <p className="text-sm font-semibold text-slate-700">How problems are chosen for each candidate</p>
          <div className="mt-2 grid gap-2 md:grid-cols-3">
            {[
              ["ai_pick", "AI picks from my problems", "AI reads the candidate's interview answers (skills, level) and picks the best-fitting problems from your list. Add more problems than 'Problems to give'."],
              ["ai_generate", "AI creates problems from the answers", "AI writes new problems for each candidate. Test outputs come from running AI's reference solution, so they are always consistent. Your list is used if AI fails."],
              ["fixed", "Same problems for everyone", "The first problems of your list, in order."],
            ].map(([key, label, hint]) => (
              <label
                key={key}
                className={`cursor-pointer rounded-xl border p-3 text-sm ${settings.question_mode === key ? "border-indigo-500 bg-indigo-50" : "border-slate-200 bg-white"}`}
              >
                <span className="flex items-center gap-2 font-semibold text-slate-800">
                  <input type="radio" name="question_mode" checked={settings.question_mode === key} onChange={() => set({ question_mode: key })} />
                  {label}
                </span>
                <span className="mt-1 block text-xs text-slate-500">{hint}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="md:col-span-2">
          <LanguagePicker all={data.languages} value={settings.languages} onChange={(languages) => set({ languages })} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Duration (minutes)">
            <input type="number" min={5} max={180} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={settings.duration_min}
              onChange={(e) => set({ duration_min: Number(e.target.value) || 30 })} />
          </Field>
          <Field label="Problems to give">
            <input type="number" min={1} max={10} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2" value={settings.questions_count}
              onChange={(e) => set({ questions_count: Number(e.target.value) || 1 })} />
          </Field>
        </div>
        {[
          ["auto_evaluate", "Auto evaluation", "Score every Submit on all test cases right away"],
          ["hidden_tests", "Use hidden test cases", "Hidden tests are judged on Submit; the candidate never sees them"],
          ["custom_input", "Candidate can run with own input", ""],
          ["block_paste", "Block pasting code from outside", "Code copied from ChatGPT / websites cannot be pasted (copy-paste inside the editor still works)"],
          ["block_copy_question", "Block copying the problem text", "Stops copying the question to search it online; each try is recorded"],
          ["require_fullscreen", "Full screen required", "The test runs in full screen; leaving it is recorded"],
        ].map(([key, label, hint]) => (
          <div key={key} className="flex items-center justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-slate-700">{label}</p>
              {hint ? <p className="text-xs text-slate-500">{hint}</p> : null}
            </div>
            <Toggle checked={!!settings[key]} label={label} onChange={(v) => set({ [key]: v })} />
          </div>
        ))}
        <Field
          label="Leaving the test: submit automatically after"
          hint="Switching to another tab / app is recorded with a photo of the shared screen. 0 = never submit automatically."
        >
          <div className="mt-1 flex items-center gap-2">
            <input type="number" min={0} max={20} className="w-24 rounded-lg border border-slate-300 px-3 py-2" value={settings.max_tab_leaves ?? 3}
              data-testid="max-tab-leaves"
              onChange={(e) => set({ max_tab_leaves: Math.max(0, Math.min(20, Number(e.target.value) || 0)) })} />
            <span className="text-sm text-slate-600">time(s)</span>
          </div>
        </Field>
        <div className="md:col-span-2">
          <button data-testid="coding-settings-save" disabled={saving} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60" onClick={() => save(settings)}>
            {saving ? "Saving..." : "Save coding settings"}
          </button>
        </div>
      </div>

      {(msg.ok || msg.err) && <p className={`text-sm ${msg.err ? "text-rose-600" : "text-emerald-700"}`}>{msg.err || msg.ok}</p>}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="font-semibold text-slate-900">Problems ({questions.length})</p>
          <button data-testid="coding-add" className="rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-sm font-semibold text-indigo-700" onClick={() => {
              setEditing({});
              setEditKey((k) => k + 1);
            }}>
            + Add problem
          </button>
        </div>
        {questions.length === 0 && !editing && (
          <p className="rounded-xl border border-dashed border-slate-300 p-4 text-sm text-slate-500">
            No problems yet. Press <b>Add problem</b> - an example (sum of two numbers) is filled in to start from.
          </p>
        )}
        {questions.map((q, i) => (
          <div key={q.id} className="flex items-center justify-between rounded-xl border border-slate-200 bg-white p-3 text-sm">
            <div>
              <b>{i + 1}. {q.title}</b> <span className="text-xs capitalize text-slate-500">({q.difficulty})</span>
              <p className="text-xs text-slate-500">
                {q.tests.filter((t) => !t.hidden).length} example test(s), {q.tests.filter((t) => t.hidden).length} hidden
                {i >= settings.questions_count ? " - not given (raise 'Problems to give')" : ""}
              </p>
            </div>
            <button className="rounded-lg border border-slate-300 px-3 py-1 text-xs font-semibold" onClick={() => {
              setEditing(q);
              setEditKey((k) => k + 1);
            }}>Edit</button>
          </div>
        ))}
        {editing && (
          <QuestionEditor
            key={editKey}
            initial={editing.id ? editing : null}
            languages={data.languages.filter((l) => settings.languages.includes(l.key))}
            allLanguages={data.languages}
            saving={saving}
            onSave={saveQuestion}
            onCancel={() => setEditing(null)}
            onDelete={deleteQuestion}
          />
        )}
      </div>
    </div>
  );
}
