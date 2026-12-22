// v126: "Import existing data" - your AI interviews, invited candidates and TalentFlow records
// become companies, jobs and candidates in the pipeline. Safe to run again (no duplicates, no e-mails).
import { useState } from "react";
import { ErrorBox, Loading } from "./common";
import { Modal } from "./flow";
import { errorText } from "../../services/companyService";
import { importService } from "../../services/recruitFlowService";

export default function ImportExisting({ onDone, className = "ui-btn-ghost" }) {
  const [open, setOpen] = useState(false);
  const [pv, setPv] = useState(null);
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const start = () => {
    setOpen(true); setPv(null); setRes(null); setErr("");
    importService.preview().then(setPv).catch((x) => setErr(errorText(x)));
  };
  const run = async () => {
    setBusy(true); setErr("");
    try { setRes(await importService.run()); onDone?.(); } catch (x) { setErr(errorText(x)); }
    setBusy(false);
  };
  return (
    <>
      <button data-plain type="button" className={className} onClick={start}>Import existing data</button>
      {open && (
        <Modal title="Import your existing data" onClose={() => setOpen(false)} wide>
          <ErrorBox>{err}</ErrorBox>
          {res ? (
            <div className="space-y-4">
              <div className="rounded-xl bg-emerald-50 p-4 text-sm text-emerald-800" role="status">
                Done: {res.companies} new compan{res.companies === 1 ? "y" : "ies"}, {res.jobs} job{res.jobs === 1 ? "" : "s"}, {res.candidates} candidate{res.candidates === 1 ? "" : "s"}, {res.applications} added to pipelines.
                {res.companies + res.jobs + res.applications === 0 && " Everything was already imported."}
              </div>
              {res.no_email?.length > 0 && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">Not imported because they have no e-mail address: {res.no_email.join(", ")}. Add an address in the previous pipeline and import again.</p>}
              <p className="text-sm text-slate-600">Candidates who finished an AI interview show their score on the Pipeline, and AI Inbox suggests the next step.</p>
              <div className="flex justify-end gap-2">
                <a href="/dashboard/ai-inbox" className="ui-btn-ghost">Open AI Inbox</a>
                <a href="/dashboard/pipeline" className="ui-btn bg-brand-600 text-white shadow-sm hover:bg-brand-700">Open Pipeline</a>
              </div>
            </div>
          ) : !pv && !err ? <Loading text="Looking at your AI interviews and previous pipeline…" /> : pv && (
            <div className="space-y-4">
              <p className="text-sm text-slate-600">
                From your <b>AI interviews</b> (job details + invited candidates + results) and your <b>previous hiring pipeline</b> (clients with their rounds, candidates, resumes, offers and onboarding).
                Nothing is deleted or changed there, nobody gets an e-mail, and running it again won't create duplicates.
              </p>
              {pv.companies.length === 0 ? <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-600">Nothing to import yet - create an AI interview or add candidates first.</p> : (
                <ul className="max-h-[45vh] space-y-3 overflow-y-auto">
                  {pv.companies.map((c) => (
                    <li key={c.name} className="rounded-xl border border-slate-200 p-3">
                      <p className="font-semibold text-navy-900">{c.name} {c.exists && <span className="ui-pill ml-1 bg-slate-100 text-slate-600">already here</span>}</p>
                      <ul className="mt-1 space-y-0.5 text-sm text-slate-600">
                        {c.jobs.map((j, i) => <li key={i}>• {j.title} <span className="text-xs text-slate-500">({j.source} · {j.candidates} candidate{j.candidates === 1 ? "" : "s"})</span></li>)}
                      </ul>
                    </li>
                  ))}
                </ul>
              )}
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm text-slate-500">{pv.totals.companies} companies · {pv.totals.jobs} jobs · {pv.totals.candidates} candidates</span>
                <span className="flex gap-2">
                  <button data-plain type="button" className="ui-btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
                  <button type="button" className="ui-btn" disabled={busy || pv.companies.length === 0} onClick={run}>{busy ? "Importing…" : "Import"}</button>
                </span>
              </div>
            </div>
          )}
        </Modal>
      )}
    </>
  );
}
