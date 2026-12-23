// Hiring pipeline: one column per round of the job. Drag a card, or use Manage to do everything for one candidate.
import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Avatar, EmptyState, PageHeader, SegTabs, Table } from "../../components/ui";
import { IconLayers, IconPlus, IconSearch, IconSettings, IconSparkles } from "../../components/dashboard/icons";
import { AppStatusPill, ErrorBox, Loading, MatchBadge, fmtDateTime, inputCls } from "../../components/recruitment/common";
import { AddResumesDialog, CandidatePanel } from "../../components/recruitment/CandidatePanel";
import { MoveDialog } from "../../components/recruitment/flow";
import ImportExisting from "../../components/recruitment/ImportExisting";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";
import { pipelineService, settingsService } from "../../services/recruitFlowService";

// who runs the round, and the colour of its column
const WHO = {
  applied: ["AI", "Resume received"], screening: ["AI", "Resume match"], ai_interview: ["AI", "AI Interview"], aptitude: ["AI", "Timed test"], assignment: ["AI", "Take-home task"],
  interview: ["Human", "Interview panel"], offer: ["Human", "Approval and e-sign"], onboarding: ["Human", "Documents"], hired: ["", "Joined"], rejected: ["", "Not selected"], other: ["Human", "Manual step"],
};
const TOP = { slate: "border-t-violet-500", sky: "border-t-sky-500", violet: "border-t-emerald-500", indigo: "border-t-pink-500", amber: "border-t-amber-500", emerald: "border-t-teal-500", brand: "border-t-indigo-500", green: "border-t-green-600", rose: "border-t-rose-500" };
const FILTERS = [["", "All"], ["active", "Active"], ["needs_review", "Needs review"], ["on_hold", "On hold"], ["hired", "Hired"], ["rejected", "Closed"]];
const MORE = [["ai-inbox", "Suggestions"], ["schedule", "Interviews"], ["offers", "Offers"], ["onboarding", "Onboarding"], ["reminders", "Reminders"], ["recruit-reports", "Reports"]];

function Scores({ a }) {
  return (
    <>
      {a.match_score != null && <MatchBadge score={a.match_score} />}
      {a.aptitude && <span className={`ui-pill ${a.aptitude.passed === false ? "bg-rose-50 text-rose-700" : "bg-violet-50 text-violet-700"}`}>Test {a.aptitude.score != null ? `${a.aptitude.score}%` : a.aptitude.status}</span>}
      {a.ai_interview && <span className="ui-pill bg-emerald-50 text-emerald-700">AI {a.ai_interview.score != null ? a.ai_interview.score : a.ai_interview.status.replace("_", " ")}</span>}
      {a.status === "needs_review" && <span className="ui-pill bg-sky-50 text-sky-700">Review</span>}
      {a.status === "on_hold" && <span className="ui-pill bg-amber-50 text-amber-700">On hold</span>}
    </>
  );
}
const about = (a) => [a.title || a.email, a.experience_years != null ? `${a.experience_years} yrs` : null].filter(Boolean).join(" · ");

