// v127: reminders - every pending action, who gets it, when the next one goes (TalentFlow Reminders)
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState, PageHeader, SegTabs, Table } from "../../components/ui";
import { IconClock } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDateTime } from "../../components/recruitment/common";
import { errorText } from "../../services/companyService";
import { reminderService, settingsService } from "../../services/recruitFlowService";

const STATUS = { due: ["Due now", "bg-rose-50 text-rose-700"], scheduled: ["Scheduled", "bg-slate-100 text-slate-600"],
  reminded: ["Reminded", "bg-sky-50 text-sky-700"], sent: ["Sent", "bg-emerald-50 text-emerald-700"], max: ["Max reached", "bg-amber-50 text-amber-700"] };

export default function Reminders() {
  const [who, setWho] = useState("all");
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [auto, setAuto] = useState(null);
  const load = useCallback(() => reminderService.list().then((r) => { setRows(r); setErr(""); }).catch((x) => setErr(errorText(x))), []);
  useEffect(() => { load(); reminderService.status().then(setAuto).catch(() => {}); }, [load]);
  const send = async (r) => { try { await reminderService.send(r.key); setMsg(`Reminder sent to ${r.audience === "candidate" ? r.candidate : "the hiring team"}.`); load(); } catch (x) { setErr(errorText(x)); } };
  const runAll = async () => {
    try { const r = await settingsService.runCycle(); setMsg(`${r.reminders_sent} reminder(s) sent · ${r.ai_results} AI result(s) updated · ${r.autopilot_moves} Autopilot move(s).`); load(); }
    catch (x) { setErr(errorText(x)); }
  };
  const list = (rows || []).filter((r) => who === "all" || r.audience === who);
  const due = (rows || []).filter((r) => r.send_now).length;
  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="Reminders" icon={IconClock}
        description="Pending tests, assignments, interviews, documents and offers for candidates; reviews, scheduling, feedback and status updates for your team. Timing is set per company in Client Settings."
        actions={<button type="button" className="ui-btn" onClick={runAll}>Send due reminders{due ? ` (${due})` : ""}</button>} />
      <SegTabs tabs={[{ id: "all", label: "All", count: (rows || []).length }, { id: "candidate", label: "To candidates" }, { id: "recruiter", label: "To the team" }]} value={who} onChange={setWho} />
      {auto && <p className={`rounded-xl px-4 py-3 text-sm ${auto.automatic ? "bg-brand-50 text-slate-700" : "bg-amber-50 text-amber-800"}`}>
        {auto.automatic ? `Reminders are sent automatically, between 8 am and 8 pm.${auto.last_check ? ` Last checked ${fmtDateTime(auto.last_check)}.` : " The first check runs shortly after the server starts."}`
          : "Automatic sending is off on this server. Reminders only go out while somebody uses the app."}</p>}
      <ErrorBox>{err}</ErrorBox>
      {msg && <div className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{msg}</div>}
      {rows === null ? <Loading /> : list.length === 0 ? <EmptyState icon={IconClock} title="Nothing pending">No reminders are needed right now.</EmptyState> : (
        <Table head={["Reminder", "Candidate", "Due", "Sent", "Next", "Status", ""]}>
          {list.map((r) => {
            const [label, tone] = STATUS[r.status] || [r.status, "bg-slate-100"];
            return (
              <tr key={r.key} className="border-t border-slate-100 text-sm">
                <td className="px-4 py-3"><b className="text-navy-900">{r.label}</b><div className="text-xs capitalize text-slate-500">to {r.audience === "candidate" ? "candidate" : "hiring team"} · {r.stage}</div></td>
                <td className="px-4 py-3"><Link to={`/dashboard/ats/candidates/${r.candidate_id}`} className="font-semibold text-navy-900 hover:text-brand-700">{r.candidate}</Link><div className="text-xs text-slate-500">{r.job} · {r.company}</div></td>
                <td className="px-4 py-3">{fmtDateTime(r.due_at)}{r.overdue && <div className="text-xs font-semibold text-rose-600">Overdue</div>}</td>
                <td className="px-4 py-3">{r.count}/{r.max}{r.last_sent_at && <div className="text-xs text-slate-500">{fmtDateTime(r.last_sent_at)}</div>}</td>
                <td className="px-4 py-3 text-slate-600">{r.next_at ? fmtDateTime(r.next_at) : "—"}</td>
                <td className="px-4 py-3"><span className={`ui-pill ${tone}`}>{label}</span></td>
                <td className="px-4 py-3 text-right">{r.count < r.max && <button data-plain type="button" className="font-semibold text-brand-700" onClick={() => send(r)}>Send now</button>}</td>
              </tr>
            );
          })}
        </Table>
      )}
    </div>
  );
}
