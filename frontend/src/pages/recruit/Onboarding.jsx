// v125 Phase 9: onboarding - joining checklists; the hiring team adds the documents a candidate e-mails
import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Card, EmptyState, PageHeader } from "../../components/ui";
import { IconCheckCircle } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDate, fmtDateTime, inputCls } from "../../components/recruitment/common";
import { CollectDialog } from "../../components/recruitment/flow";
import { errorText } from "../../services/companyService";
import { onboardingService } from "../../services/recruitFlowService";

const TONE = { pending: "bg-slate-100 text-slate-600", submitted: "bg-amber-50 text-amber-700", approved: "bg-emerald-50 text-emerald-700", rejected: "bg-rose-50 text-rose-700" };

export default function Onboarding() {
  const [params, setParams] = useSearchParams();
  const sel = params.get("app") || "";
  const [rows, setRows] = useState(null);
  const [tasks, setTasks] = useState(null);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [dlg, setDlg] = useState(null);
  const [add, setAdd] = useState({ title: "", kind: "upload", description: "" });
  const loadList = useCallback(() => onboardingService.list().then(setRows).catch((x) => setErr(errorText(x))), []);
  const loadTasks = useCallback(() => { if (sel) onboardingService.tasks(sel).then(setTasks).catch((x) => setErr(errorText(x))); }, [sel]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { setTasks(null); loadTasks(); }, [loadTasks]);
  useEffect(() => { if (!sel && rows?.length) setParams({ app: rows[0].application_id }, { replace: true }); }, [rows, sel, setParams]);

  const review = async (t, status) => {
    const note = status === "rejected" ? window.prompt("What should the candidate fix?") : "";
    if (status === "rejected" && note === null) return;
    try { await onboardingService.review(t.id, { status, note }); loadTasks(); loadList(); } catch (x) { setErr(errorText(x)); }
  };
  const collected = (r) => {
    setDlg(null); setErr(""); setOk(r.hired ? "Every required item is done. The candidate is now Hired." : `${r.title} saved.`); loadTasks(); loadList();
  };
  const confirmTask = async (t) => { try { collected(await onboardingService.collect(t.id, {})); } catch (x) { setErr(errorText(x)); } };
  const addTask = async (e) => {
    e.preventDefault();
    try { await onboardingService.addTask(sel, { ...add, description: add.description || null }); setAdd({ title: "", kind: "upload", description: "" }); loadTasks(); loadList(); }
    catch (x) { setErr(errorText(x)); }
  };
  const current = (rows || []).find((r) => r.application_id === sel);

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="Onboarding" icon={IconCheckCircle}
        description="After an offer is accepted, the candidate is e-mailed a list of documents. Add them here as they arrive. When every required item is done, the candidate moves to Hired."
        actions={<Link to="/dashboard/offers" className="ui-btn-ghost">Back to offers</Link>} />
      <ErrorBox>{err}</ErrorBox>
      {ok && <div role="status" className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700">{ok}</div>}
      {rows === null ? <Loading /> : rows.length === 0 ? (
        <EmptyState icon={IconCheckCircle} title="No one is onboarding yet">The checklist starts when you record an accepted offer.</EmptyState>
      ) : (
        <div className="grid gap-5 lg:grid-cols-3">
          <ul className="space-y-2" aria-label="New joiners">
            {rows.map((r) => (
              <li key={r.application_id}>
                <button data-plain type="button" onClick={() => setParams({ app: r.application_id })}
                  className={`w-full rounded-xl border p-3 text-left ${r.application_id === sel ? "border-brand-400 bg-brand-50/60" : "border-slate-200 bg-white hover:border-brand-200"}`}>
                  <span className="block font-semibold text-navy-900">{r.candidate_name}</span>
                  <span className="block text-xs text-slate-500">{r.job_title}{r.joining_date ? ` · joins ${fmtDate(r.joining_date)}` : ""}</span>
                  <span className="mt-2 block h-1.5 overflow-hidden rounded-full bg-slate-100"><span className="block h-full bg-emerald-500" style={{ width: `${Math.round((100 * r.approved) / Math.max(1, r.total))}%` }} /></span>
                  <span className="mt-1 block text-xs text-slate-600">{r.approved}/{r.total} done{r.submitted ? ` · ${r.submitted} to review` : ""}</span>
                </button>
              </li>
            ))}
          </ul>
          <div className="space-y-5 lg:col-span-2">
            {current && <p className="text-sm text-slate-600"><Link className="font-semibold text-brand-700" to={`/dashboard/ats/candidates/${current.candidate_id}`}>{current.candidate_name}</Link> · {current.candidate_email}</p>}
            {tasks === null ? <Loading /> : (
              <Card title="Checklist">
                <ul className="divide-y divide-slate-100">
                  {tasks.map((t) => (
                    <li key={t.id} className="flex flex-wrap items-start gap-3 py-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-navy-900">{t.title} <span className={`ui-pill ml-1 ${TONE[t.status]}`}>{t.status === "approved" ? "done" : t.status}</span></p>
                        {t.description && <p className="text-xs text-slate-500">{t.description}</p>}
                        {t.response && <p className="mt-1 whitespace-pre-wrap rounded-lg bg-slate-50 px-2 py-1 text-sm text-slate-700">{t.response}</p>}
                        {t.review_note && <p className="mt-1 text-xs text-rose-600">Asked to fix: {t.review_note}</p>}
                        <p className="mt-1 text-xs text-slate-500">{t.submitted_at ? `Received ${fmtDateTime(t.submitted_at)}` : `Due ${fmtDate(t.due_date)}`}</p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {t.file_name && <button data-plain type="button" className="ui-btn-ghost" onClick={() => onboardingService.download(t).catch((x) => setErr(errorText(x)))}>Download {t.file_name}</button>}
                        {["pending", "rejected"].includes(t.status) && (t.kind === "acknowledge"
                          ? <button type="button" className="ui-btn" onClick={() => confirmTask(t)}>Mark done</button>
                          : <button type="button" className="ui-btn" onClick={() => setDlg(t)}>{t.kind === "upload" ? "Add document" : "Fill in"}</button>)}
                        {t.status === "submitted" && <>
                          <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => review(t, "rejected")}>Ask to fix</button>
                          <button type="button" className="ui-btn" onClick={() => review(t, "approved")}>Approve</button>
                        </>}
                      </div>
                    </li>
                  ))}
                </ul>
                <form onSubmit={addTask} className="mt-4 flex flex-wrap items-end gap-2 border-t border-slate-100 pt-4">
                  <div className="min-w-[200px] flex-1"><label htmlFor="ob-t" className="mb-1 block text-xs font-semibold text-slate-600">Add a task</label>
                    <input id="ob-t" required className={inputCls} value={add.title} onChange={(e) => setAdd({ ...add, title: e.target.value })} placeholder="e.g. Signed NDA" /></div>
                  <div><label htmlFor="ob-k" className="mb-1 block text-xs font-semibold text-slate-600">Type</label>
                    <select id="ob-k" className={inputCls} value={add.kind} onChange={(e) => setAdd({ ...add, kind: e.target.value })}><option value="upload">Upload a document</option><option value="form">Fill in details</option><option value="acknowledge">Confirm / acknowledge</option></select></div>
                  <button type="submit" className="ui-btn">Add</button>
                </form>
              </Card>
            )}
          </div>
        </div>
      )}
      {dlg && <CollectDialog title={dlg.title} withFile={dlg.kind === "upload"} hint="PDF, JPG, PNG or Word, up to 5 MB." textRequired={dlg.kind === "form"}
        textLabel={dlg.kind === "upload" ? "Note (or why it isn't needed)" : "Details"} save={(b) => onboardingService.collect(dlg.id, b)} onClose={() => setDlg(null)} onDone={collected} />}
    </div>
  );
}
