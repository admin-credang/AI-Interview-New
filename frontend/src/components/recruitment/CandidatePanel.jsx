// Everything for one candidate without leaving the pipeline: ATS score, AI suggestions, every
// pipeline action (interview, assignment, offer, onboarding), resume and activity.
// Plus "Add resumes": many files -> candidates in this job with an ATS score.
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { LineTabs } from "../ui";
import { IconActivity, IconFileText, IconLayers, IconX } from "../dashboard/icons";
import { AppStatusPill, ErrorBox, Loading, MatchBadge, SkillChips, inputCls } from "./common";
import { AIInterviewDialog, ApplicationPipeline, MessageDialog, Modal, OfferDialog, ScheduleDialog } from "./flow";
import CandidateActivity from "../../pages/candidates/CandidateActivity";
import CandidateResume from "../../pages/candidates/CandidateResume";
import applicationService from "../../services/applicationService";
import candidateService from "../../services/candidateService";
import companyService, { errorText } from "../../services/companyService";
import { aiInboxService, pipelineService } from "../../services/recruitFlowService";

const APPROVE = { advance: "Approve move", reject: "Reject candidate", review: "Mark for review", send_ai_interview: "Send AI interview", send_aptitude_test: "Send test", schedule_interview: "Schedule…", create_offer: "Prepare offer…", send_assignment: "Send assignment" };

function AtsScore({ app, candidate }) {
  const m = app.match_details || {};
  return (
    <section className="rounded-xl border border-slate-200 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold text-navy-900">ATS score</h3><MatchBadge score={app.match_score} />
        {candidate.experience_years != null && <span className="text-xs text-slate-500">{candidate.experience_years} yrs experience</span>}
      </div>
      {app.match_score === null ? <p className="mt-2 text-sm text-slate-500">No score yet. Add required skills to the job and upload a resume.</p> : (
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div><p className="mb-1 text-xs font-semibold text-slate-500">Skills found</p><SkillChips skills={m.matched} tone="emerald" empty="None" /></div>
          <div><p className="mb-1 text-xs font-semibold text-slate-500">Missing</p><SkillChips skills={m.missing} tone="rose" empty="None" /></div>
        </div>
      )}
      <p className="mt-3 text-xs text-slate-500">{m.experience ? `Experience: ${m.experience}. ` : ""}Compared with the job's required skills (80%) and experience (20%) by fixed rules.</p>
    </section>
  );
}

