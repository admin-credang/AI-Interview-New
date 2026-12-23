// v125 Phase 5: AI Inbox - every AI / automation proposal waits here for a human decision
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState, PageHeader, SegTabs } from "../../components/ui";
import { IconRefresh, IconSparkles } from "../../components/dashboard/icons";
import { ErrorBox, Loading, MatchBadge, fmtDateTime } from "../../components/recruitment/common";
import { AIInterviewDialog, OfferDialog, ScheduleDialog } from "../../components/recruitment/flow";
import { errorText } from "../../services/companyService";
import { aiInboxService } from "../../services/recruitFlowService";

const KIND = {
  advance: ["Shortlist / move forward", "bg-emerald-50 text-emerald-700"],
  reject: ["Weak match", "bg-rose-50 text-rose-700"],
  review: ["Needs review", "bg-sky-50 text-sky-700"],
  send_ai_interview: ["Send AI interview", "bg-violet-50 text-violet-700"],
  send_aptitude_test: ["Send aptitude test", "bg-sky-50 text-sky-700"],
  schedule_interview: ["Schedule interview", "bg-indigo-50 text-indigo-700"],
  create_offer: ["Prepare offer", "bg-amber-50 text-amber-700"],
  send_assignment: ["Send assignment", "bg-fuchsia-50 text-fuchsia-700"],
};
const ACTION = { advance: "Approve move", reject: "Reject candidate", review: "Mark for review", send_ai_interview: "Send", send_aptitude_test: "Send test", schedule_interview: "Schedule…", create_offer: "Prepare offer…", send_assignment: "Send assignment" };

export default function AIInbox() {
  const [status, setStatus] = useState("pending");
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(null);
  const [dlg, setDlg] = useState(null);

  const load = useCallback(() => {
    aiInboxService.list({ status }).then((r) => { setRows(r); setErr(""); }).catch((x) => setErr(errorText(x)));
  }, [status]);
  useEffect(() => { setRows(null); load(); }, [load]);

  const approve = async (s, extra = {}) => {
    if (s.kind === "schedule_interview") return setDlg({ t: "schedule", s });
    if (s.kind === "create_offer") return setDlg({ t: "offer", s });
    if (s.kind === "send_ai_interview" && !s.payload?.interview_id) return setDlg({ t: "ai", s });
    if (s.kind === "reject") {
      if (!window.confirm(`Reject ${s.candidate_name} for ${s.job_title}? This is your decision, not the AI's.`)) return;
      extra.notify_candidate = window.confirm("Send the candidate a polite rejection e-mail?");
    }
    setBusy(s.id);
    try { await aiInboxService.approve(s.id, extra); load(); } catch (x) { setErr(errorText(x)); }
    setBusy(null);
  };
  const dismiss = async (s) => {
    setBusy(s.id);
    try { await aiInboxService.dismiss(s.id); load(); } catch (x) { setErr(errorText(x)); }
    setBusy(null);
  };
  const sync = async () => { try { await aiInboxService.sync(); load(); } catch (x) { setErr(errorText(x)); } };
  const done = () => { setDlg(null); load(); };

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="AI Inbox" icon={IconSparkles}
        description="Resume screening, AI interview results, interview feedback and stage automations suggest the next step. Nothing happens until you approve."
        actions={<button data-plain type="button" className="ui-btn-ghost" onClick={sync}><IconRefresh className="h-4 w-4" /> Check AI interview results</button>} />
      <SegTabs tabs={[{ id: "pending", label: "Waiting" }, { id: "approved", label: "Approved" }, { id: "dismissed", label: "Dismissed" }]} value={status} onChange={setStatus} />
      <ErrorBox>{err}</ErrorBox>
      {rows === null ? <Loading /> : rows.length === 0 ? (
        <EmptyState icon={IconSparkles} title={status === "pending" ? "All caught up" : "Nothing here"}>
          {status === "pending" ? "New suggestions appear when candidates apply, finish an AI interview, get interview feedback or enter an automated stage." : ""}
        </EmptyState>
      ) : (
        <ul className="space-y-3">
          {rows.map((s) => {
            const [label, tone] = KIND[s.kind] || [s.kind, "bg-slate-100"];
            return (
              <li key={s.id} className="ui-card p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`ui-pill ${tone}`}>{label}</span>
                  <span className="text-xs text-slate-500">{s.source.replace("_", " ")} · {fmtDateTime(s.created_at)}</span>
                  <MatchBadge score={s.match_score} />
                </div>
                <h3 className="mt-2 font-semibold text-navy-900">{s.title}</h3>
                <p className="mt-1 text-sm text-slate-600">{s.reason}</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Link to={`/dashboard/ats/candidates/${s.candidate_id}`} className="text-sm font-semibold text-brand-700">{s.candidate_name}</Link>
                  <span className="text-sm text-slate-500">· <Link to={`/dashboard/pipeline?job=${s.job_id}`} className="hover:text-brand-700">{s.job_title}</Link></span>
                  {s.payload?.session_id && <Link to={`/dashboard/candidates/${s.payload.session_id}`} className="text-sm font-semibold text-brand-700">AI report</Link>}
                  {status === "pending" && (
                    <span className="ml-auto flex gap-2">
                      <button data-plain type="button" className="ui-btn-ghost" disabled={busy === s.id} onClick={() => dismiss(s)}>Dismiss</button>
                      <button type="button" data-plain={s.kind === "reject" ? "" : undefined} className={s.kind === "reject" ? "ui-btn bg-rose-600 text-white hover:bg-rose-700" : "ui-btn"} disabled={busy === s.id} onClick={() => approve(s)}>{ACTION[s.kind] || "Approve"}</button>
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {dlg?.t === "schedule" && <ScheduleDialog app={dlg.s.application_id} name={dlg.s.candidate_name} suggestionId={dlg.s.id} defaultKind={dlg.s.payload?.interview_kind} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "offer" && <OfferDialog app={dlg.s.application_id} name={dlg.s.candidate_name} jobTitle={dlg.s.job_title} suggestionId={dlg.s.id} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "ai" && <AIInterviewDialog app={dlg.s.application_id} name={dlg.s.candidate_name} suggestionId={dlg.s.id} onClose={() => setDlg(null)} onDone={done} />}
    </div>
  );
}
