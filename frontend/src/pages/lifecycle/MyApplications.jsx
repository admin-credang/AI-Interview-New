import { useCallback, useEffect, useState } from "react";

import api from "../../services/api";

const STATE_STYLE = {
  done: "bg-emerald-500 text-white",
  current: "bg-violet-600 text-white ring-4 ring-violet-200",
  upcoming: "bg-slate-200 text-slate-500",
};

function Steps({ steps }) {
  return (
    <ol className="flex flex-wrap gap-x-2 gap-y-3 my-4">
      {steps.map((s, i) => (
        <li key={s.id} className="flex items-center gap-2 text-sm">
          <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs ${STATE_STYLE[s.state]}`}>{s.state === "done" ? "✓" : i + 1}</span>
          <span className={s.state === "upcoming" ? "text-slate-400" : "font-medium"}>{s.label}</span>
          {i < steps.length - 1 && <span className="text-slate-300">›</span>}
        </li>
      ))}
    </ol>
  );
}

function Application({ app, onChanged }) {
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const act = async (fn) => {
    setBusy(true); setErr("");
    try { await fn(); await onChanged(); } catch (e) { setErr(e.response?.data?.detail || e.message); } finally { setBusy(false); }
  };
  const role = Object.values(app.prep?.roles || {})[0];
  const closed = app.status === "rejected";

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5 mb-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{app.role}</h2>
          <div className="text-sm text-slate-500">{app.company}</div>
        </div>
        <span className={`text-xs px-2.5 py-1 rounded-full ${app.status === "hired" ? "bg-emerald-100 text-emerald-700" : closed ? "bg-rose-100 text-rose-700" : "bg-violet-100 text-violet-700"}`}>
          {app.status === "active" ? "In progress" : app.status === "hired" ? "Hired" : "Closed"}
        </span>
      </div>
      <Steps steps={app.steps} />

      {app.meeting && <p className="text-sm">Interview: {app.meeting.date} {app.meeting.time}{app.meeting.link && <> · <a className="text-violet-600 underline" href={app.meeting.link} target="_blank" rel="noreferrer">Join</a></>}</p>}
      {app.assignment?.sent && <p className="text-sm">Assignment due {app.assignment.due}.</p>}

      {app.stageId === "offer" && app.offer?.status === "sent" && (
        <div className="mt-3 rounded-xl bg-violet-50 p-4">
          <div className="font-medium text-sm mb-2">Your offer is ready</div>
          <pre className="whitespace-pre-wrap text-xs mb-3">{app.offer.letter}</pre>
          <input className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm mb-2" placeholder="Type your full name to e-sign" value={name} onChange={(e) => setName(e.target.value)} />
          <div className="flex gap-2">
            <button disabled={busy || name.trim().length < 2} onClick={() => act(() => api.post(`/lifecycle/portal/applications/${app.id}/offer/sign`, { name, accept: true }))} className="px-3 py-2 rounded-xl bg-violet-600 text-white text-sm disabled:opacity-40">Accept and sign</button>
            <button disabled={busy || name.trim().length < 2} onClick={() => act(() => api.post(`/lifecycle/portal/applications/${app.id}/offer/sign`, { name, accept: false }))} className="px-3 py-2 rounded-xl border border-slate-200 text-sm disabled:opacity-40">Decline</button>
          </div>
        </div>
      )}
      {app.offer?.status === "signed" && <p className="text-sm text-emerald-700 mt-3">You accepted the offer. Welcome aboard!</p>}

      {app.stageId === "onboarding" && app.onboarding && (
        <div className="mt-3">
          <div className="font-medium text-sm mb-2">Joining documents</div>
          {app.onboarding.checklist.map((i) => (
            <div key={i.id} className="flex items-center justify-between text-sm py-1.5 border-b border-slate-100 last:border-0">
              <span>{i.label}</span>
              {i.verified ? <span className="text-emerald-700 text-xs">Verified</span>
                : i.received ? <span className="text-amber-700 text-xs">Submitted, awaiting verification</span>
                  : <button disabled={busy} onClick={() => act(() => api.post(`/lifecycle/portal/applications/${app.id}/documents`, { itemId: i.id }))} className="text-xs px-2.5 py-1 rounded-lg bg-violet-600 text-white disabled:opacity-40">Mark as submitted</button>}
            </div>
          ))}
          {app.onboarding.dayOnePlan?.date && <p className="text-xs text-slate-500 mt-2">Day 1: {app.onboarding.dayOnePlan.date}. {app.onboarding.dayOnePlan.agenda.join(" → ")}</p>}
        </div>
      )}

      {role && (
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer font-medium">Preparation kit</summary>
          {app.prep?.about && <p className="mt-2 text-slate-600">{app.prep.about}</p>}
          {[["responsibilities", "Responsibilities"], ["skills", "Skills to revise"], ["qualifications", "Qualifications"]].map(([k, label]) => role[k]?.length ? (
            <div key={k} className="mt-2"><div className="font-medium">{label}</div><ul className="list-disc ml-5 text-slate-600">{role[k].map((x) => <li key={x}>{x}</li>)}</ul></div>
          ) : null)}
          {app.prep?.interviewers?.length > 0 && <p className="mt-2 text-slate-600">Interviewers: {app.prep.interviewers.join(", ")}</p>}
        </details>
      )}
      {err && <div className="text-xs text-rose-600 mt-2">{err}</div>}
    </section>
  );
}

export default function MyApplications() {
  const [apps, setApps] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [form, setForm] = useState({ job: "", name: "", email: "", phone: "", resumeFile: "" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [mine, open] = await Promise.all([api.get("/lifecycle/portal/me"), api.get("/lifecycle/portal/jobs")]);
    setApps(mine.data); setJobs(open.data);
  }, []);
  useEffect(() => { load().catch((e) => setErr(e.response?.data?.detail || e.message)); }, [load]);

  const apply = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    const [clientId, ...role] = form.job.split("|");
    try {
      await api.post("/lifecycle/portal/apply", { clientId, role: role.join("|"), name: form.name, email: form.email, phone: form.phone || null, resumeFile: form.resumeFile || null });
      setForm({ job: "", name: "", email: "", phone: "", resumeFile: "" });
      await load();
    } catch (ex) { setErr(ex.response?.data?.detail || ex.message); } finally { setBusy(false); }
  };

  const inputCls = "border border-slate-200 rounded-lg px-3 py-2 text-sm w-full";
  return (
    <div className="max-w-3xl mx-auto p-6">
      <h1 className="text-2xl font-semibold mb-1">Earlier applications</h1>
      <p className="text-sm text-slate-500 mb-5">Track every step from Applied to Onboarding.</p>
      {apps === null && !err && <p className="text-sm text-slate-500">Loading…</p>}
      {apps?.length === 0 && <p className="text-sm text-slate-500 mb-5">You haven't applied for anything yet.</p>}
      {apps?.map((a) => <Application key={a.id} app={a} onChanged={load} />)}

      {jobs.length > 0 && (
        <form onSubmit={apply} className="rounded-2xl border border-slate-200 bg-white p-5 grid gap-3">
          <h2 className="font-semibold">Apply for a role</h2>
          <select required className={inputCls} value={form.job} onChange={(e) => setForm({ ...form, job: e.target.value })}>
            <option value="">Choose a role</option>
            {jobs.map((j) => <option key={`${j.clientId}|${j.role}`} value={`${j.clientId}|${j.role}`}>{j.role} · {j.company}</option>)}
          </select>
          <input required className={inputCls} placeholder="Full name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input required type="email" className={inputCls} placeholder="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          <input className={inputCls} placeholder="Phone (optional)" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          <input className={inputCls} placeholder="Resume file name (optional)" value={form.resumeFile} onChange={(e) => setForm({ ...form, resumeFile: e.target.value })} />
          <button disabled={busy} className="px-4 py-2 rounded-xl bg-violet-600 text-white text-sm disabled:opacity-40">Submit application</button>
        </form>
      )}
      {err && <div className="text-sm text-rose-600 mt-3">{err}</div>}
    </div>
  );
}