export function CandidatePanel({ candidateId, jobId, onClose, onChanged }) {
  const [c, setC] = useState(null);
  const [role, setRole] = useState("viewer");
  const [ideas, setIdeas] = useState([]);
  const [tab, setTab] = useState("work");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [dlg, setDlg] = useState(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    try {
      const x = await candidateService.get(candidateId);
      const [co, inbox] = await Promise.all([companyService.get(x.company_id), aiInboxService.list({ job_id: jobId })]);
      setC(x); setRole(co.my_role); setIdeas(inbox.filter((s) => s.candidate_id === candidateId)); setErr("");
    } catch (x) { setErr(errorText(x)); }
  }, [candidateId, jobId]);
  useEffect(() => { load(); }, [load]);

  const changed = () => { setDlg(null); setTick((t) => t + 1); load(); onChanged?.(); };
  const act = async (fn) => { try { await fn(); changed(); } catch (x) { setErr(errorText(x)); } };
  const canEdit = role === "owner" || role === "recruiter";
  const app = c?.applications?.find((a) => a.job_id === jobId);

  const approve = (s) => {
    if (s.kind === "schedule_interview") return setDlg({ t: "schedule", s });
    if (s.kind === "create_offer") return setDlg({ t: "offer", s });
    if (s.kind === "send_ai_interview" && !s.payload?.interview_id) return setDlg({ t: "ai", s });
    if (s.kind !== "reject") return act(() => aiInboxService.approve(s.id));
    if (!window.confirm(`Reject ${c.name}? This is your decision, not the AI's.`)) return undefined;
    const notify_candidate = window.confirm("Send the candidate a polite rejection e-mail?");
    return act(() => aiInboxService.approve(s.id, { notify_candidate }));
  };

  return createPortal(
    <div className="fixed inset-0 z-40 flex justify-end bg-navy-950/40" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside role="dialog" aria-modal="true" aria-label={c?.name || "Candidate"} className="flex h-full w-full max-w-4xl flex-col bg-white shadow-2xl">
        <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-6 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-lg font-bold text-navy-900">{c?.name || "Candidate"}</h2>
            {c && <p className="truncate text-sm text-slate-500">{[c.current_title, c.email, c.phone].filter(Boolean).join(" · ")}</p>}
          </div>
          {app && <AppStatusPill status={app.status} />}
          {c && canEdit && <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "message" })}>Message</button>}
          <Link to={`/dashboard/ats/candidates/${candidateId}`} className="ui-btn-ghost">Full profile</Link>
          <button data-plain type="button" aria-label="Close" onClick={onClose} className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><IconX className="h-5 w-5" /></button>
        </header>
        <div className="flex-1 space-y-4 overflow-y-auto px-6 py-4">
          <ErrorBox>{err}</ErrorBox>
          {ok && <div role="status" className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{ok}</div>}
          {!c ? !err && <Loading /> : (
            <>
              <LineTabs tabs={[{ id: "work", label: "ATS & hiring steps", icon: IconLayers }, { id: "resume", label: "Resume", icon: IconFileText }, { id: "activity", label: "Activity", icon: IconActivity }]} value={tab} onChange={setTab} />
              {tab === "work" && app && (
                <>
                  <AtsScore app={app} candidate={c} />
                  {ideas.map((s) => (
                    <section key={s.id} className="rounded-xl border border-brand-200 bg-brand-50/50 p-4">
                      <h3 className="text-sm font-semibold text-navy-900">Suggested: {s.title}</h3>
                      <p className="mt-1 text-sm text-slate-600">{s.reason}</p>
                      {canEdit && (
                        <div className="mt-3 flex gap-2">
                          <button type="button" className="ui-btn" onClick={() => approve(s)}>{APPROVE[s.kind] || "Approve"}</button>
                          <button data-plain type="button" className="ui-btn-ghost" onClick={() => act(() => aiInboxService.dismiss(s.id))}>Dismiss</button>
                        </div>
                      )}
                    </section>
                  ))}
                  <section className="rounded-xl border border-slate-200 p-4">
                    <div className="flex items-center gap-2">
                      <h3 className="font-semibold text-navy-900">Hiring steps</h3>
                      {canEdit && !app.final_decision && <button data-plain type="button" className="ui-btn-ghost ml-auto text-rose-600" onClick={() => window.confirm(`Reject ${c.name} for ${app.job_title}?`) && act(() => applicationService.update(app.id, { final_decision: "rejected" }))}>Reject</button>}
                    </div>
                    <ApplicationPipeline key={tick} app={app} name={c.name} canEdit={canEdit} isOwner={role === "owner"} onChanged={() => { load(); onChanged?.(); }} />
                  </section>
                </>
              )}
              {tab === "resume" && <CandidateResume candidate={c} canEdit={canEdit} onChange={() => { load(); onChanged?.(); }} />}
              {tab === "activity" && <CandidateActivity candidateId={c.id} refreshKey={tick} />}
            </>
          )}
        </div>
      </aside>
      {dlg?.t === "message" && <MessageDialog candidate={c} onClose={() => setDlg(null)} onDone={(r) => { setOk(`Message saved · e-mail: ${r.email_status || "not sent"}`); changed(); }} />}
      {dlg?.t === "schedule" && <ScheduleDialog app={app.id} name={c.name} suggestionId={dlg.s.id} defaultKind={dlg.s.payload?.interview_kind} onClose={() => setDlg(null)} onDone={changed} />}
      {dlg?.t === "offer" && <OfferDialog app={app.id} name={c.name} jobTitle={app.job_title} suggestionId={dlg.s.id} onClose={() => setDlg(null)} onDone={changed} />}
      {dlg?.t === "ai" && <AIInterviewDialog app={app.id} name={c.name} suggestionId={dlg.s.id} onClose={() => setDlg(null)} onDone={changed} />}
    </div>,
    document.body,
  );
}

