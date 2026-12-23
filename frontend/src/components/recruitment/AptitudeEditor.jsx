// Client Settings -> Aptitude test: one test per job (questions, time, pass mark, on/off).
import { useCallback, useEffect, useState } from "react";
import { Card, EmptyState } from "../ui";
import { IconFileText } from "../dashboard/icons";
import { ErrorBox, Loading, inputCls } from "./common";
import { errorText } from "../../services/companyService";
import { aptitudeService } from "../../services/recruitFlowService";

const newId = () => `q${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const blank = (category) => ({ id: newId(), category, text: "", options: ["", "", "", ""], answer: 0, explanation: "", source: "hr", checked: true });

function Question({ q, n, categories, onChange, onRemove }) {
  const set = (p) => onChange({ ...q, ...p });
  const setOption = (i, v) => set({ options: q.options.map((o, j) => (j === i ? v : o)) });
  const dropOption = (i) => set({ options: q.options.filter((_, j) => j !== i), answer: q.answer === i ? 0 : q.answer > i ? q.answer - 1 : q.answer });
  const waiting = q.source === "ai" && !q.checked;
  return (
    <li className={`rounded-xl border p-4 ${waiting ? "border-amber-300 bg-amber-50/40" : "border-slate-200"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <b className="text-sm text-navy-900">Question {n}</b>
        <select aria-label={`Question ${n} type`} className={`${inputCls} max-w-[180px]`} value={q.category} onChange={(e) => set({ category: e.target.value })}>
          {[...new Set([...categories, q.category])].map((c) => <option key={c}>{c}</option>)}
        </select>
        {waiting && <span className="ui-pill bg-amber-100 text-amber-800">Written by AI, not checked</span>}
        <button data-plain type="button" className="ml-auto text-xs font-semibold text-rose-600" onClick={onRemove}>Remove</button>
      </div>
      <textarea aria-label={`Question ${n}`} rows={2} maxLength={1000} className={`${inputCls} mt-3`} value={q.text} onChange={(e) => set({ text: e.target.value })} placeholder="Type the question" />
      <fieldset className="mt-3 space-y-2">
        <legend className="text-xs font-semibold text-slate-500">Options. Select the correct one.</legend>
        {q.options.map((o, i) => (
          <div key={i} className="flex items-center gap-2">
            <input type="radio" name={`ans-${q.id}`} aria-label={`Option ${i + 1} is correct`} checked={q.answer === i} onChange={() => set({ answer: i })} />
            <input aria-label={`Question ${n} option ${i + 1}`} maxLength={300} className={`${inputCls} ${q.answer === i ? "ring-1 ring-emerald-400" : ""}`} value={o} onChange={(e) => setOption(i, e.target.value)} placeholder={`Option ${i + 1}`} />
            {q.options.length > 2 && <button data-plain type="button" aria-label={`Remove option ${i + 1}`} className="px-1 text-slate-400 hover:text-rose-600" onClick={() => dropOption(i)}>×</button>}
          </div>
        ))}
        {q.options.length < 6 && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => set({ options: [...q.options, ""] })}>+ Option</button>}
      </fieldset>
      {q.explanation && <p className="mt-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600"><b>AI's working:</b> {q.explanation}</p>}
      {q.source === "ai" && <label className="mt-3 flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={q.checked} onChange={(e) => set({ checked: e.target.checked })} /> I checked that the selected answer is right</label>}
    </li>
  );
}

