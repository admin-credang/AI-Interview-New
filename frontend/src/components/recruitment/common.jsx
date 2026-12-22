// v124: small shared pieces for the recruitment pages (companies, jobs, candidates)
import { useEffect, useState } from "react";
import companyService, { errorText } from "../../services/companyService";
import { STATUS_LABEL } from "../../services/applicationService";

export const inputCls = "ui-input w-full";

export function ErrorBox({ children }) {
  if (!children) return null;
  return (
    <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
      {children}
    </div>
  );
}

export function Loading({ text = "Loading…" }) {
  return <div className="py-12 text-center text-sm text-slate-500">{text}</div>;
}

const JOB_TONE = {
  open: "bg-emerald-50 text-emerald-700 ring-emerald-100",
  draft: "bg-slate-100 text-slate-600 ring-slate-200",
  closed: "bg-amber-50 text-amber-700 ring-amber-100",
  archived: "bg-slate-100 text-slate-500 ring-slate-200",
};
export function JobStatusPill({ status }) {
  return (
    <span className={`ui-pill ring-1 ${JOB_TONE[status] || JOB_TONE.draft}`}>
      {status ? status[0].toUpperCase() + status.slice(1) : "—"}
    </span>
  );
}

const APP_TONE = {
  active: "bg-brand-50 text-brand-700 ring-brand-100",
  on_hold: "bg-amber-50 text-amber-700 ring-amber-100",
  needs_review: "bg-sky-50 text-sky-700 ring-sky-100",
  rejected: "bg-rose-50 text-rose-700 ring-rose-100",
  withdrawn: "bg-slate-100 text-slate-600 ring-slate-200",
  hired: "bg-emerald-50 text-emerald-700 ring-emerald-100",
};
export function AppStatusPill({ status }) {
  return <span className={`ui-pill ring-1 ${APP_TONE[status] || APP_TONE.active}`}>{STATUS_LABEL[status] || status}</span>;
}

export function MatchBadge({ score }) {
  if (score === null || score === undefined) return <span className="text-xs text-slate-500">No match yet</span>;
  const tone = score >= 75 ? "bg-emerald-50 text-emerald-700 ring-emerald-100" : score >= 50 ? "bg-amber-50 text-amber-700 ring-amber-100" : "bg-rose-50 text-rose-700 ring-rose-100";
  return <span className={`ui-pill ring-1 ${tone}`}>{score}% match</span>;
}

export function SkillChips({ skills = [], tone = "brand", empty = "No skills yet" }) {
  if (!skills?.length) return <span className="text-xs text-slate-500">{empty}</span>;
  const cls = tone === "rose" ? "bg-rose-50 text-rose-700" : tone === "emerald" ? "bg-emerald-50 text-emerald-700" : "bg-brand-50 text-brand-700";
  return (
    <div className="flex flex-wrap gap-1.5">
      {skills.map((s) => (
        <span key={s} className={`rounded-full px-2.5 py-1 text-xs font-medium ${cls}`}>{s}</span>
      ))}
    </div>
  );
}

// the recruiter's companies, for pickers
export function useCompanies() {
  const [companies, setCompanies] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    companyService.list().then((c) => alive && setCompanies(c)).catch((e) => alive && (setError(errorText(e)), setCompanies([])));
    return () => { alive = false; };
  }, []);
  return { companies, error };
}

export const fmtDate = (v) => (v ? new Date(v).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—");
export const fmtDateTime = (v) => (v ? new Date(v).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }) : "—");
export const money = (n, cur = "INR") => (n === null || n === undefined ? null : new Intl.NumberFormat("en-IN", { style: "currency", currency: cur || "INR", maximumFractionDigits: 0 }).format(n));
