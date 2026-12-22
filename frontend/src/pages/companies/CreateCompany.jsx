// v124 Phase 1: create / edit a company (same form; /companies/:companyId/edit edits)
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Card, Field, PageHeader } from "../../components/ui";
import { IconLayers } from "../../components/dashboard/icons";
import { ErrorBox, Loading, inputCls } from "../../components/recruitment/common";
import companyService, { errorText } from "../../services/companyService";

const EMPTY = {
  name: "", logo_url: "", email: "", website: "", industry: "", description: "", location: "",
  recruiter_name: "", recruiter_email: "", recruiter_phone: "",
};

export default function CreateCompany() {
  const { companyId } = useParams();
  const editing = Boolean(companyId);
  const navigate = useNavigate();
  const [form, setForm] = useState(editing ? null : EMPTY);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!editing) return;
    companyService.get(companyId)
      .then((c) => setForm(Object.fromEntries(Object.keys(EMPTY).map((k) => [k, c[k] || ""]))))
      .catch((e) => { setError(errorText(e)); setForm(EMPTY); });
  }, [companyId, editing]);

  const set = (k) => (e) => { setForm({ ...form, [k]: e.target.value }); setError(""); };

  const submit = async (e) => {
    e.preventDefault();
    if (!form.name.trim()) return setError("Company name is required.");
    setBusy(true);
    const body = Object.fromEntries(Object.entries(form).map(([k, v]) => [k, typeof v === "string" ? (v.trim() || null) : v]));
    try {
      const saved = editing ? await companyService.update(companyId, body) : await companyService.create(body);
      navigate(`/dashboard/companies/${saved.id}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  if (!form) return <Loading />;

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader eyebrow="Recruitment · Companies" title={editing ? "Edit company" : "New company"} icon={IconLayers}
        description="These details appear on the company's jobs and help candidates prepare." />
      <form onSubmit={submit} className="space-y-6">
        <Card title="Company">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2"><Field label="Company name *"><input required value={form.name} onChange={set("name")} className={inputCls} placeholder="e.g. Chromosis Technologies" /></Field></div>
            <Field label="Company email"><input type="email" value={form.email} onChange={set("email")} className={inputCls} placeholder="hr@company.com" /></Field>
            <Field label="Website"><input value={form.website} onChange={set("website")} className={inputCls} placeholder="company.com" /></Field>
            <Field label="Industry"><input value={form.industry} onChange={set("industry")} className={inputCls} placeholder="e.g. Information Technology" /></Field>
            <Field label="Location"><input value={form.location} onChange={set("location")} className={inputCls} placeholder="e.g. Chennai, India" /></Field>
            <div className="sm:col-span-2"><Field label="Logo URL" hint="A link to the logo image (https://…)."><input value={form.logo_url} onChange={set("logo_url")} className={inputCls} placeholder="https://company.com/logo.png" /></Field></div>
            <div className="sm:col-span-2"><Field label="Company description"><textarea rows={4} value={form.description} onChange={set("description")} className={inputCls} placeholder="What the company does, its products and customers" /></Field></div>
          </div>
        </Card>
        <Card title="Recruiter information" description="Who candidates and reminders go to. Leave empty to use your own name and email.">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Name"><input value={form.recruiter_name} onChange={set("recruiter_name")} className={inputCls} /></Field>
            <Field label="Email"><input type="email" value={form.recruiter_email} onChange={set("recruiter_email")} className={inputCls} /></Field>
            <Field label="Phone"><input value={form.recruiter_phone} onChange={set("recruiter_phone")} className={inputCls} placeholder="+91 98765 43210" /></Field>
          </div>
        </Card>
        <ErrorBox>{error}</ErrorBox>
        <div className="flex justify-end gap-2">
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => navigate(-1)}>Cancel</button>
          <button type="submit" className="ui-btn" disabled={busy}>{busy ? "Saving…" : editing ? "Save changes" : "Create company"}</button>
        </div>
      </form>
    </div>
  );
}
