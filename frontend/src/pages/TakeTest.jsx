// The candidate's aptitude test. Opened from the e-mail link, no sign-in.
import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import BrandMark from "../components/BrandMark";
import api from "../services/api";

const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const message = (e) => (typeof e?.response?.data?.detail === "string" ? e.response.data.detail : "We couldn't reach the server. Check your internet connection and try again.");

function Shell({ children, bar }) {
  return (
    <div className="min-h-screen bg-[#f7f5fd] text-navy-900">
      <header className="sticky top-0 z-10 border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-3xl items-center gap-4 px-5 py-3"><BrandMark dark={false} />{bar}</div>
      </header>
      <main className="mx-auto max-w-3xl px-5 py-8">{children}</main>
    </div>
  );
}

export default function TakeTest() {
  const { token } = useParams();
  const url = `/api/aptitude-test/${token}`;
  const [t, setT] = useState(null);
  const [answers, setAnswers] = useState({});
  const [left, setLeft] = useState(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const ends = useRef(0);
  const latest = useRef({});
  const saving = useRef(false);
  const sent = useRef(false);

  const show = useCallback((d) => {
    setT(d); setErr("");
    if (d.status === "started") {
      ends.current = Date.now() + d.remaining * 1000;
      latest.current = d.answers || {}; setAnswers(latest.current); setLeft(d.remaining);
    }
  }, []);
  const load = useCallback(() => api.get(url).then((r) => show(r.data)).catch((e) => setErr(message(e))), [url, show]);
  useEffect(() => { load(); }, [load]);

  // one save at a time, always the newest answers
  const save = useCallback(async () => {
    if (saving.current || sent.current) return;
    saving.current = true;
    let done;
    try {
      do {
        done = latest.current;
        const r = await api.post(`${url}/save`, { answers: done });
        if (r.data.status !== "started") { await load(); break; }
      } while (done !== latest.current);
      setUnsaved(false);
    } catch { setUnsaved(true); }
    saving.current = false;
  }, [url, load]);

  const submit = useCallback(async () => {
    if (sent.current) return;
    sent.current = true; setBusy(true); setErr("");
    try { const r = await api.post(`${url}/submit`, { answers: latest.current }); setT((x) => ({ ...x, status: r.data.status })); }
    catch (e) { sent.current = false; setErr(message(e)); }
    setBusy(false);
  }, [url]);

  const running = t?.status === "started";
  useEffect(() => {
    if (!running) return undefined;
    const id = setInterval(() => {
      const s = Math.max(0, Math.ceil((ends.current - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) { clearInterval(id); submit(); }
    }, 500);
    return () => clearInterval(id);
  }, [running, submit]);
  useEffect(() => { // connection came back: try the save again
    if (!unsaved || !running) return undefined;
    const id = setInterval(save, 5000);
    return () => clearInterval(id);
  }, [unsaved, running, save]);

  const choose = (qid, i) => { latest.current = { ...latest.current, [qid]: i }; setAnswers(latest.current); save(); };
  const start = async () => {
    setBusy(true); setErr("");
    try { show((await api.post(`${url}/start`)).data); window.scrollTo(0, 0); } catch (e) { setErr(message(e)); }
    setBusy(false);
  };

  const alert = err && <div role="alert" className="mb-5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{err}</div>;
  if (!t) return <Shell>{alert || <p className="text-slate-500">Loading your test…</p>}</Shell>;

  if (running) {
    const count = Object.keys(answers).length;
    const missing = t.questions.length - count;
    return (
      <Shell bar={<>
        <span className="ml-auto text-sm text-slate-600">{count} of {t.questions.length} answered</span>
        <span role="timer" className={`rounded-lg px-3 py-1.5 text-lg font-bold tabular-nums ${left <= 60 ? "bg-rose-100 text-rose-700" : "bg-brand-50 text-brand-700"}`}>{clock(left ?? 0)}</span>
      </>}>
        {alert}
        {unsaved && <div role="status" className="mb-5 rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-800">Your last answer isn't saved yet. Keep this page open, we're trying again.</div>}
        <ol className="space-y-5">
          {t.questions.map((q, n) => (
            <li key={q.id} className="ui-card p-5">
              <fieldset disabled={busy}>
                <legend className="float-left mb-3 w-full whitespace-pre-wrap font-semibold"><span className="mr-2 text-brand-700">{n + 1}.</span>{q.text}</legend>
                <div className="clear-both space-y-2">
                  {q.options.map((o, i) => (
                    <label key={i} className={`flex cursor-pointer items-start gap-3 rounded-xl border px-4 py-3 ${answers[q.id] === i ? "border-brand-500 bg-brand-50" : "border-slate-200 bg-white hover:border-brand-300"}`}>
                      <input type="radio" name={q.id} className="mt-1" checked={answers[q.id] === i} onChange={() => choose(q.id, i)} /><span className="min-w-0 break-words">{o}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </li>
          ))}
        </ol>
        <button type="button" className="ui-btn mt-6 w-full justify-center" disabled={busy}
          onClick={() => window.confirm(missing ? `${missing} question(s) have no answer. Finish the test anyway?` : "Finish the test? You can't change your answers after this.") && submit()}>{busy ? "Sending…" : "Finish test"}</button>
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="ui-card p-7">
        {alert}
        {t.status === "sent" && <>
          <p className="text-sm font-semibold text-brand-700">{t.company}</p>
          <h1 className="mt-1 text-2xl font-extrabold tracking-tight">Aptitude test for {t.job}</h1>
          <p className="mt-3 text-slate-600">Hi {t.name}. This test has {t.total} multiple-choice questions and takes up to {t.duration_min} minutes.</p>
          <ul className="mt-5 list-disc space-y-2 pl-5 text-sm text-slate-700">
            <li>The timer starts when you press Start test. It keeps running if you close or reload the page.</li>
            <li>Your answers are saved as you go. When time is up, the test is sent by itself.</li>
            <li>You can take the test once. Wrong answers don't reduce your score.</li>
          </ul>
          <button type="button" className="ui-btn mt-7 w-full justify-center" disabled={busy} onClick={start}>{busy ? "Starting…" : "Start test"}</button>
        </>}
        {t.status === "submitted" && <><h1 className="text-2xl font-extrabold tracking-tight">Your test is submitted</h1><p className="mt-3 text-slate-600">Thank you, {t.name}. {t.company} will e-mail you about the next step. You can close this page.</p></>}
        {t.status === "expired" && <><h1 className="text-2xl font-extrabold tracking-tight">This link has expired</h1><p className="mt-3 text-slate-600">Reply to the e-mail from {t.company} to ask for a new one.</p></>}
        {t.status === "cancelled" && <><h1 className="text-2xl font-extrabold tracking-tight">This test was cancelled</h1><p className="mt-3 text-slate-600">Check your e-mail for a newer link, or reply to {t.company}.</p></>}
      </div>
    </Shell>
  );
}
