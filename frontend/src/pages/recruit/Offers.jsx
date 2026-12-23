// v125 Phase 8: offers - prepare -> owner approves -> send -> candidate replies by e-mail -> the hiring team records it
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState, PageHeader, SegTabs } from "../../components/ui";
import { IconAward } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDate, fmtDateTime, money } from "../../components/recruitment/common";
import { Modal, OfferDialog, OfferPill, OfferReplyDialog } from "../../components/recruitment/flow";
import companyService, { errorText } from "../../services/companyService";
import { offerService } from "../../services/recruitFlowService";

export default function Offers() {
  const [tab, setTab] = useState("open");
  const [rows, setRows] = useState(null);
  const [roles, setRoles] = useState({});
  const [err, setErr] = useState("");
  const [dlg, setDlg] = useState(null);
  const load = useCallback(() => {
    offerService.list().then(setRows).catch((x) => setErr(errorText(x)));
    companyService.list().then((cs) => setRoles(Object.fromEntries(cs.map((c) => [c.id, c.my_role])))).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (fn, q) => {
    if (q && !window.confirm(q)) return;
    setErr("");
    try { await fn(); load(); } catch (x) { setErr(errorText(x)); }
  };
  const groups = { open: ["pending_approval", "approved", "sent"], accepted: ["accepted"], closed: ["declined", "withdrawn", "expired", "draft"] };
  const list = (rows || []).filter((o) => groups[tab].includes(o.status));
  const count = (k) => (rows || []).filter((o) => groups[k].includes(o.status)).length;

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="Offers" icon={IconAward}
        description="Prepare offers from AI Inbox or a candidate profile. A company owner approves before anything is sent. The candidate replies by e-mail; record the answer here."
        actions={<Link to="/dashboard/onboarding" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700">Onboarding checklists</Link>} />
      <SegTabs tabs={[{ id: "open", label: "In progress", count: count("open") }, { id: "accepted", label: "Accepted", count: count("accepted") }, { id: "closed", label: "Closed", count: count("closed") }]} value={tab} onChange={setTab} />
      <ErrorBox>{err}</ErrorBox>
      {rows === null ? <Loading /> : list.length === 0 ? (
        <EmptyState icon={IconAward} title="No offers here">When a candidate reaches the Offer stage, AI Inbox asks you to prepare one.</EmptyState>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {list.map((o) => {
            const role = roles[o.company_id];
            const canEdit = role === "owner" || role === "recruiter";
            return (
              <article key={o.id} className="ui-card p-5">
                <div className="flex items-start gap-3">
                  <div className="min-w-0">
                    <Link to={`/dashboard/ats/candidates/${o.candidate_id}`} className="font-semibold text-navy-900 hover:text-brand-700">{o.candidate_name}</Link>
                    <p className="text-sm text-slate-500">{o.job_title} · {o.company_name}</p>
                  </div>
                  <span className="ml-auto"><OfferPill status={o.status} /></span>
                </div>
                <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                  <div><dt className="text-xs text-slate-500">Salary</dt><dd className="font-medium text-navy-900">{o.salary ? money(o.salary, o.currency) : "—"}</dd></div>
                  <div><dt className="text-xs text-slate-500">Joining</dt><dd className="font-medium text-navy-900">{fmtDate(o.joining_date)}</dd></div>
                  <div><dt className="text-xs text-slate-500">Prepared by</dt><dd>{o.created_by || "—"}</dd></div>
                  <div><dt className="text-xs text-slate-500">{o.approved_by ? "Approved by" : "Respond by"}</dt><dd>{o.approved_by || fmtDate(o.expires_at)}</dd></div>
                </dl>
                {o.responded_at && <p className="mt-3 text-sm text-slate-600">Candidate {o.status} on {fmtDateTime(o.responded_at)}{o.response_note ? `: "${o.response_note}"` : ""}</p>}
                <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-100 pt-3">
                  <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "view", o })}>View letter</button>
                  {canEdit && ["pending_approval", "approved"].includes(o.status) && <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "edit", o })}>Edit</button>}
                  {canEdit && ["pending_approval", "approved", "sent"].includes(o.status) && <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => act(() => offerService.withdraw(o.id), "Withdraw this offer?")}>Withdraw</button>}
                  <span className="ml-auto flex gap-2">
                    {o.status === "pending_approval" && (role === "owner"
                      ? <button type="button" className="ui-btn" onClick={() => act(() => offerService.approve(o.id), `Approve the offer for ${o.candidate_name}?`)}>Approve</button>
                      : <span className="self-center text-xs text-slate-500">Waiting for a company owner</span>)}
                    {canEdit && ["sent", "expired"].includes(o.status) && <button type="button" className="ui-btn" onClick={() => setDlg({ t: "reply", o })}>Record reply</button>}
                    {o.status === "approved" && canEdit && <button type="button" className="ui-btn" onClick={() => act(() => offerService.send(o.id), `E-mail the offer to ${o.candidate_email}?`)}>Send to candidate</button>}
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
      {dlg?.t === "edit" && <OfferDialog existing={dlg.o} onClose={() => setDlg(null)} onDone={() => { setDlg(null); load(); }} />}
      {dlg?.t === "reply" && <OfferReplyDialog offer={dlg.o} name={dlg.o.candidate_name} onClose={() => setDlg(null)} onDone={(r) => {
        setDlg(null); load();
        if (r.status === "accepted" && r.email_status !== "sent") setErr(`Saved, but the welcome e-mail was ${r.email_status || "not sent"}.`);
      }} />}
      {dlg?.t === "view" && <Modal title={`Offer letter · ${dlg.o.candidate_name}`} onClose={() => setDlg(null)} wide><pre className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-700">{dlg.o.letter}</pre></Modal>}
    </div>
  );
}
