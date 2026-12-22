// v124 Phase 3: resume tab - upload / replace, download, what was read from it
import { useEffect, useState } from "react";
import { Card } from "../../components/ui";
import { ErrorBox, fmtDateTime } from "../../components/recruitment/common";
import candidateService from "../../services/candidateService";
import { errorText } from "../../services/companyService";

export default function CandidateResume({ candidate, canEdit, onChange, initialError = "" }) {
  const [file, setFile] = useState(null);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);
  const [text, setText] = useState(null);

  useEffect(() => {
    if (!candidate.resume_filename) { setText(""); return; }
    candidateService.resumeText(candidate.id).then((r) => setText(r.text)).catch(() => setText(""));
  }, [candidate.id, candidate.resume_uploaded_at, candidate.resume_filename]);

  const upload = async () => {
    if (!file) return;
    setBusy(true); setError("");
    try { onChange(await candidateService.uploadResume(candidate.id, file, overwrite)); setFile(null); }
    catch (e) { setError(errorText(e, e.message)); }
    setBusy(false);
  };

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6">
        <Card title="Resume file">
          {candidate.resume_filename ? (
            <div className="space-y-1 text-sm">
              <div className="font-semibold text-navy-900 break-all">{candidate.resume_filename}</div>
              <div className="text-slate-500">{Math.round((candidate.resume_size || 0) / 1024)} KB · uploaded {fmtDateTime(candidate.resume_uploaded_at)}</div>
              <div className="text-slate-500">Read by {candidate.resume_parsed_by === "ai" ? "AI" : "rules (AI not available)"}</div>
              <button data-plain type="button" className="ui-btn-ghost mt-3" onClick={() => candidateService.downloadResume(candidate.id, candidate.resume_filename).catch((e) => setError(errorText(e)))}>Download</button>
            </div>
          ) : <p className="text-sm text-slate-500">No resume uploaded yet.</p>}
        </Card>
        {canEdit && (
          <Card title={candidate.resume_filename ? "Replace resume" : "Upload resume"} description="PDF or Word (.docx), up to 5 MB. Skills, experience and education are read from it and every job match is updated.">
            <input type="file" aria-label="Resume file" accept=".pdf,.docx" onChange={(e) => setFile(e.target.files?.[0] || null)} className="block w-full text-sm text-slate-600 file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-brand-700" />
            <label className="mt-3 flex items-start gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} className="mt-0.5" />
              Replace details already filled in (otherwise only empty fields are filled)
            </label>
            <button type="button" className="ui-btn mt-4 w-full justify-center" disabled={!file || busy} onClick={upload}>{busy ? "Reading the resume…" : "Upload and read"}</button>
          </Card>
        )}
        <ErrorBox>{error}</ErrorBox>
      </div>
      <Card title="Text read from the resume" className="lg:col-span-2">
        {text === null ? <p className="text-sm text-slate-500">Loading…</p> : text ? (
          <pre className="max-h-[560px] overflow-auto whitespace-pre-wrap rounded-xl bg-slate-50 p-4 text-xs leading-relaxed text-slate-700">{text}</pre>
        ) : <p className="text-sm text-slate-500">Nothing yet.</p>}
      </Card>
    </div>
  );
}
