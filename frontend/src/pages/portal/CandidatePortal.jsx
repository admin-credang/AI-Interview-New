// v125 + v127: candidate portal - my applications, interviews, assignments, offers (e-sign), onboarding,
// interview preparation kit, careers page (apply) and a small assistant. Own data only.
import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Card, EmptyState, PageHeader, SegTabs } from "../../components/ui";
import { IconBriefcase } from "../../components/dashboard/icons";
import { ErrorBox, Loading, fmtDate, fmtDateTime, inputCls, money } from "../../components/recruitment/common";
import { FeedbackSections, Modal, OfferPill } from "../../components/recruitment/flow";
import { errorText } from "../../services/companyService";
import { fileToBase64, portalExtra, portalService } from "../../services/recruitFlowService";

const STATUS = { active: "In progress", on_hold: "On hold", needs_review: "Under review", rejected: "Not selected", withdrawn: "Withdrawn", hired: "Hired" };
const TASK_TONE = { pending: "bg-slate-100 text-slate-600", submitted: "bg-amber-50 text-amber-700", approved: "bg-emerald-50 text-emerald-700", rejected: "bg-rose-50 text-rose-700" };
const errMsg = (x) => (x?.response ? errorText(x) : x?.message || "Something went wrong.");

function TaskRow({ t, onDone }) {
  const [text, setText] = useState(t.response && t.kind === "form" ? t.response : "");
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    try {
      if (t.kind === "upload" && file && file.size > 5 * 1024 * 1024) throw new Error("Files can be up to 5 MB.");
      const body = t.kind === "upload" ? { filename: file?.name, content_base64: file ? await fileToBase64(file) : null } : { response: text };
      await portalService.submit(t.id, body); onDone();
    } catch (x) { setErr(errMsg(x)); }
    setBusy(false);
  };
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium text-navy-900">{t.title}</p>
        <span className={`ui-pill ${TASK_TONE[t.status]}`}>{t.status === "rejected" ? "please fix" : t.status}</span>
        <span className="ml-auto text-xs text-slate-500">Due {fmtDate(t.due_date)}</span>
      </div>
      {t.description && <p className="text-xs text-slate-500">{t.description}</p>}
      {t.review_note && <p className="mt-1 text-sm text-rose-600">HR: {t.review_note}</p>}
      {t.file_name && <p className="mt-1 text-xs text-slate-600">Uploaded: {t.file_name}</p>}
      {t.status !== "approved" && (
        <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-2">
          <ErrorBox>{err}</ErrorBox>
          {t.kind === "upload" && <><label className="sr-only" htmlFor={`f-${t.id}`}>File for {t.title}</label><input id={`f-${t.id}`} type="file" accept=".pdf,.png,.jpg,.jpeg,.doc,.docx" onChange={(e) => setFile(e.target.files?.[0] || null)} className="text-sm" /></>}
          {t.kind === "form" && <><label className="sr-only" htmlFor={`r-${t.id}`}>{t.title}</label><textarea id={`r-${t.id}`} rows={2} className={`${inputCls} min-w-[260px] flex-1`} value={text} onChange={(e) => setText(e.target.value)} placeholder={t.description || ""} /></>}
          <button type="submit" className="ui-btn" disabled={busy || (t.kind === "upload" && !file)}>{t.kind === "acknowledge" ? "I confirm" : t.status === "submitted" ? "Update" : "Submit"}</button>
        </form>
      )}
    </li>
  );
}