export default function AptitudeEditor({ jobs, readOnly }) {
  const [jobId, setJobId] = useState(jobs[0]?.id || "");
  const [t, setT] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [ai, setAi] = useState({ count: 10, categories: null });

  const load = useCallback((id) => {
    setT(null); setErr(""); setOk(""); setDirty(false);
    if (id) aptitudeService.test(id).then((x) => { setT(x); setAi((a) => ({ ...a, categories: x.categories })); }).catch((x) => setErr(errorText(x)));
  }, []);
  useEffect(() => { load(jobId); }, [jobId, load]);

  if (!jobs.length) return <EmptyState icon={IconFileText} title="No jobs yet">Create a job first. Each job has its own aptitude test.</EmptyState>;
  const change = (p) => { setT((x) => ({ ...x, ...p })); setDirty(true); setOk(""); };
  const setQ = (i, q) => change({ questions: t.questions.map((x, j) => (j === i ? q : x)) });
  const pick = (id) => { if (!dirty || window.confirm("Leave without saving your changes?")) setJobId(id); };

  const save = async (enabled) => {
    setBusy("save"); setErr(""); setOk("");
    const { duration_min, pass_mark, link_days, questions } = t;
    try {
      const x = await aptitudeService.saveTest(jobId, { enabled, duration_min: Number(duration_min), pass_mark: Number(pass_mark), link_days: Number(link_days), questions });
      setT(x); setDirty(false);
      setOk(enabled ? "Saved. The Aptitude Test round is on for this job, after Resume Screening." : "Saved. The Aptitude Test round is off for this job.");
    } catch (x) { setErr(errorText(x)); }
    setBusy("");
  };
  const draft = async () => {
    setBusy("ai"); setErr(""); setOk("");
    try {
      const r = await aptitudeService.draft(jobId, { count: Number(ai.count), categories: ai.categories, avoid: t.questions.map((q) => q.text).filter(Boolean).slice(-60) });
      change({ questions: [...t.questions, ...r.questions] });
      setOk(`${r.questions.length} questions added. Check each answer, then save.`);
    } catch (x) { setErr(errorText(x)); }
    setBusy("");
  };
  const copyFrom = async (id) => {
    if (!id) return;
    try {
      const x = await aptitudeService.test(id);
      if (!x.questions.length) { setErr("That job has no questions yet."); return; }
      change({ questions: [...t.questions, ...x.questions.map((q) => ({ ...q, id: newId() }))] }); setErr("");
    } catch (x) { setErr(errorText(x)); }
  };
  const unchecked = t?.questions.filter((q) => q.source === "ai" && !q.checked).length || 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="ap-job" className="text-sm font-semibold text-slate-600">Test for</label>
        <select id="ap-job" className={`${inputCls} max-w-xs`} value={jobId} onChange={(e) => pick(e.target.value)}>{jobs.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}</select>
        {t && <span className={`ui-pill ${t.enabled ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`}>{t.enabled ? "On" : "Off"}</span>}
      </div>
      <ErrorBox>{err}</ErrorBox>
      {ok && <div role="status" className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{ok}</div>}
      {!t ? !err && <Loading /> : (
        <fieldset disabled={readOnly || Boolean(busy)} className="space-y-6">
          <Card title="Test settings" description="The candidate gets a link by e-mail and takes the test once, without signing in.">
            <div className="grid gap-4 sm:grid-cols-3">
              {[["duration_min", "Time limit (minutes)", 5, 180], ["pass_mark", "Pass mark (%)", 1, 100], ["link_days", "Link works for (days)", 1, 30]].map(([k, l, min, max]) => (
                <div key={k}><label htmlFor={`ap-${k}`} className="mb-1 block text-xs font-semibold text-slate-600">{l}</label>
                  <input id={`ap-${k}`} type="number" min={min} max={max} className={inputCls} value={t[k]} onChange={(e) => change({ [k]: e.target.value })} /></div>
              ))}
            </div>
          </Card>

          {!readOnly && (
            <Card title="Add questions with AI" description="AI can make mistakes, so every answer has to be checked before the test can be switched on.">
              <div className="flex flex-wrap items-end gap-4">
                <div><label htmlFor="ap-count" className="mb-1 block text-xs font-semibold text-slate-600">How many (up to 20)</label>
                  <input id="ap-count" type="number" min="1" max="20" className={`${inputCls} max-w-[110px]`} value={ai.count} onChange={(e) => setAi({ ...ai, count: e.target.value })} /></div>
                <div className="flex flex-wrap gap-3 pb-2">
                  {t.categories.map((c) => (
                    <label key={c} className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={ai.categories?.includes(c) || false}
                      onChange={(e) => setAi({ ...ai, categories: e.target.checked ? [...ai.categories, c] : ai.categories.filter((x) => x !== c) })} /> {c}</label>
                  ))}
                </div>
                <button type="button" className="ui-btn" disabled={!ai.categories?.length || !Number(ai.count)} onClick={draft}>{busy === "ai" ? "Writing questions…" : "Write questions"}</button>
              </div>
            </Card>
          )}

          <Card title={`Questions (${t.questions.length})`} description="Each candidate gets the questions and options in a different order."
            action={jobs.length > 1 && !readOnly ? (
              <select aria-label="Copy questions from another job" className={`${inputCls} max-w-[210px]`} value="" onChange={(e) => copyFrom(e.target.value)}>
                <option value="">Copy from another job…</option>{jobs.filter((j) => j.id !== jobId).map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
              </select>) : null}>
            {t.questions.length === 0 && <p className="text-sm text-slate-500">No questions yet.</p>}
            <ol className="space-y-4">
              {t.questions.map((q, i) => <Question key={q.id} q={q} n={i + 1} categories={t.categories} onChange={(x) => setQ(i, x)} onRemove={() => change({ questions: t.questions.filter((_, j) => j !== i) })} />)}
            </ol>
            {!readOnly && t.questions.length < 100 && <button data-plain type="button" className="ui-btn-ghost mt-4" onClick={() => change({ questions: [...t.questions, blank(t.categories[0])] })}>+ Add a question</button>}
          </Card>

          {!readOnly && (
            <div className="flex flex-wrap items-center justify-end gap-3">
              <span className="mr-auto text-sm text-slate-600">{unchecked ? `${unchecked} AI question(s) still to check.` : dirty ? "Not saved yet." : ""}</span>
              {t.enabled ? <>
                <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => save(false)}>Switch off</button>
                <button type="button" className="ui-btn" onClick={() => save(true)}>{busy === "save" ? "Saving…" : "Save"}</button>
              </> : <>
                <button data-plain type="button" className="ui-btn-ghost" onClick={() => save(false)}>Save as draft</button>
                <button type="button" className="ui-btn disabled:cursor-not-allowed disabled:opacity-50" disabled={!t.questions.length || unchecked > 0} onClick={() => save(true)}>{busy === "save" ? "Saving…" : "Save and switch on"}</button>
              </>}
            </div>
          )}
        </fieldset>
      )}
    </div>
  );
}
