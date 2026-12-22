// v124 Phase 2: jobs across my companies
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Card, EmptyState, PageHeader, SegTabs, Table } from "../../components/ui";
import { IconBriefcase, IconPlus, IconSearch } from "../../components/dashboard/icons";
import { ErrorBox, JobStatusPill, Loading, fmtDate, inputCls, useCompanies } from "../../components/recruitment/common";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";

export default function JobList() {
  const { companies } = useCompanies();
  const [company, setCompany] = useState("");
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    setRows(null);
    const t = setTimeout(() => {
      jobService.list({ company_id: company || undefined, status: status || undefined, q: q || undefined })
        .then((r) => alive && setRows(r))
        .catch((e) => alive && (setError(errorText(e)), setRows([])));
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [company, status, q]);

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Recruitment" title="Jobs" icon={IconBriefcase}
        description="Every open role across your companies."
        actions={<Link to="/dashboard/jobs/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> New job</Link>} />
      <div className="flex flex-wrap items-center gap-3">
        <SegTabs
          tabs={[{ id: "", label: "All" }, { id: "open", label: "Open" }, { id: "draft", label: "Draft" }, { id: "closed", label: "Closed" }, { id: "archived", label: "Archived" }]}
          value={status} onChange={setStatus} />
        <label className="sr-only" htmlFor="job-company">Company</label>
        <select id="job-company" value={company} onChange={(e) => setCompany(e.target.value)} className={`${inputCls} max-w-[220px]`}>
          <option value="">All companies</option>
          {(companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <label className="relative flex-1 min-w-[200px] max-w-sm">
          <span className="sr-only">Search jobs</span>
          <span className="absolute left-3 top-1/2 -translate-y-1/2"><IconSearch /></span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search job titles" className="ui-input w-full pl-10" />
        </label>
      </div>
      <ErrorBox>{error}</ErrorBox>
      <Card padded={false}>
        {rows === null ? <Loading /> : rows.length === 0 ? (
          <div className="p-6">
            <EmptyState icon={<IconBriefcase />} title="No jobs found"
              action={companies?.length ? <Link to="/dashboard/jobs/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Create a job</Link> : <Link to="/dashboard/companies/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Create a company first</Link>} />
          </div>
        ) : (
          <Table head={["Job", "Company", "Experience", "Location", "Positions", "Applications", "Status", "Deadline"]} minWidth={900}>
            {rows.map((j) => (
              <tr key={j.id} className="hover:bg-slate-50/70">
                <td className="px-5 py-3"><Link to={`/dashboard/jobs/${j.id}`} className="font-semibold text-navy-900 hover:text-brand-700">{j.title}</Link><div className="text-xs text-slate-500">{[j.department, j.employment_type].filter(Boolean).join(" · ")}</div></td>
                <td className="px-5 py-3 text-slate-600">{j.company_name}</td>
                <td className="px-5 py-3 text-slate-600">{j.experience_required || "—"}</td>
                <td className="px-5 py-3 text-slate-600">{j.location || "—"}</td>
                <td className="px-5 py-3 text-slate-600">{j.open_positions}</td>
                <td className="px-5 py-3 text-slate-600">{j.applications_count}</td>
                <td className="px-5 py-3"><JobStatusPill status={j.status} /></td>
                <td className="px-5 py-3 text-slate-600">{fmtDate(j.deadline)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