function AssignmentRow({ t, onDone }) {
  const [f, setF] = useState({ text: t.submission_text || "", link: t.submission_link || "" });
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const open = ["sent", "submitted"].includes(t.status);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    try {
      if (file && file.size > 10 * 1024 * 1024) throw new Error("Files can be up to 10 MB.");
      await portalExtra.submitAssignment(t.id, { text: f.text, link: f.link.trim() || null, filename: file?.name || null, content_base64: file ? await fileToBase64(file) : null });
      onDone();
    } catch (x) { setErr(errMsg(x)); }
    setBusy(false);
  };
  return (
    <div className="rounded-xl border border-fuchsia-200 bg-fuchsia-50/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold text-navy-900">📝 {t.title}</p>
        <span className="ui-pill bg-white text-slate-700">{t.status === "sent" ? "to do" : t.status}</span>
        <span className="ml-auto text-xs text-slate-600">Due {fmtDateTime(t.due_at)}</span>
      </div>
      <p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{t.brief}</p>
      {t.submitted_at && <p className="mt-2 text-xs text-slate-600">Submitted {fmtDateTime(t.submitted_at)}{t.file_name ? ` · ${t.file_name}` : ""}</p>}
      {open && (
        <form onSubmit={submit} className="mt-3 space-y-2">
          <ErrorBox>{err}</ErrorBox>
          <div className="grid gap-2 sm:grid-cols-2">
            <div><label htmlFor={`al-${t.id}`} className="mb-1 block text-xs font-semibold text-slate-600">Link (GitHub, Drive…)</label><input id={`al-${t.id}`} className={inputCls} value={f.link} onChange={(e) => setF({ ...f, link: e.target.value })} placeholder="https://" /></div>
            <div><label htmlFor={`af-${t.id}`} className="mb-1 block text-xs font-semibold text-slate-600">Or a file (up to 10 MB)</label><input id={`af-${t.id}`} type="file" className="text-sm" onChange={(e) => setFile(e.target.files?.[0] || null)} /></div>
          </div>
          <div><label htmlFor={`an-${t.id}`} className="mb-1 block text-xs font-semibold text-slate-600">Note for the reviewer</label><textarea id={`an-${t.id}`} rows={2} className={inputCls} value={f.text} onChange={(e) => setF({ ...f, text: e.target.value })} placeholder="Your approach and any trade-offs" /></div>
          <button type="submit" className="ui-btn" disabled={busy}>{t.status === "submitted" ? "Update submission" : "Submit assignment"}</button>
        </form>
      )}
    </div>
  );
}

