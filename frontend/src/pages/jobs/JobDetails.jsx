// v124 Phase 2/3: job details + its applicants ranked by resume match
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Avatar, Card, EmptyState, LineTabs, PageHeader, Table } from "../../components/ui";
import { IconBriefcase, IconPlus, IconUsers } from "../../components/dashboard/icons";
import { AppStatusPill, ErrorBox, JobStatusPill, Loading, MatchBadge, SkillChips, fmtDate, money } from "../../components/recruitment/common";
import applicationService from "../../services/applicationService";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";

export default function JobDetails() {
  const { jobId } = useParams();
  const navigate = useNavigate();
  const [job, setJob] = useState(null);
  const [apps, setApps] = useState([]);
  const [tab, setTab] = useState("applicants");
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    Promise.all([jobService.get(jobId), applicationService.list({ job_id: jobId })])
      .then(([j, a]) => { if (alive) { setJob(j); setApps(a); } })
      .catch((e) => alive && setError(errorText(e)));
    return () => { alive = false; };
  }, [jobId]);

  if (error && !job) return <ErrorBox>{error}</ErrorBox>;
  if (!job) return <Loading />;

  const setStatus = async (status) => {
    try { setJob(await jobService.setStatus(job.id, status)); } catch (e) { setError(errorText(e)); }
  };
  const salary = [money(job.salary_min, job.salary_currency), money(job.salary_max, job.salary_currency)].filter(Boolean).join(" – ");

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow={`Recruitment · ${job.company_name || "Job"}`}
        title={job.title}
        icon={IconBriefcase}
        description={[job.department, job.employment_type, job.location, job.experience_required].filter(Boolean).join(" · ")}
        actions={
          <>
            <Link to={`/dashboard/ats/candidates/new?company=${job.company_id}&job=${job.id}`} className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Add candidate</Link>
            <Link to={`/dashboard/jobs/${job.id}/edit`} className="ui-btn-ghost">Edit</Link>
            {job.status !== "open" && job.status !== "archived" && <button data-plain type="button" className="ui-btn-ghost" onClick={() => setStatus("open")}>Publish</button>}
            {job.status === "open" && <button data-plain type="button" className="ui-btn-ghost" onClick={() => setStatus("closed")}>Close</button>}
            {job.status !== "archived" ? (
              <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={async () => {
                if (!window.confirm("Archive this job? Its applications are kept.")) return;
                try { await jobService.archive(job.id); navigate("/dashboard/jobs"); } catch (e) { setError(errorText(e)); }
              }}>Archive</button>
            ) : <button data-plain type="button" className="ui-btn-ghost" onClick={() => setStatus("draft")}>Restore as draft</button>}
          </>
        }
      />
      <div className="flex flex-wrap items-center gap-2"><JobStatusPill status={job.status} /><span className="text-sm text-slate-500">{job.open_positions} position(s) · deadline {fmtDate(job.deadline)}{salary ? ` · ${salary}` : ""}</span></div>
      <ErrorBox>{error}</ErrorBox>
      <LineTabs tabs={[{ id: "applicants", label: `Applicants (${apps.length})`, icon: IconUsers }, { id: "details", label: "Job details", icon: IconBriefcase }]} value={tab} onChange={setTab} />

      {tab === "details" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card title="Description" className="lg:col-span-2"><p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-600">{job.description || "No description yet."}</p></Card>
          <Card title="Required skills"><SkillChips skills={job.required_skills} empty="No skills listed: candidates can't be matched yet." /></Card>
        </div>
      )}

      {tab === "applicants" && (
        <Card padded={false}>
          {apps.length === 0 ? (
            <div className="p-6"><EmptyState icon={<IconUsers />} title="No applicants yet" action={<Link to={`/dashboard/ats/candidates/new?company=${job.company_id}&job=${job.id}`} className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Add a candidate</Link>}>Add a candidate and upload the resume: the match score shows here.</EmptyState></div>
          ) : (
            <Table head={["Candidate", "Match", "Skills found", "Missing", "Stage", "Status", "Applied"]} minWidth={900}>
              {apps.map((a) => (
                <tr key={a.id} className="hover:bg-slate-50/70">
                  <td className="px-5 py-3"><Link to={`/dashboard/ats/candidates/${a.candidate_id}`} className="flex items-center gap-3"><Avatar name={a.candidate_name} size="sm" /><span><span className="block font-semibold text-navy-900">{a.candidate_name}</span><span className="text-xs text-slate-500">{a.candidate_email}</span></span></Link></td>
                  <td className="px-5 py-3"><MatchBadge score={a.match_score} /></td>
                  <td className="px-5 py-3"><SkillChips skills={a.match_details?.matched} tone="emerald" empty="—" /></td>
                  <td className="px-5 py-3"><SkillChips skills={a.match_details?.missing} tone="rose" empty="—" /></td>
                  <td className="px-5 py-3 text-slate-600 capitalize">{a.current_stage}</td>
                  <td className="px-5 py-3"><AppStatusPill status={a.status} /></td>
                  <td className="px-5 py-3 text-slate-600">{fmtDate(a.applied_at)}</td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}
    </div>
  );
}
