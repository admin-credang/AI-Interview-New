// The aptitude test of one candidate, inside their hiring steps.
import { useCallback, useEffect, useState } from "react";
import { ErrorBox, fmtDateTime } from "./common";
import { errorText } from "../../services/companyService";
import { aptitudeService } from "../../services/recruitFlowService";

const LABEL = { sent: "link sent", started: "taking the test now", submitted: "finished", expired: "link expired" };

export default function AptitudeResult({ appId, name, canEdit, refresh, onChanged }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => aptitudeService.attempts(appId).then(setD).catch((x) => setErr(errorText(x))), [appId]);
  useEffect(() => { load(); }, [load, refresh]);
  if (!d || (!d.attempts.length && !d.in_round)) return err ? <ErrorBox>{err}</ErrorBox> : null;

  const act = async (fn, message) => {
    setBusy(true); setErr(""); setOk("");
    try { await fn(); setOk(message); onChanged?.(); } catch (x) { setErr(errorText(x)); }
    await load(); setBusy(false);
  };
  const last = d.attempts[0];
  const canSend = canEdit && d.enabled && d.in_round && last?.status !== "started";
  const copy = async (link) => { try { await navigator.clipboard.writeText(link); setOk("Link copied."); } catch { window.prompt("Copy this link", link); } };

  return (
    <div>
      <p className="mb-1 text-xs font-semibold text-slate-500">Aptitude test</p>
      <ErrorBox>{err}</ErrorBox>
      {ok && <p role="status" className="mb-1.5 text-xs font-semibold text-emerald-700">{ok}</p>}
      <ul className="space-y-1.5">
        {d.attempts.map((t) => (
          <li key={t.id} className="rounded-lg bg-slate-50 px-3 py-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              {t.score != null
                ? <span className={`ui-pill ${t.passed ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>{t.score}% · {t.passed ? "passed" : "below the pass mark"}</span>
                : <span className="ui-pill bg-violet-50 text-violet-700">{LABEL[t.status]}</span>}
              <span className="text-xs text-slate-500">
                {t.status === "submitted" ? `${t.correct} of ${t.total} correct · pass mark ${t.pass_mark}% · ${fmtDateTime(t.submitted_at)}${t.timed_out ? " · time ran out" : ""}`
                  : t.status === "sent" ? `link works until ${fmtDateTime(t.expires_at)}` : fmtDateTime(t.started_at || t.sent_at)}
              </span>
              {canEdit && t.status === "sent" && (
                <span className="ml-auto flex gap-2">
                  <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => copy(t.link)}>Copy link</button>
                  <button data-plain type="button" className="text-xs font-semibold text-rose-600" disabled={busy} onClick={() => window.confirm("Cancel this test? The link stops working.") && act(() => aptitudeService.cancel(t.id), "Test cancelled.")}>Cancel</button>
                </span>
              )}
            </div>
            {t.answers.length > 0 && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs font-semibold text-brand-700">See the answers</summary>
                <ol className="mt-2 space-y-3">
                  {t.answers.map((q, i) => (
                    <li key={i} className="text-sm">
                      <p className="whitespace-pre-wrap font-medium text-navy-900">{i + 1}. {q.text}</p>
                      <p className={q.chosen === q.answer ? "text-emerald-700" : "text-rose-700"}>{name}: {q.chosen == null ? "no answer" : q.options[q.chosen]} {q.chosen === q.answer ? "(correct)" : "(wrong)"}</p>
                      {q.chosen !== q.answer && <p className="text-slate-600">Correct answer: {q.options[q.answer]}</p>}
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </li>
        ))}
      </ul>
      {canSend && (!last || last.status === "sent"
        ? <button type="button" className="ui-btn mt-2" disabled={busy} onClick={() => act(() => aptitudeService.send(appId), `Test link e-mailed to ${name}.`)}>{busy ? "Sending…" : last ? "Send the link again" : "Send test"}</button>
        : <button data-plain type="button" className="ui-btn-ghost mt-2" disabled={busy} onClick={() => window.confirm(`Send ${name} a new test? The earlier result is kept.`) && act(() => aptitudeService.send(appId, true), `New test link e-mailed to ${name}.`)}>Allow another attempt</button>)}
    </div>
  );
}