function PrepKitView({ kit }) {
  const NP = () => <span className="text-slate-400">Not provided yet.</span>;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold text-navy-900">{kit.round}</h3>
        <span className={`ui-pill ${kit.status === "current" ? "bg-violet-100 text-violet-700" : "bg-slate-100 text-slate-600"}`}>{kit.status === "current" ? "Current round" : "Upcoming"}</span>
        <span className="text-xs text-slate-500">{kit.format.category}</span>
      </div>
      <dl className="grid gap-3 text-sm sm:grid-cols-3">
        <div><dt className="text-xs text-slate-500">Format</dt><dd className="font-medium text-navy-900">{kit.format.mode || <NP />}</dd></div>
        <div><dt className="text-xs text-slate-500">Duration</dt><dd className="font-medium text-navy-900">{kit.format.duration || <NP />}</dd></div>
        <div><dt className="text-xs text-slate-500">When</dt><dd className="font-medium text-navy-900">{kit.format.when ? fmtDateTime(kit.format.when) : kit.status === "current" ? "We'll let you know" : "After the previous round"}</dd></div>
      </dl>
      {kit.format.link && <a href={kit.format.link} target="_blank" rel="noreferrer" className="ui-btn inline-flex bg-brand-600 text-white shadow-sm hover:bg-brand-700">Join link</a>}
      <div className="grid gap-4 md:grid-cols-2">
        <div>
          <p className="text-xs font-bold uppercase tracking-wide text-violet-700">What to prepare</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-slate-700">{kit.topics.focus.map((x, i) => <li key={i}>{x}</li>)}</ul>
          {[...kit.topics.skills, ...kit.topics.general].length > 0 && (
            <ul className="mt-2 space-y-1.5 text-sm">
              {[...kit.topics.skills, ...kit.topics.general].map((s) => <li key={s.name}><b className="text-navy-900">{s.name}</b>{s.study?.length ? <span className="text-slate-600">: {s.study.join(" · ")}</span> : null}</li>)}
            </ul>
          )}
        </div>
        <div>
          <p className="text-xs font-bold uppercase tracking-wide text-sky-700">Setup checklist</p>
          {kit.checklist.length ? <ul className="mt-1 space-y-1.5 text-sm">{kit.checklist.map((c) => <li key={c.label}>☐ <b className="text-navy-900">{c.label}</b><span className="block pl-5 text-xs text-slate-500">{c.detail}</span></li>)}</ul> : <p className="mt-1 text-sm text-slate-500">Nothing to set up for this round.</p>}
          <p className="mt-3 text-xs font-bold uppercase tracking-wide text-emerald-700">Interviewers</p>
          {kit.interviewers.people.map((p) => <p key={p.name} className="text-sm"><b>{p.name}</b>{p.designation ? `, ${p.designation}` : ""}{p.profile ? <span className="block text-xs text-slate-500">{p.profile}</span> : null}</p>)}
          {kit.interviewers.note && <p className="text-sm text-slate-500">{kit.interviewers.note}</p>}
        </div>
      </div>
      <div className="rounded-xl bg-slate-50 p-4 text-sm">
        <p className="font-semibold text-navy-900">{kit.company.name}{kit.company.industry ? ` · ${kit.company.industry}` : ""}</p>
        <p className="mt-1 text-slate-700">{kit.company.about || <NP />}</p>
        <p className="mt-3 font-semibold text-navy-900">{kit.company.role}{kit.company.location ? ` · ${kit.company.location}` : ""}{kit.company.experience ? ` · ${kit.company.experience}` : ""}</p>
        {kit.company.responsibilities.length > 0 && <ul className="mt-1 list-disc pl-5 text-slate-700">{kit.company.responsibilities.map((x) => <li key={x}>{x}</li>)}</ul>}
        {kit.company.skills.length > 0 && <p className="mt-2 text-slate-700"><b>Skills:</b> {kit.company.skills.join(", ")}</p>}
        {kit.company.qualifications.length > 0 && <p className="mt-1 text-slate-700"><b>Qualifications:</b> {kit.company.qualifications.join("; ")}</p>}
        {kit.company.info && <p className="mt-1 text-slate-700"><b>Good to know:</b> {kit.company.info}</p>}
      </div>
    </div>
  );
}

function Assistant({ d }) {
  const [chat, setChat] = useState([]);
  const a = d.applications.find((x) => ["active", "on_hold", "needs_review"].includes(x.status)) || d.applications[0];
  const up = d.interviews.find((i) => ["scheduled", "invited"].includes(i.status));
  const ask = (q) => {
    const reply = !a ? "You don't have an application yet. Open 'Apply for a job' to apply." : {
      "What's my status?": a.status === "hired" ? `You're hired for ${a.job_title}! 🎉 Finish your onboarding checklist.` : a.status === "rejected" ? `Your application for ${a.job_title} was closed. Check Updates for any feedback.` : `You're at ${a.stage} for ${a.job_title} (step ${(a.stage_index ?? 0) + 1} of ${a.stages.length}).`,
      "When is my interview?": up ? (up.start_at ? `${up.title} is on ${fmtDateTime(up.start_at)}.${up.meeting_link ? " The join link is under Upcoming interviews." : ""}` : `${up.title}: take it any time from the link in your e-mail.`) : "Nothing is scheduled yet. We'll notify you as soon as it is.",
      "Can I reschedule?": up?.start_at ? "Yes. Click 'Request a new time' next to the interview and tell us what works for you." : "There's nothing to reschedule yet.",
      "How can I prepare?": a.prep?.[0] ? `For ${a.prep[0].round}: ${a.prep[0].topics.focus[0] || "see the Preparation kit tab."}` : "Keep an eye on your e-mail. We'll share everything you need for the next step.",
    }[q];
    setChat((c) => [...c, { me: q }, { bot: reply }]);
  };
  return (
    <Card title="Assistant">
      <div className="mb-3 max-h-56 space-y-2 overflow-y-auto">
        <p className="w-fit max-w-[90%] rounded-2xl bg-violet-50 px-3 py-2 text-sm text-violet-900">Hi {d.name.split(" ")[0]}! Ask me about your application.</p>
        {chat.map((m, i) => <p key={i} className={`w-fit max-w-[90%] rounded-2xl px-3 py-2 text-sm ${m.me ? "ml-auto bg-navy-900 text-white" : "bg-violet-50 text-violet-900"}`}>{m.me || m.bot}</p>)}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {["What's my status?", "When is my interview?", "Can I reschedule?", "How can I prepare?"].map((q) => <button data-plain key={q} type="button" onClick={() => ask(q)} className="rounded-full border border-violet-200 px-2.5 py-1 text-xs text-violet-700 hover:bg-violet-50">{q}</button>)}
      </div>
    </Card>
  );
}

