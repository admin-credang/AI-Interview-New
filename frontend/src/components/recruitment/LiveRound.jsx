// One live round (Google Meet / Zoom / Teams) watched by Live Interview Guard, on the candidate's card:
// start it, send the coding test, and see the report, the code and the video afterwards.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ErrorBox, fmtDateTime, inputCls } from "./common";
import { errorText } from "../../services/companyService";
import { liveRoundService } from "../../services/recruitFlowService";

const CODING = { invited: "link sent", opened: "link opened", in_lobby: "getting ready", coding: "writing code now", finished: "finished", ended: "ended" };

function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// `Modal` comes from flow.jsx (passed in, so the two files don't import each other)
export function CodingTestDialog({ Modal, guardId, name, onClose, onDone }) {
  const [src, setSrc] = useState(null);
  const [f, setF] = useState({ from: "ai", minutes: 30, count: 1 });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { liveRoundService.codingSources().then(setSrc).catch((x) => setErr(errorText(x))); }, []);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    try {
      const r = await liveRoundService.sendCoding(guardId, {
        duration_min: Number(f.minutes), questions_count: Number(f.count),
        ...(f.from === "ai" ? { question_mode: "ai_generate" } : { question_mode: "ai_pick", source_interview_id: f.from }),
      });
      onDone(r);
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Send a coding test to ${name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        {src && !src.runner_ready && <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800">The code runner is not set up on the server, so code can be written but not run.</p>}
        <p className="text-sm text-slate-600">{name} gets a CodePad link by e-mail and needs no password. You can follow the code live in Live Guard, and the result comes back here.</p>
        <div><label htmlFor="ct-from" className="mb-1 block text-xs font-semibold text-slate-600">Problems</label>
          <select id="ct-from" className={inputCls} value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>
            <option value="ai">AI writes new problems for this role</option>
            {(src?.sources || []).map((s) => <option key={s.id} value={s.id}>From "{s.title}" ({s.problems})</option>)}
          </select></div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div><label htmlFor="ct-n" className="mb-1 block text-xs font-semibold text-slate-600">How many problems</label><input id="ct-n" type="number" min="1" max="10" required className={inputCls} value={f.count} onChange={(e) => setF({ ...f, count: e.target.value })} /></div>
          <div><label htmlFor="ct-m" className="mb-1 block text-xs font-semibold text-slate-600">Time (minutes)</label><input id="ct-m" type="number" min="5" max="180" required className={inputCls} value={f.minutes} onChange={(e) => setF({ ...f, minutes: e.target.value })} /></div>
        </div>
        <div className="flex justify-end gap-2"><button data-plain type="button" className="ui-btn-ghost" onClick={onClose}>Cancel</button><button type="submit" className="ui-btn" disabled={busy}>{busy ? "Sending…" : "Send coding test"}</button></div>
      </form>
    </Modal>
  );
}

export default function LiveRound({ s, name, Modal }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState("");
  const [dlg, setDlg] = useState(false);
  const load = useCallback(() => liveRoundService.result(s.id).then(setD).catch((x) => setErr(errorText(x))), [s.id]);
  useEffect(() => { load(); }, [load]);

  const act = async (key, fn) => { setBusy(key); setErr(""); setOk(""); try { await fn(); } catch (x) { setErr(errorText(x)); } setBusy(""); };
  const report = () => act("report", async () => save(await liveRoundService.report(d.id), `Live_Guard_${name.replace(/\W+/g, "_")}.pdf`));
  const video = (id) => act("video", async () => { const b = await liveRoundService.video(id); save(b, `Interview_${name.replace(/\W+/g, "_")}.${b.type.includes("mp4") ? "mp4" : "webm"}`); });
  const upload = (file) => file && act("upload", async () => { await liveRoundService.uploadReport(d.id, file); setOk("Report saved."); await load(); });

  const c = d?.coding;
  return (
    <div className="w-full border-t border-slate-200 pt-2">
      <ErrorBox>{err}</ErrorBox>
      {ok && <p role="status" className="mb-1 text-xs font-semibold text-emerald-700">{ok}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <span className="ui-pill bg-teal-50 text-teal-700">Live Guard on</span>
        {s.status === "scheduled" && <Link className="ui-btn bg-brand-600 text-white" to={`/dashboard/live-guard?pi=${s.live_guard_id}`}>Start interview</Link>}
        {s.status === "scheduled" && d && c?.state !== "coding" && c?.state !== "finished" && <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg(true)}>{c ? "Send a new coding test" : "Send coding test"}</button>}
        {d && !d.report && s.status === "scheduled" && <span className="text-xs text-slate-500">{d.candidate_opened ? "The candidate opened the check page." : "The candidate hasn't opened the check page yet."}</span>}
      </div>
      {d && (
        <div className="mt-2 space-y-1.5 text-sm">
          {d.report ? (
            <div className="flex flex-wrap items-center gap-2">
              <b className="text-navy-900">Live Guard report</b>{d.report.status && <span className="ui-pill bg-slate-100 text-slate-700">{d.report.status}</span>}
              <span className="text-xs text-slate-500">{fmtDateTime(d.report.at)}</span>
              <button data-plain type="button" className="text-xs font-semibold text-brand-700" disabled={busy === "report"} onClick={report}>{busy === "report" ? "Preparing…" : "Download PDF"}</button>
              {d.report.reasons.length > 0 && <ul className="w-full list-disc pl-5 text-xs text-slate-600">{d.report.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>}
            </div>
          ) : (
            <p className="text-xs text-slate-500">The report is saved here by itself when you press "End &amp; generate report".{" "}
              <label className="cursor-pointer font-semibold text-brand-700 focus-within:underline">Not here? Add the downloaded PDF
                <input type="file" accept="application/pdf" className="sr-only" onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ""; }} /></label></p>
          )}
          {c && (
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <b className="text-navy-900">Coding test</b>
                <span className="ui-pill bg-violet-50 text-violet-700">{CODING[c.state] || c.state}{c.state === "finished" && c.score != null ? ` · ${Math.round(c.score)}%` : ""}</span>
                {c.link && ["invited", "opened"].includes(c.state) && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => navigator.clipboard.writeText(c.link).then(() => setOk("Link copied."), () => window.prompt("Copy this link", c.link))}>Copy link</button>}
                {c.state !== "finished" && <button data-plain type="button" className="text-xs font-semibold text-slate-600" onClick={load}>Refresh</button>}
              </div>
              {c.problems.map((p, i) => (
                <details key={i} className="mt-1 rounded-lg bg-white px-3 py-2">
                  <summary className="cursor-pointer text-xs font-semibold text-brand-700">{p.title}: {p.total ? `${p.passed} of ${p.total} tests passed` : "not run yet"}{p.language ? ` · ${p.language}` : ""}</summary>
                  <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-slate-900 p-3 text-xs text-slate-100">{p.code || "No code written."}</pre>
                </details>
              ))}
            </div>
          )}
          {d.recordings.map((r) => <button key={r.id} data-plain type="button" className="block text-xs font-semibold text-brand-700" disabled={busy === "video"} onClick={() => video(r.id)}>{busy === "video" ? "Preparing the video…" : `Download video (${fmtDateTime(r.started_at)})`}</button>)}
        </div>
      )}
      {dlg && <CodingTestDialog Modal={Modal} guardId={s.live_guard_id} name={name} onClose={() => setDlg(false)} onDone={(r) => { setDlg(false); setOk(r.email_sent ? `Coding test e-mailed to ${name}.` : "Coding test is ready. E-mail is off, so copy the link and send it."); load(); }} />}
    </div>
  );
}
