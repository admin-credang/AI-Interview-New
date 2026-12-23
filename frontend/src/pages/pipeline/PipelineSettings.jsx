// v125 Phase 4 + 5: stage editor - company default pipeline or a job's own pipeline, with stage automation
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Card, PageHeader } from "../../components/ui";
import { IconSettings } from "../../components/dashboard/icons";
import { ErrorBox, Loading, inputCls, useCompanies } from "../../components/recruitment/common";
import { STAGE_TONE } from "../../components/recruitment/flow";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";
import { STAGE_ACTIONS, STAGE_KINDS, aiInboxService, pipelineService } from "../../services/recruitFlowService";

const COLORS = Object.keys(STAGE_TONE);
const FIXED = ["applied", "offer", "onboarding", "hired", "rejected"];
// where the pass mark of a scored round is kept
const PASS_FIELD = { applied: "auto_advance_score", ai_interview: "pass_score", assignment: "pass_score" };

// embedded: shown inside Client Settings for one company, with its own job picker
export function RoundsEditor({ embeddedCompany = "", jobs = [], readOnly = false }) {
  const embedded = Boolean(embeddedCompany);
  const [params, setParams] = useSearchParams();
  const [pickedJob, setPickedJob] = useState("");
  const jobId = embedded ? pickedJob : params.get("job") || "";
  const { companies } = useCompanies();
  const [companyId, setCompanyId] = useState(embeddedCompany || params.get("company") || "");
  const [job, setJob] = useState(null);
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [ivs, setIvs] = useState([]);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null);

  useEffect(() => { aiInboxService.aiInterviews().then(setIvs).catch(() => setIvs([])); }, []);
  useEffect(() => {
    if (jobId) jobService.get(jobId).then((j) => { setJob(j); setCompanyId(j.company_id); }).catch((x) => setErr(errorText(x)));
    else setJob(null);
  }, [jobId]);
  useEffect(() => { if (!companyId && !jobId && companies?.length) setCompanyId(companies[0].id); }, [companies, companyId, jobId]);
  useEffect(() => {
    if (!jobId && !companyId) return;
    pipelineService.stages(jobId ? { job_id: jobId } : { company_id: companyId })
      .then((d) => { setData(d); setRows(d.stages.map((s) => ({ ...s, automation: { ...s.automation } }))); setErr(""); })
      .catch((x) => setErr(errorText(x)));
  }, [jobId, companyId]);

  const upd = (i, patch) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const auto = (i, patch) => upd(i, { automation: { ...rows[i].automation, ...patch } });
  const moveRow = (i, d) => {
    const j = i + d;
    if (j < 1 || j >= rows.length) return;
    const next = rows.slice(); [next[i], next[j]] = [next[j], next[i]]; setRows(next);
  };
  const add = () => {
    const at = Math.max(1, rows.findIndex((r) => r.kind === "offer"));
    const next = rows.slice();
    next.splice(at, 0, { key: null, name: "New round", kind: "interview", color: "indigo", automation: { action: "schedule_interview", notify_candidate: true } });
    setRows(next); setOpen(at);
  };
  const save = async (asJob) => {
    setBusy(true); setSaved(""); setErr("");
    try {
      const d = await pipelineService.saveStages({ company_id: companyId, job_id: asJob ? jobId : null, stages: rows.map(({ key, name, kind, color, automation }) => ({ key, name, kind, color, automation })) });
      setData(d); setRows(d.stages); setSaved(asJob ? "Saved for this job." : "Saved as the company pipeline."); setOpen(null);
    } catch (x) { setErr(errorText(x)); }
    setBusy(false);
  };
  const reset = async () => {
    if (!window.confirm("Use the company pipeline for this job again?")) return;
    try { await pipelineService.resetJob(jobId); const d = await pipelineService.stages({ job_id: jobId }); setData(d); setRows(d.stages); setSaved("This job now uses the company pipeline."); }
    catch (x) { setErr(errorText(x)); }
  };

  if (!data) return err ? <ErrorBox>{err}</ErrorBox> : <Loading />;
  return (
    <div className="space-y-6">
      {embedded ? (
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor="ps-scope" className="text-sm font-semibold text-slate-600">Rounds for</label>
          <select id="ps-scope" className={`${inputCls} max-w-xs`} value={pickedJob} onChange={(e) => { setSaved(""); setOpen(null); setPickedJob(e.target.value); }}>
            <option value="">Every job in this company</option>
            {jobs.map((j) => <option key={j.id} value={j.id}>Only {j.title}</option>)}
          </select>
          {jobId && <span className="text-sm text-slate-500">{data.job_own ? "This job has its own rounds." : "This job uses the company rounds until you save."}</span>}
        </div>
      ) : (
        <PageHeader eyebrow={jobId ? `Pipeline · ${job?.title || ""}` : "Pipeline"} title="Stages & automation" icon={IconSettings}
        description={jobId ? (data.job_own ? "This job has its own stages." : "This job uses the company pipeline. Save for this job to customise it.") : "The default pipeline for every job in the company."}
        actions={jobId ? <Link to={`/dashboard/pipeline?job=${jobId}`} className="ui-btn-ghost">Back to board</Link> : null} />
      )}
      {!embedded && !jobId && companies?.length > 1 && (
        <div><label htmlFor="ps-co" className="mr-2 text-sm font-semibold text-slate-600">Company</label>
          <select id="ps-co" className={`${inputCls} inline-block max-w-xs`} value={companyId} onChange={(e) => { setCompanyId(e.target.value); setParams({ company: e.target.value }); }}>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select></div>
      )}
      <ErrorBox>{err}</ErrorBox>
      {saved && <div className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{saved}</div>}
      <Card title="Stages" description="Applied, Offer, Onboarding, Hired and Closed are fixed. Add, remove or reorder the rounds in between. The Aptitude Test has its own tab and comes after Resume Screening. Closing a candidate and sending an offer always wait for a person.">
        <fieldset disabled={readOnly} className="contents">
        <ol className="space-y-2">
          {rows.map((r, i) => (
            <li key={r.key || `new-${i}`} className="rounded-xl border border-slate-200">
              <div className="flex flex-wrap items-center gap-2 p-3">
                <span className={`h-3 w-3 rounded-full ${STAGE_TONE[r.color] || "bg-slate-400"}`} />
                <label className="sr-only" htmlFor={`st-name-${i}`}>Stage name</label>
                <input id={`st-name-${i}`} className={`${inputCls} max-w-[220px]`} value={r.name} onChange={(e) => upd(i, { name: e.target.value })} />
                <label className="sr-only" htmlFor={`st-kind-${i}`}>Stage type</label>
                {FIXED.includes(r.kind) ? <span id={`st-kind-${i}`} className="ui-pill bg-slate-100 text-slate-600">Fixed stage</span> : (
                <select id={`st-kind-${i}`} className={`${inputCls} max-w-[180px]`} value={r.kind} disabled={FIXED.includes(r.kind)} onChange={(e) => upd(i, { kind: e.target.value })}>
                  {STAGE_KINDS.filter(([k]) => k === r.kind || !FIXED.includes(k)).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
                )}
                {PASS_FIELD[r.kind] && (
                  <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">Pass mark
                    <input type="number" min="0" max="100" aria-label={`${r.name} pass mark`} className="w-16 rounded-lg border border-slate-200 px-2 py-1 text-sm" value={r.automation?.[PASS_FIELD[r.kind]] ?? (r.kind === "applied" ? 70 : 60)} onChange={(e) => auto(i, { [PASS_FIELD[r.kind]]: e.target.value })} />
                  </label>
                )}
                {!FIXED.includes(r.kind) && <span className="text-xs text-slate-500">{(STAGE_ACTIONS.find(([k]) => k === (r.automation?.action || "none")) || [])[1]}</span>}
                <span className="ml-auto flex gap-1">
                  {!FIXED.includes(r.kind) && <>
                  <button data-plain type="button" aria-label="Move up" className="ui-btn-ghost px-2" disabled={i <= 1 || FIXED.includes(r.kind) || FIXED.includes(rows[i - 1].kind)} onClick={() => moveRow(i, -1)}>↑</button>
                  <button data-plain type="button" aria-label="Move down" className="ui-btn-ghost px-2" disabled={FIXED.includes(r.kind) || FIXED.includes(rows[i + 1]?.kind)} onClick={() => moveRow(i, 1)}>↓</button>
                  </>}
                  <button data-plain type="button" className="ui-btn-ghost" onClick={() => setOpen(open === i ? null : i)}>{open === i ? "Done" : "Automation"}</button>
                  {!FIXED.includes(r.kind) && <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>}
                </span>
              </div>
              {open === i && (
                <div className="grid gap-3 border-t border-slate-100 bg-slate-50/60 p-3 sm:grid-cols-2">
                  <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-act-${i}`}>When a candidate enters</label>
                    <select id={`a-act-${i}`} className={inputCls} value={r.automation?.action || "none"} onChange={(e) => auto(i, { action: e.target.value })}>
                      {STAGE_ACTIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select></div>
                  <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-col-${i}`}>Colour</label>
                    <select id={`a-col-${i}`} className={inputCls} value={r.color || "slate"} onChange={(e) => upd(i, { color: e.target.value })}>{COLORS.map((c) => <option key={c}>{c}</option>)}</select></div>
                  {r.automation?.action === "send_ai_interview" && <>
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-iv-${i}`}>AI interview</label>
                      <select id={`a-iv-${i}`} className={inputCls} value={r.automation.interview_id || ""} onChange={(e) => auto(i, { interview_id: e.target.value })}>
                        <option value="">Choose…</option>{ivs.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
                      </select></div>
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-ps-${i}`}>Pass mark (AI score %)</label>
                      <input id={`a-ps-${i}`} type="number" min="0" max="100" className={inputCls} value={r.automation.pass_score ?? 60} onChange={(e) => auto(i, { pass_score: e.target.value })} /></div>
                    <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={r.automation.require_approval !== false} onChange={(e) => auto(i, { require_approval: e.target.checked })} /> Wait for my approval before sending (recommended)</label>
                  </>}
                  {r.kind === "applied" && <>
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-hi-${i}`}>Suggest shortlist at match ≥</label>
                      <input id={`a-hi-${i}`} type="number" min="0" max="100" className={inputCls} value={r.automation.auto_advance_score ?? 70} onChange={(e) => auto(i, { auto_advance_score: e.target.value })} /></div>
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-lo-${i}`}>Flag weak match below</label>
                      <input id={`a-lo-${i}`} type="number" min="0" max="100" className={inputCls} value={r.automation.reject_below ?? 30} onChange={(e) => auto(i, { reject_below: e.target.value })} /></div>
                  </>}
                  {r.automation?.action === "send_assignment" && <>
                    <div className="sm:col-span-2"><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-br-${i}`}>Assignment brief</label>
                      <textarea id={`a-br-${i}`} rows={3} className={inputCls} value={r.automation.brief || ""} onChange={(e) => auto(i, { brief: e.target.value })} placeholder="What to build, how to submit, what you'll look at" /></div>
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-dd-${i}`}>Due in (days)</label>
                      <input id={`a-dd-${i}`} type="number" min="1" max="60" className={inputCls} value={r.automation.due_days ?? 3} onChange={(e) => auto(i, { due_days: e.target.value })} /></div>
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-pm-${i}`}>Pass mark (review score %)</label>
                      <input id={`a-pm-${i}`} type="number" min="0" max="100" className={inputCls} value={r.automation.pass_score ?? 60} onChange={(e) => auto(i, { pass_score: e.target.value })} /></div>
                    <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={r.automation.require_approval !== false} onChange={(e) => auto(i, { require_approval: e.target.checked })} /> Wait for my approval before sending (Autopilot sends it straight away)</label>
                  </>}
                  {r.automation?.action === "schedule_interview" && (
                    <div><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-ik-${i}`}>Round type</label>
                      <select id={`a-ik-${i}`} className={inputCls} value={r.automation.interview_kind || "technical"} onChange={(e) => auto(i, { interview_kind: e.target.value })}>
                        {["technical", "hr", "coding", "managerial", "other"].map((k) => <option key={k}>{k}</option>)}
                      </select></div>
                  )}
                  {r.kind !== "rejected" && <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={!!r.automation?.notify_candidate} onChange={(e) => auto(i, { notify_candidate: e.target.checked })} /> E-mail the candidate when they reach this stage</label>}
                  {(r.automation?.notify_candidate || r.automation?.action === "send_email") && r.kind !== "rejected" && <>
                    <div className="sm:col-span-2"><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-sub-${i}`}>E-mail subject</label>
                      <input id={`a-sub-${i}`} className={inputCls} value={r.automation.email_subject || ""} onChange={(e) => auto(i, { email_subject: e.target.value })} placeholder="Your application moved to {stage}" /></div>
                    <div className="sm:col-span-2"><label className="mb-1 block text-xs font-semibold text-slate-600" htmlFor={`a-body-${i}`}>E-mail text · use {"{name} {job} {company} {stage}"}</label>
                      <textarea id={`a-body-${i}`} rows={3} className={inputCls} value={r.automation.email_body || ""} onChange={(e) => auto(i, { email_body: e.target.value })} placeholder="Hi {name}, good news - your application for {job} moved to {stage}." /></div>
                  </>}
                </div>
              )}
            </li>
          ))}
        </ol>
        <div className="mt-4 flex flex-wrap gap-2">
          <button data-plain type="button" className="ui-btn-ghost" onClick={add}>+ Add round</button>
          <span className="ml-auto flex flex-wrap gap-2">
            {jobId && data.job_own && <button data-plain type="button" className="ui-btn-ghost" onClick={reset}>Use company pipeline</button>}
            {jobId && <button data-plain type="button" className="ui-btn-ghost" disabled={busy} onClick={() => window.confirm("Use these stages as the default for every job in the company? Jobs with their own stages keep them.") && save(false)}>Save as company default</button>}
            {jobId ? <button type="button" className="ui-btn" disabled={busy} onClick={() => save(true)}>Save for this job</button>
              : <button type="button" className="ui-btn" disabled={busy} onClick={() => save(false)}>Save company pipeline</button>}
          </span>
        </div>
        </fieldset>
      </Card>
    </div>
  );
}

export default function PipelineSettings() {
  return <RoundsEditor />;
}