export default function PipelineBoard() {
  const [params, setParams] = useSearchParams();
  const jobId = params.get("job") || "";
  const [jobs, setJobs] = useState(null);
  const [board, setBoard] = useState(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [drag, setDrag] = useState(null);
  const [over, setOver] = useState(null);
  const [move, setMove] = useState(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [view, setView] = useState("board");
  const [focus, setFocus] = useState(null); // one column shown wide
  const [settings, setSettings] = useState(null);
  const [cycling, setCycling] = useState(false);
  const [open, setOpen] = useState(null); // candidate in the side panel
  const [adding, setAdding] = useState(false);

  const loadJobs = useCallback(() => jobService.list({}).then((j) => {
    setJobs(j);
    // default: the open job with the most candidates
    const pick = [...j].sort((a, b) => (b.status === "open") - (a.status === "open") || (b.applications_count || 0) - (a.applications_count || 0))[0];
    if (!jobId && pick) setParams({ job: pick.id }, { replace: true });
  }).catch((x) => setErr(errorText(x))), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadJobs(); }, [loadJobs]);

  const load = useCallback(() => {
    if (!jobId) return;
    pipelineService.board(jobId).then((b) => { setBoard(b); setErr(""); }).catch((x) => setErr(errorText(x)));
  }, [jobId]);
  useEffect(() => { setBoard(null); setFocus(null); load(); }, [load]);
  const companyId = board?.job?.company_id;
  useEffect(() => {
    if (companyId) settingsService.get(companyId).then(setSettings).catch(() => setSettings(null));
  }, [companyId]);

  const toggleAutopilot = async () => {
    const on = !settings.autopilot;
    if (on && !window.confirm("Turn AI Autopilot on? Candidates who pass a scored round move on by themselves. Nobody is closed and no offer is sent without you.")) return;
    try { setSettings(await settingsService.save(companyId, { autopilot: on })); } catch (x) { setErr(errorText(x)); }
  };
  const cycle = async () => {
    setCycling(true); setMsg("");
    try {
      const r = await settingsService.runCycle(companyId);
      setMsg(`${r.ai_results} AI result(s) updated · ${r.autopilot_moves} candidate(s) moved · ${r.reminders_sent} reminder(s) sent.`);
      load();
    } catch (x) { setErr(errorText(x)); }
    setCycling(false);
  };

  if (jobs === null) return err ? <ErrorBox>{err}</ErrorBox> : <Loading />;
  const stages = board?.columns || [];
  const match = (a) => (!q || `${a.name} ${a.email} ${a.title || ""}`.toLowerCase().includes(q.toLowerCase())) && (!status || a.status === status);
  const shown = stages.filter((c) => !focus || c.key === focus);
  const everyone = stages.flatMap((c) => c.applications.filter(match).map((a) => ({ ...a, stageName: c.name })));
  const drop = (col) => (e) => { e.preventDefault(); setOver(null); if (drag && drag.stage !== col.key) setMove({ ...drag, to: col.key }); setDrag(null); };

  const card = (a, col) => (
    <article key={a.id} draggable onDragStart={() => setDrag({ id: a.id, stage: col.key, name: a.name })} onDragEnd={() => setDrag(null)}
      className={`cursor-grab rounded-xl bg-white p-3.5 shadow-sm ring-1 ring-slate-200 hover:ring-brand-300 ${drag?.id === a.id ? "opacity-50" : ""}`}>
      <div className="flex items-start gap-3">
        <Avatar name={a.name} />
        <div className="min-w-0"><p className="truncate text-sm font-semibold text-navy-900">{a.name}</p><p className="truncate text-xs text-slate-500">{about(a)}</p></div>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <span className="ui-pill bg-slate-100 text-slate-600">{board.job.company_name}</span><Scores a={a} />
      </div>
      {a.next_interview && <p className="mt-2 text-xs text-slate-600">Interview: {fmtDateTime(a.next_interview)}</p>}
      {a.suggestions > 0 && <button data-plain type="button" onClick={() => setOpen(a.candidate_id)} className="mt-2 block w-full rounded-lg bg-brand-50 px-2 py-1.5 text-left text-xs font-semibold text-brand-700">Next step waiting for you</button>}
      <div className="mt-3 flex gap-4 border-t border-slate-100 pt-2.5 text-xs font-semibold">
        <Link to={`/dashboard/ats/candidates/${a.candidate_id}`} className="text-brand-700">View profile</Link>
        <button data-plain type="button" onClick={() => setOpen(a.candidate_id)} className="text-slate-600 hover:text-brand-700">Manage</button>
      </div>
    </article>
  );

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Hiring" title="Pipeline" icon={IconLayers}
        actions={jobId && settings ? (
          <label className="flex items-center gap-2 text-sm font-semibold text-slate-600">AI Autopilot
            <button data-plain type="button" role="switch" aria-checked={!!settings.autopilot} aria-label="AI Autopilot" disabled={settings.my_role !== "owner"} onClick={toggleAutopilot}
              className={`inline-flex h-6 w-11 items-center rounded-full transition disabled:opacity-50 ${settings.autopilot ? "bg-brand-600" : "bg-slate-300"}`}>
              <span className={`h-5 w-5 rounded-full bg-white shadow transition ${settings.autopilot ? "translate-x-5" : "translate-x-0.5"}`} />
            </button>
          </label>
        ) : null} />
      {jobs.length > 0 && (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <select aria-label="Job" className={`${inputCls} max-w-xs`} value={jobId} onChange={(e) => setParams({ job: e.target.value })}>
              {jobs.map((j) => <option key={j.id} value={j.id}>{j.company_name ? `${j.company_name} · ` : ""}{j.title}{j.status === "open" ? "" : ` (${j.status})`}</option>)}
            </select>
            <button type="button" className="ui-btn" onClick={() => setAdding(true)}><IconPlus className="h-4 w-4" /> Add resumes</button>
            {companyId && <Link to={`/dashboard/companies/${companyId}`} className="ui-btn-ghost"><IconSettings /> Client Settings</Link>}
            <button type="button" className="ui-btn ml-auto" disabled={cycling || !companyId} onClick={cycle}><IconSparkles className="h-4 w-4" /> {cycling ? "Running…" : "Run AI autopilot cycle"}</button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="relative w-full max-w-xs">
              <span className="absolute left-3 top-1/2 -translate-y-1/2"><IconSearch /></span>
              <input aria-label="Search candidates" className={`${inputCls} pl-10`} placeholder="Search candidates" value={q} onChange={(e) => setQ(e.target.value)} />
            </label>
            <select aria-label="Status" className={`${inputCls} max-w-[170px]`} value={status} onChange={(e) => setStatus(e.target.value)}>
              {FILTERS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
            <SegTabs tabs={[{ id: "board", label: "Board" }, { id: "list", label: "All profiles" }]} value={view} onChange={setView} />
            <nav aria-label="More hiring pages" className="ml-auto flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {MORE.map(([to, l]) => <Link key={to} to={`/dashboard/${to}`} className="font-semibold text-slate-500 hover:text-brand-700">{l}</Link>)}
            </nav>
          </div>
        </>
      )}
      <ErrorBox>{err}</ErrorBox>
      {msg && <div role="status" className="rounded-xl bg-brand-50 px-4 py-3 text-sm text-brand-800">{msg}</div>}
      {jobs.length === 0 ? (
        <EmptyState icon={IconLayers} title="No jobs yet" action={<div className="flex flex-wrap justify-center gap-2"><Link to="/dashboard/companies" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700">Open Client Settings</Link><ImportExisting onDone={loadJobs} /></div>}>Add a client and a job first. The job's rounds become the columns here.</EmptyState>
      ) : !board ? !err && <Loading /> : view === "list" ? (
        <div className="ui-card overflow-hidden">
          {everyone.length === 0 ? <p className="p-6 text-sm text-slate-500">No candidates match.</p> : (
            <Table head={["Candidate", "Stage", "Scores", "Status", ""]}>
              {everyone.map((a) => (
                <tr key={a.id} className="hover:bg-slate-50/70">
                  <td className="px-5 py-3"><p className="font-semibold text-navy-900">{a.name}</p><p className="text-xs text-slate-500">{about(a)}</p></td>
                  <td className="px-5 py-3 text-slate-600">{a.stageName}</td>
                  <td className="px-5 py-3"><span className="flex flex-wrap gap-1.5"><Scores a={a} /></span></td>
                  <td className="px-5 py-3"><AppStatusPill status={a.status} /></td>
                  <td className="px-5 py-3 text-right"><button data-plain type="button" className="font-semibold text-brand-700" onClick={() => setOpen(a.candidate_id)}>Manage</button></td>
                </tr>
              ))}
            </Table>
          )}
        </div>
      ) : (
        <div className="-mx-1 flex gap-4 overflow-x-auto px-1 pb-4" role="list" aria-label="Pipeline stages">
          {shown.map((col) => {
            const [who, tool] = WHO[col.kind] || WHO.other;
            const people = col.applications.filter(match);
            return (
              <section key={col.key} role="listitem" aria-label={`${col.name}, ${people.length} candidates`}
                onDragOver={(e) => { if (drag && drag.stage !== col.key) { e.preventDefault(); setOver(col.key); } }}
                onDragLeave={() => setOver((o) => (o === col.key ? null : o))} onDrop={drop(col)}
                className={`flex shrink-0 flex-col rounded-2xl border-x border-b border-t-4 border-x-slate-200 border-b-slate-200 p-3 transition ${TOP[col.color] || "border-t-slate-400"} ${focus ? "w-full" : "w-72"} ${over === col.key ? "bg-brand-50" : "bg-slate-50"}`}>
                <header>
                  <div className="flex items-center gap-2">
                    <h3 className="min-w-0 flex-1 truncate text-sm font-bold text-navy-900" title={col.name}>{col.name}</h3>
                    <span className="rounded-full bg-white px-2 py-0.5 text-xs font-semibold text-slate-600 ring-1 ring-slate-200">{people.length}</span>
                    <button data-plain type="button" onClick={() => setFocus(focus ? null : col.key)} className="rounded-lg bg-white px-2 py-0.5 text-xs font-semibold text-slate-600 ring-1 ring-slate-200 hover:text-brand-700" aria-label={focus ? "Show all stages" : `Show only ${col.name}`}>{focus ? "Show all" : "⤢"}</button>
                  </div>
                  <p className="mt-1.5 flex items-center gap-2 text-xs text-slate-500">
                    {who && <span className={`ui-pill ${who === "AI" ? "bg-violet-100 text-violet-700" : "bg-amber-100 text-amber-800"}`}>{who}</span>}{tool}
                  </p>
                </header>
                <div className={`mt-3 min-h-[120px] gap-2.5 ${focus ? "grid content-start sm:grid-cols-2 xl:grid-cols-3" : "flex flex-col"}`}>
                  {people.map((a) => card(a, col))}
                  {people.length === 0 && <p className="py-8 text-center text-xs text-slate-500">Empty</p>}
                </div>
              </section>
            );
          })}
        </div>
      )}
      {adding && <AddResumesDialog job={board?.job || { id: jobId }} onClose={() => setAdding(false)} onAdded={load} />}
      {open && board && <CandidatePanel candidateId={open} jobId={jobId} onClose={() => setOpen(null)} onChanged={load} />}
      {move && <MoveDialog app={move.id} name={move.name} stages={stages} toStage={move.to} onClose={() => setMove(null)} onDone={() => { setMove(null); load(); }} />}
    </div>
  );
}