function ApplyTab({ onApplied }) {
  const [jobs, setJobs] = useState(null);
  const [sel, setSel] = useState(null);
  const [phone, setPhone] = useState("");
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { portalExtra.jobs().then((j) => { setJobs(j); setSel(j[0] || null); }).catch((x) => setErr(errMsg(x))); }, []);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error("Resumes can be up to 5 MB.");
      await portalExtra.apply({ job_id: sel.id, phone: phone.trim() || null, filename: file.name, content_base64: await fileToBase64(file) });
      onApplied(sel.title);
    } catch (x) { setErr(errMsg(x)); }
    setBusy(false);
  };
  if (!jobs) return err ? <ErrorBox>{err}</ErrorBox> : <Loading />;
  if (!jobs.length) return <EmptyState icon={IconBriefcase} title="No open jobs right now">Check back soon.</EmptyState>;
  return (
    <div className="grid gap-4 lg:grid-cols-5">
      <ul className="space-y-2 lg:col-span-2">
        {jobs.map((j) => (
          <li key={j.id}><button data-plain type="button" onClick={() => setSel(j)} className={`w-full rounded-2xl border p-4 text-left ${sel?.id === j.id ? "border-brand-400 bg-brand-50" : "border-slate-200 bg-white hover:border-slate-300"}`}>
            <span className="block font-semibold text-navy-900">{j.title}</span>
            <span className="block text-xs text-slate-500">{[j.company, j.location, j.employment_type, j.experience].filter(Boolean).join(" · ")}</span>
          </button></li>
        ))}
      </ul>
      {sel && (
        <Card title={`Apply: ${sel.title}`} className="lg:col-span-3">
          <p className="text-sm text-slate-600">{sel.company}{sel.location ? ` · ${sel.location}` : ""}</p>
          <ol className="mt-3 flex flex-wrap gap-1">{sel.stages.map((s) => <li key={s} className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600">{s}</li>)}</ol>
          {sel.skills.length > 0 && <p className="mt-3 text-sm text-slate-700"><b>Skills:</b> {sel.skills.join(", ")}</p>}
          {sel.description && <p className="mt-2 whitespace-pre-wrap text-sm text-slate-600">{sel.description}</p>}
          <form onSubmit={submit} className="mt-4 space-y-3">
            <ErrorBox>{err}</ErrorBox>
            <div><label htmlFor="ap-ph" className="mb-1 block text-xs font-semibold text-slate-600">Phone (optional)</label><input id="ap-ph" className={inputCls} value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
            <div><label htmlFor="ap-cv" className="mb-1 block text-xs font-semibold text-slate-600">Resume (PDF or Word, up to 5 MB)</label><input id="ap-cv" type="file" required accept=".pdf,.docx" onChange={(e) => setFile(e.target.files?.[0] || null)} className="text-sm" /></div>
            <button type="submit" className="ui-btn w-full" disabled={busy || !file}>{busy ? "Sending…" : "Submit application"}</button>
            <p className="text-center text-xs text-slate-500">Your resume is read automatically and the hiring team reviews your application.</p>
          </form>
        </Card>
      )}
    </div>
  );
}

export default function CandidatePortal() {
  const [d, setD] = useState(null);
  const [tab, setTab] = useState("apps");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [offer, setOffer] = useState(null);
  const [note, setNote] = useState("");
  const [sig, setSig] = useState("");
  const [prepApp, setPrepApp] = useState(0);
  const load = useCallback(() => portalService.overview().then((x) => { setD(x); setErr(""); }).catch((x) => setErr(errorText(x))), []);
  const [params, setParams] = useSearchParams();
  const token = params.get("verify");
  const [earlier, setEarlier] = useState(0);
  useEffect(() => {
    if (!token) { load(); return; }
    portalService.confirmVerification(token)
      .then(() => setOk("Your e-mail address is confirmed."))
      .catch((x) => setErr(errorText(x)))
      .finally(() => setParams({}, { replace: true })); // clears the token, then this effect loads the page
  }, [load, token, setParams]);
  useEffect(() => { portalService.earlier().then((r) => setEarlier(r.length)).catch(() => {}); }, []);
  const verify = async () => {
    try { await portalService.requestVerification(); setErr(""); setOk(`We sent a confirmation link to ${d.email}. Open it in this browser.`); } catch (x) { setErr(errorText(x)); }
  };
  const respond = async (decision) => {
    if (decision === "decline" && !window.confirm("Decline this offer?")) return;
    try { await portalService.respond(offer.id, { decision, note: note.trim() || null, signature: sig }); setOffer(null); setNote(""); setSig(""); load(); }
    catch (x) { setErr(errorText(x)); }
  };
  const reschedule = async (i) => {
    const m = window.prompt("Which days and times suit you better?");
    if (!m) return;
    try { await portalExtra.reschedule(i.id, m); setOk("Your request was sent to the hiring team. They'll confirm a new time."); } catch (x) { setErr(errorText(x)); }
  };

  if (!d) return err ? <ErrorBox>{err}</ErrorBox> : <Loading />;
  const now = Date.now();
  const upcoming = d.interviews.filter((i) => ["scheduled", "invited", "in_progress"].includes(i.status) && (!i.start_at || new Date(i.start_at).getTime() > now - 2 * 3600e3));
  const openOffers = d.offers.filter((o) => o.status === "sent");
  const pendingTasks = d.tasks.filter((t) => t.status !== "approved");
  const withPrep = d.applications.filter((a) => a.prep?.length);
  const tabs = [{ id: "apps", label: "My applications" }, { id: "prep", label: "Preparation kit" }, ...(d.careers ? [{ id: "apply", label: "Apply for a job" }] : [])];

  return (
    <div className="space-y-6">
      <PageHeader eyebrow="Candidate portal" title={`Hi ${d.name || "there"}`} icon={IconBriefcase}
        description="Track your applications, prepare for interviews, submit assignments, respond to offers and finish onboarding." />
      <SegTabs tabs={tabs} value={tab} onChange={setTab} />
      <ErrorBox>{err}</ErrorBox>
      {ok && <div className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{ok}</div>}
      {!d.email_verified && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span className="flex-1">Confirm {d.email} to see applications a company created for you.</span>
          <button type="button" className="ui-btn" onClick={verify}>Send confirmation link</button>
        </div>
      )}
      {earlier > 0 && <Link to="/dashboard/applications" className="block rounded-xl bg-slate-50 px-4 py-3 text-sm font-semibold text-brand-700">You have {earlier} earlier application{earlier === 1 ? "" : "s"} →</Link>}

      {tab === "apply" && <ApplyTab onApplied={(t) => { setOk(`Application sent for ${t}.`); setTab("apps"); load(); }} />}

      {tab === "prep" && (withPrep.length === 0 ? <EmptyState icon={IconBriefcase} title="Nothing to prepare right now">Your preparation kit appears here when you have an active application.</EmptyState> : (
        <div className="space-y-4">
          {withPrep.length > 1 && (
            <select aria-label="Application" className={`${inputCls} max-w-sm`} value={prepApp} onChange={(e) => setPrepApp(Number(e.target.value))}>
              {withPrep.map((a, i) => <option key={a.id} value={i}>{a.job_title} · {a.company}</option>)}
            </select>
          )}
          {(withPrep[prepApp] || withPrep[0]).prep.map((k) => <Card key={k.round}><PrepKitView kit={k} /></Card>)}
        </div>
      ))}

      {tab === "apps" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="space-y-6 lg:col-span-2">
            {openOffers.map((o) => (
              <div key={o.id} className="rounded-2xl border border-emerald-200 bg-emerald-50 p-5">
                <p className="text-sm font-semibold text-emerald-800">🎉 You have an offer from {o.company}</p>
                <p className="mt-1 text-sm text-emerald-900">{o.job_title}{o.salary ? ` · ${money(o.salary, o.currency)} per year` : ""}{o.joining_date ? ` · joining ${fmtDate(o.joining_date)}` : ""}{o.expires_at ? ` · respond by ${fmtDate(o.expires_at)}` : ""}</p>
                <button type="button" className="ui-btn mt-3" onClick={() => setOffer(o)}>Read and e-sign</button>
              </div>
            ))}
            {d.applications.length === 0 ? (
              <EmptyState icon={IconBriefcase} title="No applications yet">{d.careers ? "Open 'Apply for a job' to apply." : "When a company adds you to a job with this e-mail address, it shows up here."} Your AI interviews are under My Interviews.</EmptyState>
            ) : d.applications.map((a) => (
              <Card key={a.id}>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-semibold text-navy-900">{a.job_title}</p><span className="text-sm text-slate-500">· {a.company}{a.location ? ` · ${a.location}` : ""}</span>
                  <span className={`ui-pill ml-auto ${a.status === "rejected" ? "bg-rose-50 text-rose-700" : a.status === "hired" ? "bg-emerald-50 text-emerald-700" : "bg-brand-50 text-brand-700"}`}>{STATUS[a.status] || a.status}</span>
                </div>
                {a.status !== "rejected" && a.status !== "withdrawn" && (
                  <ol className="mt-3 flex flex-wrap gap-1" aria-label="Progress">
                    {a.stages.map((s, i) => <li key={s} className={`rounded-full px-2.5 py-1 text-xs font-medium ${i === a.stage_index ? "bg-brand-600 text-white" : i < (a.stage_index ?? -1) ? "bg-brand-50 text-brand-700" : "bg-slate-100 text-slate-500"}`}>{i < (a.stage_index ?? -1) ? "✓ " : ""}{s}</li>)}
                  </ol>
                )}
                <p className="mt-2 text-xs text-slate-500">Applied {fmtDate(a.applied_at)}</p>
                {a.assignments?.length > 0 && <div className="mt-4 space-y-3">{a.assignments.map((t) => <AssignmentRow key={t.id} t={t} onDone={() => { setOk("Assignment submitted."); load(); }} />)}</div>}
                {a.feedback?.length > 0 && a.feedback.map((f) => (
                  <details key={f.id} className="mt-4 rounded-xl border border-slate-200 p-3"><summary className="cursor-pointer text-sm font-semibold text-navy-900">Your feedback: {f.round_name}</summary><div className="mt-2"><FeedbackSections fb={f.feedback} /></div></details>
                ))}
                {a.welcome && (
                  <div className="mt-4 grid gap-3 sm:grid-cols-2">
                    <div className="rounded-xl bg-emerald-50 p-4 text-sm"><p className="font-semibold text-emerald-800">🎁 Welcome kit</p><p className="mt-1 whitespace-pre-wrap text-emerald-900">{a.welcome.welcome_kit}</p></div>
                    <div className="rounded-xl bg-sky-50 p-4 text-sm"><p className="font-semibold text-sky-800">🗓️ Your Day 1</p><ul className="mt-1 space-y-0.5 text-sky-900">{(a.welcome.day1_plan || "").split("\n").filter(Boolean).map((x) => <li key={x}>{x}</li>)}</ul></div>
                  </div>
                )}
              </Card>
            ))}
            {upcoming.length > 0 && (
              <Card title="Upcoming interviews">
                <ul className="divide-y divide-slate-100">
                  {upcoming.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center gap-3 py-3">
                      <div className="min-w-0 flex-1"><p className="font-medium text-navy-900">{i.title}</p><p className="text-xs text-slate-500">{i.job_title} · {i.start_at ? `${fmtDateTime(i.start_at)} · ${i.duration_min} min` : "Take it any time from your link"}{i.location ? ` · ${i.location}` : ""}</p></div>
                      {i.status === "scheduled" && i.start_at && <button data-plain type="button" className="ui-btn-ghost" onClick={() => reschedule(i)}>Request a new time</button>}
                      {i.meeting_link && <a href={i.meeting_link} target="_blank" rel="noreferrer" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700">{i.kind === "ai_interview" ? "Start AI interview" : "Join"}</a>}
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            {d.tasks.length > 0 && (
              <Card title="Onboarding checklist" description={pendingTasks.length ? `${pendingTasks.length} item(s) left. Files up to 5 MB: PDF, JPG, PNG or Word.` : "All done - welcome aboard!"}>
                <ul className="divide-y divide-slate-100">{d.tasks.map((t) => <TaskRow key={t.id} t={t} onDone={load} />)}</ul>
              </Card>
            )}
          </div>
          <div className="space-y-6">
            <Assistant d={d} />
            {d.offers.filter((o) => o.status !== "sent").length > 0 && (
              <Card title="Offers"><ul className="space-y-2 text-sm">{d.offers.filter((o) => o.status !== "sent").map((o) => <li key={o.id} className="flex items-center gap-2"><OfferPill status={o.status} /> {o.job_title} · {o.company}</li>)}</ul></Card>
            )}
            {d.notifications.length > 0 && (
              <Card title="Updates" action={d.notifications.some((n) => !n.read) ? <button data-plain type="button" className="ui-btn-ghost" onClick={() => portalService.readAll().then(load)}>Mark read</button> : null}>
                <ul className="divide-y divide-slate-100">
                  {d.notifications.slice(0, 20).map((n) => <li key={n.id} className="py-2.5"><p className={`text-sm ${n.read ? "text-slate-700" : "font-semibold text-navy-900"}`}>{n.title}</p><p className="text-xs text-slate-500">{fmtDateTime(n.created_at)}</p></li>)}
                </ul>
              </Card>
            )}
          </div>
        </div>
      )}

      {offer && (
        <Modal title={`Offer · ${offer.job_title}`} onClose={() => setOffer(null)} wide>
          <pre className="max-h-[45vh] overflow-y-auto whitespace-pre-wrap rounded-xl bg-slate-50 p-4 font-sans text-sm leading-relaxed text-slate-700">{offer.letter}</pre>
          <label htmlFor="of-sig" className="mb-1 mt-4 block text-xs font-semibold text-slate-600">E-sign: type your full name to accept</label>
          <input id="of-sig" className={`${inputCls} font-serif text-lg italic`} value={sig} onChange={(e) => setSig(e.target.value)} placeholder={d.name} autoComplete="off" />
          <label htmlFor="of-note" className="mb-1 mt-3 block text-xs font-semibold text-slate-600">Message to the hiring team (optional)</label>
          <textarea id="of-note" rows={2} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="mt-4 flex justify-end gap-2">
            <button data-plain type="button" className="ui-btn-ghost text-rose-600" onClick={() => respond("decline")}>Decline</button>
            <button type="button" className="ui-btn" disabled={sig.trim().length < 3} onClick={() => respond("accept")}>Accept and e-sign</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
