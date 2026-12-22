// v125 Phase 6: interview schedule - upcoming / past rounds, AI interview status, feedback
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState, PageHeader, SegTabs, Table } from "../../components/ui";
import { IconCalendar } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDateTime } from "../../components/recruitment/common";
import { FeedbackDialog, ScheduleDialog, ScheduleStatus } from "../../components/recruitment/flow";
import { errorText } from "../../services/companyService";
import { SCHEDULE_MODES, scheduleService } from "../../services/recruitFlowService";

const MODE = Object.fromEntries([...SCHEDULE_MODES, ["ai", "AI interview"]]);

export default function Schedule() {
  const [when, setWhen] = useState("upcoming");
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");
  const [dlg, setDlg] = useState(null);
  const load = useCallback(() => {
    scheduleService.list({ when }).then((r) => { setRows(r); setErr(""); }).catch((x) => setErr(errorText(x)));
  }, [when]);
  useEffect(() => { setRows(null); load(); }, [load]);
  const cancel = async (s) => {
    if (!window.confirm(`Cancel ${s.title} with ${s.candidate_name}? They are told by e-mail.`)) return;
    try { await scheduleService.cancel(s.id, { notify_candidate: true }); load(); } catch (x) { setErr(errorText(x)); }
  };
  const done = () => { setDlg(null); load(); };

  return (
    <div className="space-y-5">
      <PageHeader eyebrow="Recruitment" title="Interview schedule" icon={IconCalendar}
        description="Every round across your jobs: AI interviews, Google Meet / Zoom / Teams, phone and in-person. Candidates get a reminder e-mail 24 hours before." />
      <SegTabs tabs={[{ id: "upcoming", label: "Upcoming" }, { id: "past", label: "Past" }, { id: "all", label: "All" }]} value={when} onChange={setWhen} />
      <ErrorBox>{err}</ErrorBox>
      {rows === null ? <Loading /> : rows.length === 0 ? (
        <EmptyState icon={IconCalendar} title="No interviews here">Schedule rounds from the pipeline, a candidate profile or AI Inbox.</EmptyState>
      ) : (
        <Table head={["When", "Candidate", "Round", "How", "Status", ""]}>
          {rows.map((s) => (
            <tr key={s.id} className="border-t border-slate-100 align-top">
              <td className="px-4 py-3 text-sm text-navy-900">{s.start_at ? fmtDateTime(s.start_at) : <span className="text-slate-500">Link sent {fmtDateTime(s.created_at)}</span>}<div className="text-xs text-slate-500">{s.start_at ? `${s.duration_min} min` : ""}</div></td>
              <td className="px-4 py-3 text-sm"><Link to={`/dashboard/ats/candidates/${s.candidate_id}`} className="font-semibold text-navy-900 hover:text-brand-700">{s.candidate_name}</Link><div className="text-xs text-slate-500">{s.job_title}</div></td>
              <td className="px-4 py-3 text-sm text-slate-700">{s.title}{s.interviewers?.length ? <div className="text-xs text-slate-500">{s.interviewers.join(", ")}</div> : null}</td>
              <td className="px-4 py-3 text-sm text-slate-700">{MODE[s.mode] || s.mode}{s.calendar ? <div className="text-xs text-emerald-700">In Google Calendar</div> : null}</td>
              <td className="px-4 py-3"><ScheduleStatus s={s} />{s.recommendation && <div className="mt-1 text-xs text-slate-600">{s.rating}/5 · {s.recommendation.replace("_", " ")}</div>}</td>
              <td className="px-4 py-3 text-right text-sm">
                <div className="flex flex-wrap justify-end gap-3">
                  {s.meeting_link && ["scheduled", "invited"].includes(s.status) && <a href={s.meeting_link} target="_blank" rel="noreferrer" className="font-semibold text-brand-700">Join</a>}
                  {s.session_id && <Link to={`/dashboard/candidates/${s.session_id}`} className="font-semibold text-brand-700">AI report</Link>}
                  {s.status === "scheduled" && <>
                    <button data-plain type="button" className="font-semibold text-brand-700" onClick={() => setDlg({ t: "fb", s })}>Feedback</button>
                    <button data-plain type="button" className="font-semibold text-slate-600" onClick={() => setDlg({ t: "re", s })}>Reschedule</button>
                    <button data-plain type="button" className="font-semibold text-rose-600" onClick={() => cancel(s)}>Cancel</button>
                  </>}
                </div>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {dlg?.t === "fb" && <FeedbackDialog schedule={dlg.s} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "re" && <ScheduleDialog app={dlg.s.application_id} name={dlg.s.candidate_name} existing={dlg.s} onClose={() => setDlg(null)} onDone={done} />}
    </div>
  );
}
