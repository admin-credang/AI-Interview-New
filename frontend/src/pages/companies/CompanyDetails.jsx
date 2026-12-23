// v124 Phase 1: company details - overview, jobs, team (members and roles)
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Avatar, Card, EmptyState, Field, LineTabs, PageHeader, Table } from "../../components/ui";
import { IconBriefcase, IconFileText, IconLayers, IconPlus, IconSettings, IconUsers } from "../../components/dashboard/icons";
import { ErrorBox, JobStatusPill, Loading, SkillChips, fmtDate, inputCls } from "../../components/recruitment/common";
import companyService, { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";
import { RoundsEditor } from "../pipeline/PipelineSettings";
import AptitudeEditor from "../../components/recruitment/AptitudeEditor";
import RecruitSettingsPanel from "../../components/recruitment/RecruitSettingsPanel";

export default function CompanyDetails() {
  const { companyId } = useParams();
  const navigate = useNavigate();
  const [company, setCompany] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [members, setMembers] = useState([]);
  const [tab, setTab] = useState("jobs");
  const [error, setError] = useState("");
  const [invite, setInvite] = useState({ email: "", role: "recruiter" });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    Promise.all([companyService.get(companyId), jobService.list({ company_id: companyId }), companyService.members(companyId)])
      .then(([c, j, m]) => { if (alive) { setCompany(c); setJobs(j); setMembers(m); } })
      .catch((e) => alive && setError(errorText(e)));
    return () => { alive = false; };
  }, [companyId]);

  if (error && !company) return <ErrorBox>{error}</ErrorBox>;
  if (!company) return <Loading />;
  const owner = company.my_role === "owner";
  const canEdit = owner || company.my_role === "recruiter";

  const addMember = async (e) => {
    e.preventDefault();
    setBusy(true); setError("");
    try {
      const m = await companyService.addMember(companyId, invite);
      setMembers((list) => [...list.filter((x) => x.user_id !== m.user_id), m]);
      setInvite({ email: "", role: "recruiter" });
    } catch (err) { setError(errorText(err)); }
    setBusy(false);
  };
  const removeMember = async (uid) => {
    try { await companyService.removeMember(companyId, uid); setMembers((l) => l.filter((x) => x.user_id !== uid)); }
    catch (err) { setError(errorText(err)); }
  };
  const archive = async () => {
    if (!window.confirm(`Archive ${company.name}? Its jobs and candidates are kept and you can restore it later.`)) return;
    try { await companyService.archive(companyId); navigate("/dashboard/companies"); } catch (err) { setError(errorText(err)); }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Client Settings"
        title={company.name}
        icon={IconLayers}
        description={[company.industry, company.location].filter(Boolean).join(" · ") || undefined}
        actions={
          <>
            {canEdit && <Link to={`/dashboard/jobs/new?company=${company.id}`} className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> New job</Link>}
            {canEdit && <Link to={`/dashboard/companies/${company.id}/edit`} className="ui-btn-ghost">Edit</Link>}
            {owner && !company.archived_at && <button data-plain type="button" onClick={archive} className="ui-btn-ghost text-rose-600">Archive</button>}
          </>
        }
      />
      {company.archived_at && <ErrorBox>This company is archived. Restore it from Client Settings → Archived.</ErrorBox>}
      <LineTabs
        tabs={[
          { id: "jobs", label: `Jobs & skills (${jobs.length})`, icon: IconBriefcase }, { id: "rounds", label: "Interview rounds", icon: IconLayers },
          { id: "aptitude", label: "Aptitude test", icon: IconFileText },
          { id: "settings", label: "Autopilot & messages", icon: IconSettings }, { id: "team", label: `Team (${members.length})`, icon: IconUsers },
          { id: "overview", label: "About", icon: IconLayers },
        ]}
        value={tab}
        onChange={setTab}
      />
      <ErrorBox>{error}</ErrorBox>

      {tab === "rounds" && <RoundsEditor embeddedCompany={company.id} jobs={jobs} readOnly={!canEdit} />}
      {tab === "aptitude" && <AptitudeEditor jobs={jobs} readOnly={!canEdit} />}
      {tab === "settings" && <RecruitSettingsPanel companyId={company.id} />}

      {tab === "overview" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card title="About" className="lg:col-span-2">
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-600">{company.description || "No description yet."}</p>
            <dl className="mt-5 grid gap-3 text-sm sm:grid-cols-2">
              {[["Email", company.email], ["Website", company.website], ["Industry", company.industry], ["Location", company.location], ["Created", fmtDate(company.created_at)]].map(([k, v]) => (
                <div key={k}><dt className="text-xs font-semibold text-slate-500">{k}</dt><dd className="mt-0.5 break-all text-navy-900">{k === "Website" && v ? <a href={v} target="_blank" rel="noreferrer">{v}</a> : v || "—"}</dd></div>
              ))}
            </dl>
          </Card>
          <div className="space-y-6">
            <Card title="Recruiter">
              <div className="flex items-center gap-3">
                <Avatar name={company.recruiter_name || "?"} tone="brand" />
                <div className="min-w-0 text-sm">
                  <div className="font-semibold text-navy-900">{company.recruiter_name || "—"}</div>
                  <div className="truncate text-slate-500">{company.recruiter_email || "No email"}</div>
                  {company.recruiter_phone && <div className="text-slate-500">{company.recruiter_phone}</div>}
                </div>
              </div>
            </Card>
            <Card title="At a glance">
              <div className="grid grid-cols-3 gap-2 text-center">
                {[["Jobs", company.jobs_count], ["Open", company.open_jobs], ["Candidates", company.candidates_count]].map(([l, v]) => (
                  <div key={l} className="rounded-xl bg-slate-50 py-3"><div className="text-xl font-bold text-navy-900">{v}</div><div className="text-[11px] text-slate-500">{l}</div></div>
                ))}
              </div>
              <Link to={`/dashboard/ats/candidates?company=${company.id}`} className="mt-4 block text-sm font-semibold">View candidates →</Link>
            </Card>
          </div>
        </div>
      )}

      {tab === "jobs" && (
        <Card padded={false}>
          {jobs.length === 0 ? (
            <div className="p-6"><EmptyState icon={<IconBriefcase />} title="No jobs yet" action={canEdit ? <Link to={`/dashboard/jobs/new?company=${company.id}`} className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Create a job</Link> : null} /></div>
          ) : (
            <Table head={["Job", "Required skills", "Experience", "Candidates", "Status", ""]}>
              {jobs.map((j) => (
                <tr key={j.id} className="hover:bg-slate-50/70">
                  <td className="px-5 py-3"><Link to={`/dashboard/jobs/${j.id}`} className="font-semibold text-navy-900 hover:text-brand-700">{j.title}</Link><div className="text-xs text-slate-500">{j.department || "—"}</div></td>
                  <td className="px-5 py-3">{j.required_skills?.length ? <SkillChips skills={j.required_skills} /> : <span className="text-xs text-amber-700">Add skills to get an ATS score</span>}</td>
                  <td className="px-5 py-3 text-slate-600">{j.experience_required || "—"}</td>
                  <td className="px-5 py-3 text-slate-600">{j.applications_count}</td>
                  <td className="px-5 py-3"><JobStatusPill status={j.status} /></td>
                  <td className="whitespace-nowrap px-5 py-3 text-right"><Link to={`/dashboard/pipeline?job=${j.id}`} className="font-semibold text-brand-700">Pipeline</Link>{canEdit && <> · <Link to={`/dashboard/jobs/${j.id}/edit`} className="font-semibold text-brand-700">Edit</Link></>}</td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}

      {tab === "team" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Card title="People with access" className="lg:col-span-2" padded={false}>
            <Table head={["Name", "Email", "Role", ""]} minWidth={520}>
              {members.map((m) => (
                <tr key={m.user_id}>
                  <td className="px-5 py-3 font-medium text-navy-900">{m.name || "—"}</td>
                  <td className="px-5 py-3 text-slate-600">{m.email}</td>
                  <td className="px-5 py-3"><span className="ui-pill bg-slate-100 text-slate-700">{m.role}</span></td>
                  <td className="px-5 py-3 text-right">{owner && m.user_id !== company.created_by && <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => removeMember(m.user_id)}>Remove</button>}</td>
                </tr>
              ))}
            </Table>
          </Card>
          <Card title="Roles">
            <ul className="space-y-2 text-sm text-slate-600">
              <li><b className="text-navy-900">Owner</b> – everything, incl. team and archive</li>
              <li><b className="text-navy-900">Recruiter</b> – jobs, candidates, applications</li>
              <li><b className="text-navy-900">Viewer</b> – read only</li>
            </ul>
            {owner && (
              <form onSubmit={addMember} className="mt-5 space-y-3 border-t border-slate-100 pt-5">
                <Field label="Add a recruiter by email" hint="They need an interviewer account on this platform."><input type="email" required value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} className={inputCls} /></Field>
                <Field label="Role">
                  <select value={invite.role} onChange={(e) => setInvite({ ...invite, role: e.target.value })} className={inputCls}>
                    <option value="recruiter">Recruiter</option><option value="viewer">Viewer</option><option value="owner">Owner</option>
                  </select>
                </Field>
                <button type="submit" className="ui-btn w-full justify-center" disabled={busy}>{busy ? "Adding…" : "Add to team"}</button>
              </form>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
