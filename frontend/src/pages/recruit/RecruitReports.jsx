// v125 Phase 10: recruitment reports - funnel, conversion, time to hire, offers, sources, jobs, CSV
import { useEffect, useState } from "react";
import { Card, PageHeader, Table } from "../../components/ui";
import { IconBarChart } from "../../components/dashboard/icons";
import { ErrorBox, Loading, inputCls, useCompanies } from "../../components/recruitment/common";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";
import { reportService } from "../../services/recruitFlowService";

const Stat = ({ label, value, hint }) => (
  <div className="ui-card p-4">
    <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
    <p className="mt-1 text-2xl font-bold text-navy-900">{value ?? "—"}</p>
    {hint && <p className="text-xs text-slate-500">{hint}</p>}
  </div>
);

export default function RecruitReports() {
  const { companies } = useCompanies();
  const [companyId, setCompanyId] = useState("");
  const [jobs, setJobs] = useState([]);
  const [jobId, setJobId] = useState("");
  const [days, setDays] = useState("");
  const [r, setR] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => { if (!companyId && companies?.length) setCompanyId(companies[0].id); }, [companies, companyId]);
  useEffect(() => { if (companyId) jobService.list({ company_id: companyId }).then(setJobs).catch(() => setJobs([])); setJobId(""); }, [companyId]);
  const params = { company_id: companyId || undefined, job_id: jobId || undefined, days: days || undefined };
  useEffect(() => {
    if (!companyId) return;
    setR(null);
    reportService.get(params).then((x) => { setR(x); setErr(""); }).catch((x) => setErr(errorText(x)));
  }, [companyId, jobId, days]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = r?.totals || {};
  const top = Math.max(1, ...(r?.funnel || []).map((f) => f.reached));
  const maxWeek = Math.max(1, ...(r?.weekly || []).map((w) => w.applications));
  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Recruitment" title="Hiring reports" icon={IconBarChart}
        description="How candidates move through your pipeline. Interview integrity flags stay in the interview reports for HR review."
        actions={<button data-plain type="button" className="ui-btn-ghost" disabled={!r} onClick={() => reportService.csv(params).catch((x) => setErr(errorText(x)))}>Export CSV</button>} />
      <div className="flex flex-wrap gap-3">
        <label className="sr-only" htmlFor="rr-co">Company</label>
        <select id="rr-co" className={`${inputCls} max-w-xs`} value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
          {(companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <label className="sr-only" htmlFor="rr-job">Job</label>
        <select id="rr-job" className={`${inputCls} max-w-xs`} value={jobId} onChange={(e) => setJobId(e.target.value)}>
          <option value="">All jobs</option>{jobs.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
        </select>
        <label className="sr-only" htmlFor="rr-d">Period</label>
        <select id="rr-d" className={`${inputCls} max-w-[180px]`} value={days} onChange={(e) => setDays(e.target.value)}>
          <option value="">All time</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option><option value="365">Last 12 months</option>
        </select>
      </div>
      <ErrorBox>{err}</ErrorBox>
      {companies && companies.length === 0 ? <p className="text-sm text-slate-500">Create a company first.</p> : !r ? <Loading /> : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Applications" value={t.applications} hint={`${t.active} in progress`} />
            <Stat label="Hired" value={t.hired} hint={t.avg_days_to_hire != null ? `${t.avg_days_to_hire} days to hire on average` : "Time to hire appears after the first hire"} />
            <Stat label="Offer acceptance" value={t.offer_acceptance != null ? `${t.offer_acceptance}%` : null} hint={`${t.offers_accepted} of ${t.offers_sent} sent`} />
            <Stat label="Avg AI interview" value={t.avg_ai_score != null ? `${t.avg_ai_score}%` : null} hint={`${t.ai_interviews} AI · ${t.interviews_scheduled} live rounds · avg match ${t.avg_match ?? "—"}%`} />
          </div>
          <div className="grid gap-6 lg:grid-cols-3">
            <Card title="Pipeline funnel" className="lg:col-span-2" description={r.funnel.length ? "Candidates who reached each stage (and % from the stage before)." : "Pick one company to see its funnel."}>
              <ul className="space-y-2.5">
                {r.funnel.map((f) => (
                  <li key={f.key} className="grid grid-cols-[140px_1fr_90px] items-center gap-3 text-sm">
                    <span className="truncate text-slate-700">{f.name}</span>
                    <span className="h-6 overflow-hidden rounded-md bg-slate-100"><span className={`block h-full rounded-md ${f.conversion === null ? "bg-rose-400" : "bg-brand-500"}`} style={{ width: `${(100 * f.reached) / top}%` }} /></span>
                    <span className="text-right font-semibold text-navy-900">{f.reached}<span className="ml-1 text-xs font-normal text-slate-500">{f.conversion != null ? `${f.conversion}%` : ""}</span></span>
                  </li>
                ))}
              </ul>
            </Card>
            <Card title="Sources">
              {r.sources.length ? <ul className="space-y-2 text-sm">{r.sources.map((s) => <li key={s.source} className="flex justify-between"><span className="capitalize text-slate-700">{s.source}</span><b className="text-navy-900">{s.count}</b></li>)}</ul> : <p className="text-sm text-slate-500">No applications yet.</p>}
            </Card>
          </div>
          <Card title="Applications per week">
            {r.weekly.length ? (
              <div className="flex h-36 items-end gap-1.5" role="img" aria-label="Applications per week">
                {r.weekly.map((w) => (
                  <div key={w.week} className="flex max-w-[56px] flex-1 flex-col items-center gap-1" title={`Week of ${w.week}: ${w.applications}`}>
                    <span className="text-[10px] text-slate-500">{w.applications}</span>
                    <span className="w-full rounded-t bg-brand-500" style={{ height: `${(100 * w.applications) / maxWeek}px` }} />
                    <span className="text-[10px] text-slate-500">{w.week.slice(5)}</span>
                  </div>
                ))}
              </div>
            ) : <p className="text-sm text-slate-500">No applications yet.</p>}
          </Card>
          <Card title="Jobs" padded={false}>
            <Table head={["Job", "Status", "Applicants", "In progress", "Hired", "Rejected"]} minWidth={560}>
              {r.jobs.map((j) => (
                <tr key={j.job_id} className="border-t border-slate-100 text-sm">
                  <td className="px-4 py-3 font-medium text-navy-900">{j.title}</td><td className="px-4 py-3 capitalize text-slate-600">{j.job_status}</td>
                  <td className="px-4 py-3">{j.applicants}</td><td className="px-4 py-3">{j.active}</td><td className="px-4 py-3">{j.hired}</td><td className="px-4 py-3">{j.rejected}</td>
                </tr>
              ))}
            </Table>
          </Card>
        </>
      )}
    </div>
  );
}
