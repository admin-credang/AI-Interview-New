// v125 Phase 7: recruiter notifications (stage moves, AI results, suggestions, offers, onboarding, reminders)
import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { EmptyState, PageHeader, SegTabs } from "../../components/ui";
import { IconBell } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDateTime } from "../../components/recruitment/common";
import { errorText } from "../../services/companyService";
import { notificationService } from "../../services/recruitFlowService";

const DOT = { stage: "bg-brand-500", suggestion: "bg-violet-500", interview: "bg-indigo-500", offer: "bg-emerald-500", onboarding: "bg-amber-500", reminder: "bg-sky-500" };

export default function Notifications() {
  const [only, setOnly] = useState("all");
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");
  const navigate = useNavigate();
  const load = useCallback(() => {
    notificationService.list({ unread: only === "unread" }).then(setRows).catch((x) => setErr(errorText(x)));
  }, [only]);
  useEffect(() => { load(); }, [load]);
  const open = async (n) => {
    if (!n.read) notificationService.read(n.id).then(() => window.dispatchEvent(new Event("recruit-notifications"))).catch(() => {});
    if (n.link) navigate(n.link); else load();
  };
  const readAll = async () => {
    try { await notificationService.readAll(); window.dispatchEvent(new Event("recruit-notifications")); load(); } catch (x) { setErr(errorText(x)); }
  };
  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="Notifications" icon={IconBell}
        description="Everything that happened in your pipeline. Candidates get their own updates by e-mail and in their portal."
        actions={<button data-plain type="button" className="ui-btn-ghost" onClick={readAll}>Mark all as read</button>} />
      <SegTabs tabs={[{ id: "all", label: "All" }, { id: "unread", label: "Unread" }]} value={only} onChange={setOnly} />
      <ErrorBox>{err}</ErrorBox>
      {rows === null ? <Loading /> : rows.length === 0 ? <EmptyState icon={IconBell} title="No notifications">You're up to date.</EmptyState> : (
        <ul className="ui-card divide-y divide-slate-100">
          {rows.map((n) => (
            <li key={n.id}>
              <button data-plain type="button" onClick={() => open(n)} className={`flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-slate-50 ${n.read ? "" : "bg-brand-50/40"}`}>
                <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${n.read ? "bg-slate-300" : DOT[n.kind] || "bg-brand-500"}`} />
                <span className="min-w-0 flex-1">
                  <span className={`block text-sm ${n.read ? "text-slate-700" : "font-semibold text-navy-900"}`}>{n.title}</span>
                  {n.body && <span className="block truncate text-xs text-slate-500">{n.body}</span>}
                </span>
                <span className="shrink-0 text-xs text-slate-500">{fmtDateTime(n.created_at)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
