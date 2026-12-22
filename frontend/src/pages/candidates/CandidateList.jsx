// v124 Phase 3: candidates (ATS) list + add candidate
import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Avatar, Card, EmptyState, Field, PageHeader, Table } from "../../components/ui";
import { IconPlus, IconSearch, IconUsers } from "../../components/dashboard/icons";
import { AppStatusPill, ErrorBox, Loading, MatchBadge, SkillChips, fmtDate, inputCls, useCompanies } from "../../components/recruitment/common";
import candidateService from "../../services/candidateService";
import { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";

export default function CandidateList() {
  const [params] = useSearchParams();
  const { companies } = useCompanies();
  const [company, setCompany] = useState(params.get("company") || "");
  const [jobs, setJobs] = useState([]);
  const [job, setJob] = useState("");
  const [q, setQ] = useState("");
  const [skill, setSkill] = useState("");
  const [rows, setRows] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    jobService.list({ company_id: company || undefined }).then(setJobs).catch(() => setJobs([]));
    setJob("");
  }, [company]);

  useEffect(() => {
    let alive = true;
    setRows(null);
    const t = setTimeout(() => {
      candidateService.list({ company_id: company || undefined, job_id: job || undefined, q: q || undefined, skill: skill || undefined })
        .then((r) => alive && setRows(r))
        .catch((e) => alive && (setError(errorText(e)), setRows([])));
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [company, job, q, skill]);

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Recruitment · ATS" title="Candidates" icon={IconUsers}
        description="Candidate profiles and their job applications. Upload a resume and the skills, experience and job match are filled in for you."
        actions={<Link to={`/dashboard/ats/candidates/new${company ? `?company=${company}` : ""}`} className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Add candidate</Link>} />
      <div className="flex flex-wrap items-center gap-3">
        <label className="sr-only" htmlFor="c-company">Company</label>
        <select id="c-company" value={company} onChange={(e) => setCompany(e.target.value)} className={`${inputCls} max-w-[200px]`}>
          <option value="">All companies</option>
          {(companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <label className="sr-only" htmlFor="c-job">Job</label>
        <select id="c-job" value={job} onChange={(e) => setJob(e.target.value)} className={`${inputCls} max-w-[220px]`}>
          <option value="">All jobs</option>
          {jobs.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
        </select>
        <label className="relative flex-1 min-w-[200px] max-w-xs">
          <span className="sr-only">Search candidates</span>
          <span className="absolute left-3 top-1/2 -translate-y-1/2"><IconSearch /></span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name, email or title" className="ui-input w-full pl-10" />
        </label>
        <label className="sr-only" htmlFor="c-skill">Skill</label>
        <input id="c-skill" value={skill} onChange={(e) => setSkill(e.target.value)} placeholder="Skill, e.g. Python" className={`${inputCls} max-w-[180px]`} />
      </div>
      <ErrorBox>{error}</ErrorBox>
      <Card padded={false}>
        {rows === null ? <Loading /> : rows.length === 0 ? (
          <div className="p-6"><EmptyState icon={<IconUsers />} title="No candidates found" action={<Link to="/dashboard/ats/candidates/new" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700"><IconPlus /> Add a candidate</Link>} /></div>
        ) : (
          <Table head={["Candidate", "Company", "Experience", "Skills", "Applications", "Best match", "Added"]} minWidth={980}>
            {rows.map((c) => {
              const best = [...(c.applications || [])].sort((a, b) => (b.match_score ?? -1) - (a.match_score ?? -1))[0];
              return (
                <tr key={c.id} className="hover:bg-slate-50/70">
                  <td className="px-5 py-3"><Link to={`/dashboard/ats/candidates/${c.id}`} className="flex items-center gap-3"><Avatar name={c.name} size="sm" /><span className="min-w-0"><span className="block font-semibold text-navy-900">{c.name}</span><span className="text-xs text-slate-500">{c.current_title || c.email}</span></span></Link></td>
                  <td className="px-5 py-3 text-slate-600">{c.company_name}</td>
                  <td className="px-5 py-3 text-slate-600">{c.experience_years != null ? `${c.experience_years} yrs` : "—"}</td>
                  <td className="px-5 py-3"><SkillChips skills={(c.skills || []).slice(0, 4)} empty="—" />{(c.skills || []).length > 4 && <span className="text-xs text-slate-500">+{c.skills.length - 4} more</span>}</td>
                  <td className="px-5 py-3 text-slate-600">{(c.applications || []).length ? c.applications.map((a) => <div key={a.id} className="flex items-center gap-2 text-xs"><span className="truncate">{a.job_title}</span><AppStatusPill status={a.status} /></div>) : "—"}</td>
                  <td className="px-5 py-3">{best ? <MatchBadge score={best.match_score} /> : "—"}</td>
                  <td className="px-5 py-3 text-slate-600">{fmtDate(c.created_at)}</td>
                </tr>
              );
            })}
          </Table>
        )}
      </Card>
    </div>
  );
}

export function AddCandidate() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { companies } = useCompanies();
  const [form, setForm] = useState({ company_id: params.get("company") || "", job_id: params.get("job") || "", name: "", email: "", phone: "", location: "", linkedin_url: "", source: "" });
  const [file, setFile] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  useEffect(() => {
    if (!form.company_id && companies?.length === 1) setForm((f) => ({ ...f, company_id: companies[0].id }));
  }, [companies, form.company_id]);
  useEffect(() => {
    if (!form.company_id) { setJobs([]); return; }
    jobService.list({ company_id: form.company_id }).then((j) => setJobs(j.filter((x) => x.status === "open" || x.status === "draft"))).catch(() => setJobs([]));
  }, [form.company_id]);

  const set = (k) => (e) => { setForm({ ...form, [k]: e.target.value }); setError(""); };
  const submit = async (e) => {
    e.preventDefault();
    if (!form.company_id) return setError("Choose the company.");
    setBusy("Saving the candidate…");
    try {
      const body = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, v.trim ? (v.trim() || null) : v]));
      const c = await candidateService.create(body);
      if (file) {
        setBusy("Reading the resume (skills, experience, job match)…");
        try { await candidateService.uploadResume(c.id, file); } catch (err) {
          navigate(`/dashboard/ats/candidates/${c.id}?resumeError=${encodeURIComponent(errorText(err, err.message))}`);
          return;
        }
      }
      navigate(`/dashboard/ats/candidates/${c.id}`);
    } catch (err) {
      setError(errorText(err));
      setBusy("");
    }
  };

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader eyebrow="Recruitment · ATS" title="Add candidate" icon={IconUsers} description="Upload the resume to fill in skills, experience and education automatically." />
      <form onSubmit={submit} className="space-y-6">
        <Card title="Candidate">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Company *">
              <select required value={form.company_id} onChange={set("company_id")} className={inputCls}>
                <option value="">{companies === null ? "Loading…" : "Choose a company"}</option>
                {(companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="Apply to job (optional)">
              <select value={form.job_id} onChange={set("job_id")} className={inputCls}>
                <option value="">No job yet</option>
                {jobs.map((j) => <option key={j.id} value={j.id}>{j.title}{j.status === "draft" ? " (draft)" : ""}</option>)}
              </select>
            </Field>
            <Field label="Full name *"><input required value={form.name} onChange={set("name")} className={inputCls} /></Field>
            <Field label="Email *"><input required type="email" value={form.email} onChange={set("email")} className={inputCls} /></Field>
            <Field label="Phone"><input value={form.phone} onChange={set("phone")} className={inputCls} placeholder="+91 98765 43210" /></Field>
            <Field label="Location"><input value={form.location} onChange={set("location")} className={inputCls} /></Field>
            <Field label="LinkedIn URL"><input value={form.linkedin_url} onChange={set("linkedin_url")} className={inputCls} placeholder="linkedin.com/in/…" /></Field>
            <Field label="Source"><input value={form.source} onChange={set("source")} className={inputCls} placeholder="e.g. LinkedIn, Referral" /></Field>
            <div className="sm:col-span-2">
              <Field label="Resume (PDF or Word, up to 5 MB)">
                <input type="file" accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document" onChange={(e) => setFile(e.target.files?.[0] || null)} className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-brand-700" />
              </Field>
            </div>
          </div>
        </Card>
        <ErrorBox>{error}</ErrorBox>
        <div className="flex items-center justify-end gap-3">
          {busy && <span className="text-sm text-slate-500" role="status">{busy}</span>}
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => navigate(-1)}>Cancel</button>
          <button type="submit" className="ui-btn" disabled={Boolean(busy)}>Add candidate</button>
        </div>
      </form>
    </div>
  );
}