export function AddResumesDialog({ job, onClose, onAdded }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const patch = (i, p) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...p } : x)));

  const choose = (files) => setRows((r) => [...r, ...[...files].slice(0, 50).map((file) => ({ file, email: "", state: "ready" }))]);
  const run = async () => {
    setBusy(true);
    for (let i = 0; i < rows.length; i += 1) { // one by one: every resume is read on the server
      if (rows[i].state === "done") continue;
      patch(i, { state: "reading", note: "" });
      try {
        const r = await pipelineService.addResume(job.id, rows[i].file, rows[i].email.trim() ? { email: rows[i].email.trim() } : {});
        patch(i, { state: "done", result: r });
      } catch (x) { patch(i, { state: "failed", note: errorText(x, x.message) }); }
    }
    setBusy(false);
    onAdded?.();
  };
  const left = rows.filter((r) => r.state !== "done").length;

  return (
    <Modal title={`Add resumes${job.title ? ` · ${job.title}` : ""}`} onClose={() => !busy && onClose()} wide>
      <label htmlFor="ar-files" className="block cursor-pointer rounded-xl border-2 border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm text-slate-600 hover:border-brand-400"
        onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); if (!busy) choose(e.dataTransfer.files); }}>
        <b className="text-brand-700">Choose resumes</b> or drop them here
        <span className="mt-1 block text-xs text-slate-500">PDF or Word (.docx), up to 5 MB each. Name, e-mail, skills and experience are read from the file.</span>
        <input id="ar-files" type="file" multiple accept=".pdf,.docx" className="sr-only" disabled={busy} onChange={(e) => { choose(e.target.files); e.target.value = ""; }} />
      </label>
      <ul className="mt-4 max-h-[45vh] divide-y divide-slate-100 overflow-y-auto">
        {rows.map((r, i) => (
          <li key={i} className="py-2.5 text-sm">
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1 truncate font-medium text-navy-900">{r.result ? `${r.result.name} · ${r.result.email}` : r.file.name}</span>
              {r.state === "done" ? <MatchBadge score={r.result.match_score} /> : <span className="text-xs text-slate-500">{r.state === "reading" ? "Reading…" : r.state === "failed" ? "Not added" : "Ready"}</span>}
              {r.state !== "done" && !busy && <button data-plain type="button" aria-label={`Remove ${r.file.name}`} className="text-slate-400 hover:text-rose-600" onClick={() => setRows((x) => x.filter((_, j) => j !== i))}><IconX className="h-4 w-4" /></button>}
            </div>
            {r.state === "failed" && <p className="mt-1 text-xs text-rose-600">{r.note}</p>}
            {r.state === "failed" && /e-mail address/i.test(r.note) && <input type="email" aria-label={`E-mail for ${r.file.name}`} placeholder="Candidate's e-mail" className={`${inputCls} mt-2 max-w-xs`} value={r.email} onChange={(e) => patch(i, { email: e.target.value })} />}
          </li>
        ))}
      </ul>
      <div className="mt-5 flex justify-end gap-2">
        <button data-plain type="button" className="ui-btn-ghost" disabled={busy} onClick={onClose}>{rows.length && !left ? "Done" : "Cancel"}</button>
        {left > 0 && <button type="button" className="ui-btn" disabled={busy} onClick={run}>{busy ? "Reading resumes…" : `Add ${left} resume${left === 1 ? "" : "s"}`}</button>}
      </div>
    </Modal>
  );
}
