// v125 Phase 4: pipeline board - drag a candidate card to another stage (history, e-mail, automation)
import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { EmptyState, PageHeader } from "../../components/ui";
import { IconLayers, IconSettings, IconSparkles } from "../../components/dashboard/icons";
import { ErrorBox, Loading, MatchBadge, fmtDateTime, inputCls } from "../../components/recruitment/common";
import { MoveDialog, STAGE_TONE } from "../../components/recruitment/flow";
import ImportExisting from "../../components/recruitment/ImportExisting";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";
import { aiInboxService, pipelineService, settingsService } from "../../services/recruitFlowService";

export default function PipelineBoard() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const jobId = params.get("job") || "";
  const [jobs, setJobs] = useState(null);
  const [board, setBoard] = useState(null);
  const [err, setErr] = useState("");
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  const [move, setMove] = useState(null);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [autopilot, setAutopilot] = useState(null);
  const [cycling, setCycling] = useState(false);

  useEffect(() => {
    jobService.list({}).then((j) => {
      setJobs(j);
      // default: the open job with the most candidates
      const pick = [...j].sort((a, b) => (b.status === "open") - (a.status === "open") || (b.applications_count || 0) - (a.applications_count || 0))[0];
      if (!jobId && pick) setParams({ job: pick.id }, { replace: true });
    }).catch((x) => setErr(errorText(x)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(() => {
    if (!jobId) return;
    pipelineService.board(jobId).then((b) => { setBoard(b); setErr(""); }).catch((x) => setErr(errorText(x)));
  }, [jobId]);
  useEffect(() => { setBoard(null); load(); }, [load]);
  useEffect(() => {
    if (board?.job?.company_id) settingsService.get(board.job.company_id).then((s) => setAutopilot(s.autopilot)).catch(() => setAutopilot(null));
  }, [board?.job?.company_id]);
  const cycle = async () => {
    setCycling(true);
    try {
      const r = await settingsService.runCycle(board?.job?.company_id);
      setMsg(`AI cycle: ${r.ai_results} AI result(s) updated, ${r.autopilot_moves} Autopilot move(s), ${r.reminders_sent} reminder(s) sent. Check AI Inbox for anything that needs you.`);
      load();
    } catch (x) { setErr(errorText(x)); }
    setCycling(false);
  };

  const screen = async () => {
    try { const r = await aiInboxService.screenJob(jobId); setMsg(`AI screening made ${r.suggestions} suggestion(s). Review them in AI Inbox.`); }
    catch (x) { setErr(errorText(x)); }
  };

  if (jobs === null) return err ? <ErrorBox>{err}</ErrorBox> : <Loading />;
  const stages = board?.columns || [];
  const match = (a) => !q || `${a.name} ${a.email} ${a.title || ""}`.toLowerCase().includes(q.toLowerCase());
  const total = stages.reduce((n, c) => n + c.applications.length, 0);

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="Pipeline" icon={IconLayers}
        description="Drag candidates between stages. Every move is saved in the history; stage automations run on entry."
        actions={jobId ? <>
          <button type="button" className="ui-btn" disabled={cycling} onClick={cycle}><IconSparkles className="h-4 w-4" /> {cycling ? "Running…" : "Run AI cycle"}</button>
          <Link to="/dashboard/schedule" className="ui-btn-ghost">Interview schedule</Link>
          <Link to="/dashboard/reminders" className="ui-btn-ghost">Reminders</Link>
          <button data-plain type="button" className="ui-btn-ghost" onClick={screen}><IconSparkles className="h-4 w-4" /> AI screen applicants</button>
          <Link to={`/dashboard/pipeline/settings?job=${jobId}`} className="ui-btn-ghost"><IconSettings /> Stages & automation</Link>
        </> : null} />
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="pb-job" className="sr-only">Job</label>
        <select id="pb-job" className={`${inputCls} max-w-xs`} value={jobId} onChange={(e) => setParams({ job: e.target.value })}>
          {jobs.length === 0 && <option value="">No jobs yet</option>}
          {jobs.map((j) => <option key={j.id} value={j.id}>{j.title} · {j.company_name || ""} ({j.status})</option>)}
        </select>
        <label htmlFor="pb-q" className="sr-only">Search</label>
        <input id="pb-q" className={`${inputCls} max-w-xs`} placeholder="Search candidates" value={q} onChange={(e) => setQ(e.target.value)} />
        {board && <span className="text-sm text-slate-500">{total} candidate{total === 1 ? "" : "s"}{board.job_own ? " · this job has its own stages" : ""}</span>}
        {autopilot !== null && board && (
          <Link to={`/dashboard/companies/${board.job.company_id}`} className={`ui-pill ${autopilot ? "bg-emerald-50 text-emerald-700" : "bg-slate-100 text-slate-600"}`} title="Change in Company → Hiring settings">
            AI Autopilot {autopilot ? "on" : "off"}
          </Link>
        )}
      </div>
      <ErrorBox>{err}</ErrorBox>
      {msg && <div className="rounded-xl bg-brand-50 px-4 py-3 text-sm text-brand-800">{msg} <Link to="/dashboard/ai-inbox" className="font-semibold underline">Open AI Inbox</Link></div>}
      {jobs.length === 0 ? (
        <EmptyState icon={IconLayers} title="No jobs yet" action={<div className="flex flex-wrap justify-center gap-2"><ImportExisting onDone={() => window.location.reload()} /><Link to="/dashboard/jobs/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700">Create a job</Link></div>}>Import your existing AI interviews and candidates, or create a job.</EmptyState>
      ) : !board ? <Loading /> : (
        <div className="-mx-1 flex gap-3 overflow-x-auto pb-4" role="list" aria-label="Pipeline stages">
          {stages.map((col) => (
            <section key={col.key} role="listitem" aria-label={`${col.name}, ${col.applications.length} candidates`}
              onDragOver={(e) => { if (drag && drag.stage !== col.key) { e.preventDefault(); setOver(col.key); } }}
              onDragLeave={() => setOver((o) => (o === col.key ? null : o))}
              onDrop={(e) => { e.preventDefault(); setOver(null); if (drag && drag.stage !== col.key) setMove({ ...drag, to: col.key }); setDrag(null); }}
              className={`flex w-72 shrink-0 flex-col rounded-2xl border p-2 transition ${over === col.key ? "border-brand-400 bg-brand-50/60" : "border-slate-200 bg-slate-50/70"}`}>
              <header className="flex items-center gap-2 px-2 py-2">
                <span className={`h-2.5 w-2.5 rounded-full ${STAGE_TONE[col.color] || "bg-slate-400"}`} />
                <h3 className="text-sm font-bold text-navy-900">{col.name}</h3>
                <span className="ml-auto rounded-full bg-white px-2 py-0.5 text-xs font-semibold text-slate-600 ring-1 ring-slate-200">{col.applications.length}</span>
              </header>
              {col.automation?.action && col.automation.action !== "none" && (
                <p className="mx-2 mb-2 rounded-lg bg-white px-2 py-1 text-[11px] text-slate-500 ring-1 ring-slate-100"><IconSparkles className="mr-1 inline h-3 w-3 text-brand-600" />{col.automation.action.replaceAll("_", " ")}</p>
              )}
              <div className="flex min-h-[120px] flex-col gap-2">
                {col.applications.filter(match).map((a) => (
                  <article key={a.id} draggable onDragStart={() => setDrag({ id: a.id, stage: col.key, name: a.name })} onDragEnd={() => setDrag(null)}
                    className={`cursor-grab rounded-xl bg-white p-3 shadow-sm ring-1 ring-slate-200 hover:ring-brand-300 ${drag?.id === a.id ? "opacity-50" : ""}`}>
                    <button data-plain type="button" onClick={() => navigate(`/dashboard/ats/candidates/${a.candidate_id}`)} className="block text-left">
                      <span className="block text-sm font-semibold text-navy-900">{a.name}</span>
                      <span className="block truncate text-xs text-slate-500">{a.title || a.email}</span>
                    </button>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <MatchBadge score={a.match_score} />
                      {a.ai_interview && <span className="ui-pill bg-violet-50 text-violet-700">AI {a.ai_interview.score != null ? `${a.ai_interview.score}%` : a.ai_interview.status.replace("_", " ")}</span>}
                      {a.status === "needs_review" && <span className="ui-pill bg-sky-50 text-sky-700">Review</span>}
                      {a.status === "on_hold" && <span className="ui-pill bg-amber-50 text-amber-700">On hold</span>}
                      {a.suggestions > 0 && <Link to="/dashboard/ai-inbox" className="ui-pill bg-brand-600 text-white">{a.suggestions} AI</Link>}
                    </div>
                    <div className="mt-2 flex items-center justify-between text-[11px] text-slate-500">
                      <span>{a.days_in_stage}d in stage</span>
                      {a.next_interview && <span>📅 {fmtDateTime(a.next_interview)}</span>}
                    </div>
                    <label className="sr-only" htmlFor={`mv-${a.id}`}>Move {a.name}</label>
                    <select id={`mv-${a.id}`} value="" onChange={(e) => e.target.value && setMove({ id: a.id, name: a.name, to: e.target.value })} className="mt-2 w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-600">
                      <option value="">Move to…</option>
                      {stages.filter((s) => s.key !== col.key).map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
                    </select>
                  </article>
                ))}
                {col.applications.length === 0 && <p className="px-2 py-6 text-center text-xs text-slate-500">Drop candidates here</p>}
              </div>
            </section>
          ))}
        </div>
      )}
      {move && <MoveDialog app={move.id} name={move.name} stages={stages} toStage={move.to} onClose={() => setMove(null)} onDone={() => { setMove(null); load(); }} />}
    </div>
  );
}
