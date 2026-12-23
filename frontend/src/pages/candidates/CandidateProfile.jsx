// v124 Phase 3: candidate profile - details, applications (status / decision), resume, activity
import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { Avatar, Card, Field, LineTabs, PageHeader } from "../../components/ui";
import { IconActivity, IconBriefcase, IconFileText, IconUsers } from "../../components/dashboard/icons";
import { AppStatusPill, ErrorBox, Loading, MatchBadge, SkillChips, fmtDate, inputCls } from "../../components/recruitment/common";
import applicationService, { APPLICATION_STATUSES, STATUS_LABEL } from "../../services/applicationService";
import candidateService from "../../services/candidateService";
import companyService, { errorText } from "../../services/companyService";
import jobService from "../../services/jobService";
import CandidateActivity from "./CandidateActivity";
import CandidateResume from "./CandidateResume";
import { ApplicationPipeline, MessageDialog } from "../../components/recruitment/flow";

export default function CandidateProfile() {
  const { candidateId } = useParams();
  const [params] = useSearchParams();
  const resumeError = params.get("resumeError") || "";
  const [c, setC] = useState(null);
  const [role, setRole] = useState("viewer");
  const [jobs, setJobs] = useState([]);
  const [tab, setTab] = useState(resumeError ? "resume" : "overview");
  const [edit, setEdit] = useState(null);
  const [error, setError] = useState("");
  const [applyJob, setApplyJob] = useState("");
  const [tick, setTick] = useState(0);
  const [msgOpen, setMsgOpen] = useState(false);
  const [sent, setSent] = useState("");

  useEffect(() => {
    let alive = true;
    candidateService.get(candidateId).then((x) => {
      if (!alive) return;
      setC(x);
      companyService.get(x.company_id).then((co) => alive && setRole(co.my_role)).catch(() => {});
      jobService.list({ company_id: x.company_id }).then((j) => alive && setJobs(j)).catch(() => {});
    }).catch((e) => alive && setError(errorText(e)));
    return () => { alive = false; };
  }, [candidateId]);

  if (error && !c) return <ErrorBox>{error}</ErrorBox>;
  if (!c) return <Loading />;
  const canEdit = role === "owner" || role === "recruiter";
  const changed = (x) => { setC(x); setTick((t) => t + 1); };

  const startEdit = () => setEdit({
    name: c.name, email: c.email, phone: c.phone || "", location: c.location || "", linkedin_url: c.linkedin_url || "",
    current_title: c.current_title || "", experience_years: c.experience_years ?? "", skills: (c.skills || []).join(", "), summary: c.summary || "",
  });
  const saveEdit = async (e) => {
    e.preventDefault();
    try {
      const body = { ...edit, experience_years: edit.experience_years === "" ? null : Number(edit.experience_years) };
      for (const k of ["phone", "location", "linkedin_url", "current_title", "summary"]) body[k] = body[k].trim() || null;
      changed(await candidateService.update(c.id, body));
      setEdit(null); setError("");
    } catch (err) { setError(errorText(err)); }
  };
  const setApp = async (appId, patch) => {
    try { await applicationService.update(appId, patch); changed(await candidateService.get(c.id)); setError(""); }
    catch (err) { setError(errorText(err)); }
  };
  const apply = async () => {
    if (!applyJob) return;
    try { await applicationService.create({ candidate_id: c.id, job_id: applyJob }); changed(await candidateService.get(c.id)); setApplyJob(""); setError(""); }
    catch (err) { setError(errorText(err)); }
  };
  const appliedIds = new Set((c.applications || []).map((a) => a.job_id));
  const openJobs = jobs.filter((j) => !appliedIds.has(j.id) && (j.status === "open" || j.status === "draft"));
  const set = (k) => (e) => setEdit({ ...edit, [k]: e.target.value });

  return (
    <div className="space-y-6">
      <PageHeader eyebrow={`Recruitment · ${c.company_name || "Candidate"}`} title={c.name} icon={IconUsers}
        description={[c.current_title, c.location, c.experience_years != null ? `${c.experience_years} yrs experience` : null].filter(Boolean).join(" · ") || c.email}
        actions={<>{canEdit && <button type="button" className="ui-btn" onClick={() => setMsgOpen(true)}>Message</button>}<Link to="/dashboard/ats/candidates" className="ui-btn-ghost">All candidates</Link></>} />
      {sent && <div className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{sent}</div>}
      {msgOpen && <MessageDialog candidate={c} onClose={() => setMsgOpen(false)} onDone={(r) => { setMsgOpen(false); if (r.email_status === "sent") { setSent("Message e-mailed."); setError(""); } else { setSent(""); setError(`The message was ${r.email_status || "not sent"}.`); }; setTick((t) => t + 1); }} />}
      <LineTabs tabs={[{ id: "overview", label: "Overview", icon: IconUsers }, { id: "resume", label: "Resume", icon: IconFileText }, { id: "activity", label: "Activity", icon: IconActivity }]} value={tab} onChange={setTab} />
      {tab !== "resume" && <ErrorBox>{error}</ErrorBox>}

      {tab === "overview" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-6 lg:col-span-2">
            <Card title="Applications" icon={IconBriefcase} action={canEdit && openJobs.length ? (
              <div className="flex gap-2">
                <label className="sr-only" htmlFor="apply-job">Apply to job</label>
                <select id="apply-job" value={applyJob} onChange={(e) => setApplyJob(e.target.value)} className={`${inputCls} max-w-[220px]`}>
                  <option value="">Apply to another job…</option>
                  {openJobs.map((j) => <option key={j.id} value={j.id}>{j.title}</option>)}
                </select>
                <button type="button" className="ui-btn" disabled={!applyJob} onClick={apply}>Apply</button>
              </div>) : null}>
              {(c.applications || []).length === 0 ? <p className="text-sm text-slate-500">Not applied to any job yet.</p> : (
                <div className="space-y-4">
                  {c.applications.map((a) => (
                    <div key={a.id} className="rounded-xl border border-slate-200 p-4">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link to={`/dashboard/jobs/${a.job_id}`} className="font-semibold text-navy-900 hover:text-brand-700">{a.job_title}</Link>
                        <AppStatusPill status={a.status} /><MatchBadge score={a.match_score} />
                        <span className="ml-auto text-xs text-slate-500">Applied {fmtDate(a.applied_at)} · stage: <span className="capitalize">{a.current_stage.replaceAll("_", " ")}</span></span>
                      </div>
                      <div className="mt-3 grid gap-3 sm:grid-cols-2">
                        <div><p className="mb-1 text-xs font-semibold text-slate-500">Skills found</p><SkillChips skills={a.match_details?.matched} tone="emerald" empty="—" /></div>
                        <div><p className="mb-1 text-xs font-semibold text-slate-500">Missing</p><SkillChips skills={a.match_details?.missing} tone="rose" empty="—" /></div>
                      </div>
                      {a.match_details?.experience && <p className="mt-2 text-xs text-slate-500">Experience: {a.match_details.experience}</p>}
                      {canEdit && !a.final_decision && (
                        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                          <label className="text-xs font-semibold text-slate-500" htmlFor={`st-${a.id}`}>Status</label>
                          <select id={`st-${a.id}`} value={a.status} onChange={(e) => setApp(a.id, { status: e.target.value })} className={`${inputCls} max-w-[220px]`}>
                            {APPLICATION_STATUSES.filter((s) => !["hired", "rejected", "withdrawn"].includes(s)).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
                          </select>
                          <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => window.confirm(`Reject ${c.name} for ${a.job_title}?`) && setApp(a.id, { final_decision: "rejected" })}>Reject</button>
                          <button data-plain type="button" className="ui-btn-ghost" onClick={() => setApp(a.id, { final_decision: "withdrawn" })}>Withdrawn</button>
                        </div>
                      )}
                      <ApplicationPipeline app={a} name={c.name} canEdit={canEdit} isOwner={role === "owner"} onChanged={() => candidateService.get(c.id).then(changed).catch(() => {})} />
                    </div>
                  ))}
                </div>
              )}
            </Card>
            <Card title="Summary"><p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-600">{c.summary || "No summary yet. Upload the resume to fill it in."}</p></Card>
            <Card title="Education">
              {(c.education || []).length ? (
                <ul className="space-y-2 text-sm">{c.education.map((e, i) => <li key={i}><b className="text-navy-900">{e.degree || "—"}</b>{e.school ? `, ${e.school}` : ""}{e.year ? ` (${e.year})` : ""}</li>)}</ul>
              ) : <p className="text-sm text-slate-500">Not known yet.</p>}
            </Card>
          </div>
          <div className="space-y-6">
            <Card title="Details" action={canEdit && !edit ? <button data-plain type="button" className="ui-btn-ghost" onClick={startEdit}>Edit</button> : null}>
              {edit ? (
                <form onSubmit={saveEdit} className="space-y-3">
                  <Field label="Name"><input required value={edit.name} onChange={set("name")} className={inputCls} /></Field>
                  <Field label="Email"><input required type="email" value={edit.email} onChange={set("email")} className={inputCls} /></Field>
                  <Field label="Phone"><input value={edit.phone} onChange={set("phone")} className={inputCls} /></Field>
                  <Field label="Location"><input value={edit.location} onChange={set("location")} className={inputCls} /></Field>
                  <Field label="Current title"><input value={edit.current_title} onChange={set("current_title")} className={inputCls} /></Field>
                  <Field label="Experience (years)"><input type="number" min={0} step="0.5" value={edit.experience_years} onChange={set("experience_years")} className={inputCls} /></Field>
                  <Field label="LinkedIn URL"><input value={edit.linkedin_url} onChange={set("linkedin_url")} className={inputCls} /></Field>
                  <Field label="Skills" hint="Comma separated"><textarea rows={3} value={edit.skills} onChange={set("skills")} className={inputCls} /></Field>
                  <Field label="Summary"><textarea rows={3} value={edit.summary} onChange={set("summary")} className={inputCls} /></Field>
                  <div className="flex gap-2"><button data-plain type="button" className="ui-btn-ghost flex-1" onClick={() => setEdit(null)}>Cancel</button><button type="submit" className="ui-btn flex-1 justify-center">Save</button></div>
                </form>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-center gap-3"><Avatar name={c.name} size="lg" tone="brand" /><div className="min-w-0 text-sm"><div className="font-semibold text-navy-900">{c.name}</div><div className="truncate text-slate-500">{c.email}</div></div></div>
                  <dl className="space-y-2 text-sm">
                    {[["Phone", c.phone], ["Location", c.location], ["LinkedIn", c.linkedin_url], ["Source", c.source], ["Login", c.user_id ? "Has a candidate account" : "No account yet"], ["Added", fmtDate(c.created_at)]].map(([k, v]) => (
                      <div key={k} className="flex justify-between gap-3"><dt className="text-slate-500">{k}</dt><dd className="break-all text-right text-navy-900">{k === "LinkedIn" && v ? <a href={v} target="_blank" rel="noreferrer">Profile</a> : v || "—"}</dd></div>
                    ))}
                  </dl>
                </div>
              )}
            </Card>
            <Card title="Skills"><SkillChips skills={c.skills} empty="No skills yet. Upload the resume." /></Card>
          </div>
        </div>
      )}

      {tab === "resume" && <CandidateResume candidate={c} canEdit={canEdit} onChange={changed} initialError={resumeError} />}
      {tab === "activity" && <CandidateActivity candidateId={c.id} refreshKey={tick} />}
    </div>
  );
}
