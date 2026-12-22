// v124 Phase 2: job form. CreateJob = new; EditJob reuses it with a jobId.
import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Card, Field, PageHeader } from "../../components/ui";
import { IconBriefcase } from "../../components/dashboard/icons";
import { ErrorBox, Loading, SkillChips, inputCls, useCompanies } from "../../components/recruitment/common";
import { errorText } from "../../services/companyService";
import jobService, { EMPLOYMENT_TYPES } from "../../services/jobService";

const EMPTY = {
  company_id: "", title: "", department: "", experience_required: "", employment_type: "Full Time", location: "",
  required_skills: "", description: "", open_positions: 1, salary_min: "", salary_max: "", salary_currency: "INR",
  deadline: "", status: "draft",
};

export function JobForm({ jobId }) {
  const editing = Boolean(jobId);
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { companies, error: compErr } = useCompanies();
  const [form, setForm] = useState(editing ? null : { ...EMPTY, company_id: params.get("company") || "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editing) return;
    jobService.get(jobId).then((j) => setForm({
      ...EMPTY, ...Object.fromEntries(Object.keys(EMPTY).map((k) => [k, j[k] ?? ""])),
      required_skills: (j.required_skills || []).join(", "),
    })).catch((e) => { setError(errorText(e)); setForm(EMPTY); });
  }, [jobId, editing]);

  useEffect(() => {
    if (!editing && form && !form.company_id && companies?.length === 1) setForm((f) => ({ ...f, company_id: companies[0].id }));
  }, [companies, editing, form]);

  if (!form) return <Loading />;
  const set = (k) => (e) => { setForm({ ...form, [k]: e.target.value }); setError(""); };
  const skills = form.required_skills.split(/[,\n;]+/).map((s) => s.trim()).filter(Boolean);

  const submit = async (e, statusOverride) => {
    e?.preventDefault();
    if (!form.company_id) return setError("Choose the company this job is for.");
    if (!form.title.trim()) return setError("Job title is required.");
    const num = (v) => (v === "" || v === null ? null : Number(v));
    const body = {
      title: form.title.trim(), department: form.department.trim() || null, description: form.description.trim() || null,
      experience_required: form.experience_required.trim() || null, employment_type: form.employment_type || null,
      location: form.location.trim() || null, required_skills: skills, open_positions: Number(form.open_positions) || 1,
      salary_min: num(form.salary_min), salary_max: num(form.salary_max), salary_currency: form.salary_currency || "INR",
      deadline: form.deadline || null, status: statusOverride || form.status,
    };
    if (body.salary_min !== null && body.salary_max !== null && body.salary_min > body.salary_max) return setError("Minimum salary can't be more than the maximum.");
    setBusy(true);
    try {
      const saved = editing ? await jobService.update(jobId, body) : await jobService.create({ ...body, company_id: form.company_id });
      navigate(`/dashboard/jobs/${saved.id}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <div className="max-w-4xl space-y-6">
      <PageHeader eyebrow="Recruitment · Jobs" title={editing ? "Edit job" : "New job"} icon={IconBriefcase}
        description="Required skills are used to match candidates' resumes to this job." />
      <form onSubmit={submit} className="space-y-6">
        <Card title="Job">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Company *">
              <select value={form.company_id} onChange={set("company_id")} disabled={editing} className={inputCls} required>
                <option value="">{companies === null ? "Loading…" : companies.length ? "Choose a company" : "Create a company first"}</option>
                {(companies || []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="Job title *"><input required value={form.title} onChange={set("title")} className={inputCls} placeholder="e.g. AI/ML Engineer" /></Field>
            <Field label="Department"><input value={form.department} onChange={set("department")} className={inputCls} placeholder="e.g. Engineering" /></Field>
            <Field label="Experience" hint='e.g. "2-4 Years", "3+ years", "Fresher"'><input value={form.experience_required} onChange={set("experience_required")} className={inputCls} /></Field>
            <Field label="Employment type">
              <select value={form.employment_type} onChange={set("employment_type")} className={inputCls}>
                {EMPLOYMENT_TYPES.map((t) => <option key={t}>{t}</option>)}
              </select>
            </Field>
            <Field label="Location"><input value={form.location} onChange={set("location")} className={inputCls} placeholder="e.g. Chennai" /></Field>
            <div className="sm:col-span-2">
              <Field label="Required skills" hint="Comma separated. Used for resume matching.">
                <input value={form.required_skills} onChange={set("required_skills")} className={inputCls} placeholder="Python, Machine Learning, FastAPI" />
              </Field>
              <div className="mt-2"><SkillChips skills={skills} empty="" /></div>
            </div>
            <div className="sm:col-span-2"><Field label="Job description"><textarea rows={6} value={form.description} onChange={set("description")} className={inputCls} placeholder="Responsibilities, what success looks like, team" /></Field></div>
          </div>
        </Card>
        <Card title="Openings and pay">
          <div className="grid gap-4 sm:grid-cols-4">
            <Field label="Open positions"><input type="number" min={1} value={form.open_positions} onChange={set("open_positions")} className={inputCls} /></Field>
            <Field label="Salary min (optional)"><input type="number" min={0} value={form.salary_min} onChange={set("salary_min")} className={inputCls} placeholder="per year" /></Field>
            <Field label="Salary max (optional)"><input type="number" min={0} value={form.salary_max} onChange={set("salary_max")} className={inputCls} /></Field>
            <Field label="Application deadline"><input type="date" value={form.deadline || ""} onChange={set("deadline")} className={inputCls} /></Field>
          </div>
        </Card>
        <ErrorBox>{error || compErr}</ErrorBox>
        <div className="flex flex-wrap justify-end gap-2">
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => navigate(-1)}>Cancel</button>
          {!editing && <button data-plain type="button" className="ui-btn-ghost" disabled={busy} onClick={(e) => submit(e, "draft")}>Save as draft</button>}
          <button type={editing ? "submit" : "button"} className="ui-btn" disabled={busy} onClick={!editing ? (e) => submit(e, "open") : undefined}>
            {busy ? "Saving…" : editing ? "Save changes" : "Publish job"}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function CreateJob() {
  return <JobForm />;
}
