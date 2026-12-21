import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CodeEditor from "../../components/coding/CodeEditor";
import LanguageSelector from "../../components/coding/LanguageSelector";
import CodeOutput from "../../components/coding/CodeOutput";
import { SampleTests } from "../../components/coding/TestCasePanel";
import { coding, codingError, VERDICT_TEXT } from "../../services/codingService";
import useCodingGuard, { enterFullscreen, exitFullscreen } from "./useCodingGuard";

/*
 * v112: CODING ROUND (CodePad) inside the AI interview.
 * Same interview session: camera recording, screen sharing check and
 * tab-switch monitoring keep running while the candidate codes.
 *
 * - the server starts the clock and keeps the deadline
 * - "Run" checks the SAMPLE tests (or the candidate's own input)
 * - "Submit" is judged on every test, hidden ones too (on the server)
 * - when the time runs out every question with code is auto-submitted
 */

const draftKey = (sid, qid, lang) => `codepad:${sid}:${qid}:${lang}`;

function readDraft(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function saveDraft(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch {}
}

function fmt(sec) {
  if (sec == null) return "--:--";
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

export default function CodingWorkspace({ sessionId, onDone, topRight = null, onScreenEvidence = null }) {
  const [view, setView] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [connecting, setConnecting] = useState(0);
  const [starting, setStarting] = useState(false);
  const [active, setActive] = useState(0);
  const [langs, setLangs] = useState({}); // qid -> language
  const [codes, setCodes] = useState({}); // `${qid}:${lang}` -> code
  const [results, setResults] = useState({}); // qid -> result
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [customInput, setCustomInput] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [remaining, setRemaining] = useState(null);
  const [confirmFinish, setConfirmFinish] = useState(false);
  const [finishing, setFinishing] = useState(false);

  const deadlineRef = useRef(null);
  const pastesRef = useRef({}); // qid -> {count, chars}
  const startedAtRef = useRef({}); // qid -> ms
  const submittedRef = useRef({}); // qid -> code last submitted
  const finishingRef = useRef(false);
  const codesRef = useRef(codes);
  const langsRef = useRef(langs);
  codesRef.current = codes;
  langsRef.current = langs;

  const questions = view?.questions || [];
  const q = questions[active];
  const lang = q ? langs[q.id] || view?.languages?.[0]?.key : null;
  const codeKey = q ? `${q.id}:${lang}` : "";
  const code = codes[codeKey] ?? "";

  const applyView = useCallback(
    (data) => {
      setView(data);
      if (data?.remaining_s != null) {
        deadlineRef.current = Date.now() + data.remaining_s * 1000;
        setRemaining(data.remaining_s);
      }
      const nextLangs = {};
      const nextCodes = {};
      for (const item of data?.questions || []) {
        const first = item.last_language || data.languages?.[0]?.key;
        nextLangs[item.id] = first;
        for (const l of data.languages || []) {
          const saved = readDraft(draftKey(sessionId, item.id, l.key));
          nextCodes[`${item.id}:${l.key}`] =
            saved ?? (item.last_language === l.key && item.last_code ? item.last_code : item.starter_code?.[l.key] || "");
        }
        if (item.last_code) submittedRef.current[item.id] = item.last_code;
      }
      setLangs((old) => ({ ...nextLangs, ...old }));
      setCodes((old) => ({ ...nextCodes, ...old }));
    },
    [sessionId],
  );

  // v115: while AI is choosing / writing the problems, ask again every 2 s
  useEffect(() => {
    let alive = true;
    let timer = null;
    let tries = 0;
    const load = () => {
      coding
        .round(sessionId)
        .then((data) => {
          if (!alive) return;
          if (!data.enabled || data.finished) {
            if (!data.finished && data.off_reason) console.info(`[coding] ${data.off_reason}`);
            onDone?.(data.finished ? "already_finished" : "no_coding", data.off_reason || "");
            return;
          }
          setConnecting(0);
          applyView(data);
          if ((data.preparing || data.waiting_for_interview) && tries < 90) {
            tries += 1;
            timer = setTimeout(load, 2000);
          }
        })
        .catch((err) => {
          if (!alive) return;
          if (tries < 20 && (!err?.response || err.response.status >= 500)) {
            tries += 1;
            setConnecting(tries);
            timer = setTimeout(load, 3000);
            return;
          }
          setLoadError(codingError(err, "Could not load the coding round"));
        });
    };
    load();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, applyView, onDone]);

  // v115: auto-save to the server (3 s after typing stops) so the code is
  // safe even if the browser closes or the candidate continues on another device
  const serverSaveRef = useRef({});
  const queueServerSave = useCallback(
    (qid, language, code) => {
      const key = `${qid}`;
      clearTimeout(serverSaveRef.current[key]);
      serverSaveRef.current[key] = setTimeout(() => {
        coding.draft(sessionId, { question_id: qid, language, code }).catch(() => {});
      }, 3000);
    },
    [sessionId],
  );
  useEffect(() => () => Object.values(serverSaveRef.current).forEach(clearTimeout), []);

  useEffect(() => {
    if (q && !startedAtRef.current[q.id]) startedAtRef.current[q.id] = Date.now();
  }, [q]);

  const start = async () => {
    // full screen must be asked inside the click itself (browser rule)
    if (view?.require_fullscreen) enterFullscreen();
    setStarting(true);
    setLoadError("");
    try {
      applyView(await coding.start(sessionId));
    } catch (err) {
      setLoadError(codingError(err, "Could not start the coding round"));
    } finally {
      setStarting(false);
    }
  };

  const submitOne = useCallback(
    async (item, { auto = false } = {}) => {
      const l = langsRef.current[item.id] || view?.languages?.[0]?.key;
      const text = codesRef.current[`${item.id}:${l}`] || "";
      const paste = pastesRef.current[item.id] || { count: 0, chars: 0 };
      const spent = Math.round((Date.now() - (startedAtRef.current[item.id] || Date.now())) / 1000);
      const data = await coding.submit(sessionId, {
        question_id: item.id,
        language: l,
        code: text,
        pastes: paste.count,
        paste_chars: paste.chars,
        seconds_spent: spent,
        auto,
      });
      submittedRef.current[item.id] = text;
      return data;
    },
    [sessionId, view],
  );

  const finish = useCallback(
    async (reason = "candidate") => {
      if (finishingRef.current) return;
      finishingRef.current = true;
      setFinishing(true);
      setConfirmFinish(false);
      // auto-submit every question whose code changed since the last submit
      for (const item of questions) {
        const l = langsRef.current[item.id];
        const text = (codesRef.current[`${item.id}:${l}`] || "").trim();
        const starter = (item.starter_code?.[l] || "").trim();
        if (!text || text === starter || submittedRef.current[item.id] === codesRef.current[`${item.id}:${l}`]) continue;
        try {
          await submitOne(item, { auto: true });
        } catch (err) {
          console.warn("Auto-submit failed:", codingError(err));
        }
      }
      try {
        await coding.finish(sessionId, reason);
      } catch (err) {
        console.warn("Finish coding failed:", codingError(err));
      }
      exitFullscreen();
      onDone?.(reason);
    },
    [questions, sessionId, submitOne, onDone],
  );

  // countdown (the server deadline)
  useEffect(() => {
    if (!view?.started) return undefined;
    const timer = setInterval(() => {
      if (!deadlineRef.current) return;
      const left = Math.round((deadlineRef.current - Date.now()) / 1000);
      setRemaining(left);
      if (left <= 0) {
        clearInterval(timer);
        finish("time_up");
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [view?.started, finish]);

  const setCode = (value) => {
    setCodes((old) => ({ ...old, [codeKey]: value }));
    saveDraft(draftKey(sessionId, q.id, lang), value);
    if (view?.started && !finishingRef.current && value.length <= 64 * 1024) queueServerSave(q.id, lang, value);
  };

  const onPaste = (chars) => {
    const p = pastesRef.current[q.id] || { count: 0, chars: 0 };
    pastesRef.current[q.id] = { count: p.count + 1, chars: p.chars + (chars || 0) };
  };

  const run = async (mode) => {
    if (!q || busy) return;
    setError("");
    setBusy(mode === "custom" ? "Running with your input..." : "Running the sample tests...");
    try {
      const data = await coding.run(sessionId, {
        question_id: q.id,
        language: lang,
        code,
        mode,
        input: mode === "custom" ? customInput : undefined,
      });
      setResults((old) => ({ ...old, [q.id]: data }));
    } catch (err) {
      setError(codingError(err, "Could not run the code"));
    } finally {
      setBusy("");
    }
  };

  const submit = async () => {
    if (!q || busy) return;
    setError("");
    setBusy("Submitting - checking every test case...");
    try {
      const data = await submitOne(q);
      const sub = data.submission || {};
      setResults((old) => ({
        ...old,
        [q.id]: {
          submitted: true,
          verdict: data.judged ? sub.verdict : "not_judged",
          score: sub.score,
          passed: sub.passed,
          total: sub.total,
          tests: data.tests || [],
          compile_error: data.compile_error,
          message: data.judged
            ? null
            : data.message || "Your code was saved. It will be checked by the interviewer.",
        },
      }));
      setView((old) => ({
        ...old,
        questions: old.questions.map((it) => (it.id === q.id ? { ...it, last_submission: sub } : it)),
      }));
    } catch (err) {
      setError(codingError(err, "Could not submit the code"));
    } finally {
      setBusy("");
    }
  };

  // v119: anti-cheating (tab / app switch, full screen, copy / paste)
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const guard = useCodingGuard({
    sessionId,
    active: Boolean(view?.started && !view?.finished && !finishing),
    rules: view,
    onScreenEvidence,
    onTooManyLeaves: () => finishRef.current?.("tab_left"),
  });

  const lowTime = remaining != null && remaining <= 60;
  const monacoLang = useMemo(
    () => view?.languages?.find((l) => l.key === lang)?.monaco || "plaintext",
    [view, lang],
  );

  // ---------------- screens ----------------
  if (loadError && !view) {
    return (
      <Shell topRight={topRight}>
        <div className="max-w-lg mx-auto mt-20 rounded-2xl border border-amber-300 bg-amber-50 p-6 text-amber-800">
          <p className="font-semibold">Coding round</p>
          <p className="mt-2 text-sm">{loadError}</p>
          <div className="mt-4 flex gap-2">
            <button className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white" onClick={() => window.location.reload()}>
              Try again
            </button>
            <button className="rounded-lg border border-slate-300 px-4 py-2 text-sm" onClick={() => onDone?.("load_failed")}>
              Skip and finish the interview
            </button>
          </div>
        </div>
      </Shell>
    );
  }

  if (!view) {
    return (
      <Shell topRight={topRight}>
        <p className="mt-24 text-center text-slate-500" data-testid="coding-loading">
          {connecting
            ? `Connecting to the server... (try ${connecting} of 20) - check that the backend is running and the internet is on.`
            : "Loading the coding round..."}
        </p>
      </Shell>
    );
  }

  if (!view.started) {
    const langText =
      view.languages.slice(0, 4).map((l) => l.label.replace(/ \(.*\)$/, "")).join(", ") +
      (view.languages.length > 4 ? ` +${view.languages.length - 4} more` : "");
    return (
      <Shell topRight={topRight}>
        <div className="max-w-2xl mx-auto mt-10 px-4 pb-10" data-testid="coding-intro">
          {/* Round 1 done */}
          {!view.coding_only && (
            <div className="rounded-3xl border border-emerald-200 bg-emerald-50 p-6 text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-600 text-2xl text-white">✓</div>
              <h1 className="mt-3 text-2xl font-bold text-slate-900">AI Interview Completed!</h1>
              <p className="mt-1 text-sm text-slate-600">Your interview responses have been submitted successfully.</p>
            </div>
          )}

          {/* Round 2 */}
          <div className="mt-5 rounded-3xl border border-indigo-200 bg-white p-6 shadow-xl">
            <p className="text-xs font-bold uppercase tracking-widest text-indigo-600">
              {view.coding_only ? "Coding test" : "Next step · Round 2"}
            </p>
            <h2 className="mt-1 text-xl font-bold text-slate-900">{view.coding_only ? "Technical Coding Test" : "Coding Round"}</h2>
            <p className="text-sm text-slate-600">Technical coding assessment - solve the problems in our online code editor.</p>
            <div className="mt-4 grid grid-cols-3 gap-3 text-center">
              <div className="rounded-2xl bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Duration</p>
                <p className="text-lg font-bold text-slate-900">{view.duration_min} min</p>
              </div>
              <div className="rounded-2xl bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Questions</p>
                <p className="text-lg font-bold text-slate-900" data-testid="coding-count">{questions.length || view.count}</p>
              </div>
              <div className="rounded-2xl bg-slate-50 p-3">
                <p className="text-xs text-slate-500">Languages</p>
                <p className="text-sm font-bold text-slate-900">{langText}</p>
              </div>
            </div>
            {view.waiting_for_interview ? (
              <p className="mt-4 rounded-xl bg-amber-50 p-3 text-sm text-amber-800" data-testid="coding-waiting">
                The coding round opens after the AI interview questions are finished. If you already finished them,
                wait a few seconds - this page checks again by itself.
              </p>
            ) : view.preparing ? (
              <p className="mt-4 flex items-center gap-2 rounded-xl bg-indigo-50 p-3 text-sm text-indigo-800" data-testid="coding-preparing">
                <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent" />
                Preparing coding problems that match your interview answers...
              </p>
            ) : view.ai_chosen ? (
              <p className="mt-4 rounded-xl bg-indigo-50 p-3 text-xs text-indigo-800">
                These problems were chosen for you based on your interview answers.
              </p>
            ) : null}
          <ul className="mt-4 space-y-2 text-sm text-slate-600">
            <li>• The timer starts when you press <b>Start Coding Test</b>. Your code is saved automatically.</li>
            {view.require_fullscreen ? <li>• The test opens in <b>full screen</b>. Do not leave it.</li> : null}
            {view.max_tab_leaves ? (
              <li>
                • <b>Do not switch to other tabs or apps.</b> Each time is recorded with a picture of your screen; after{" "}
                {view.max_tab_leaves} times the test is submitted automatically.
              </li>
            ) : (
              <li>• Do not switch to other tabs or apps - it is recorded with a picture of your screen.</li>
            )}
            {view.block_copy_question || view.block_paste ? (
              <li>• Copying the problem text and pasting code from outside the editor are blocked and recorded.</li>
            ) : null}
            <li>• <b>Run</b> checks the examples. <b>Submit</b> checks every test, including hidden ones.</li>
            <li>• When the time is up, your latest code is submitted automatically.</li>
            <li>• Camera, recording and screen monitoring stay on. Do not switch tabs or paste code from elsewhere.</li>
          </ul>
          {!view.configured && (
            <p className="mt-4 rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
              The code runner is not connected yet - your code will be saved for the interviewer, but it cannot be run now.
            </p>
          )}
          {loadError && <p className="mt-3 text-sm text-rose-600">{loadError}</p>}
          <button
            data-testid="coding-start"
            className="mt-6 w-full rounded-xl bg-indigo-600 py-3 font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
            disabled={starting || view.preparing || view.waiting_for_interview || !questions.length}
            onClick={start}
          >
            {starting ? "Starting..." : view.preparing || view.waiting_for_interview ? "Preparing..." : "Start Coding Test"}
          </button>
          </div>
        </div>
      </Shell>
    );
  }

  const result = q ? results[q.id] : null;

  return (
    <Shell
      topRight={
        <div className="flex items-center gap-3">
          {topRight}
          <span
            data-testid="coding-timer"
            className={`rounded-lg px-3 py-1 font-mono text-sm font-bold ${lowTime ? "bg-rose-600 text-white animate-pulse" : "bg-slate-800 text-white"}`}
          >
            {fmt(remaining)}
          </span>
          <button
            data-testid="coding-finish"
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
            disabled={finishing}
            onClick={() => setConfirmFinish(true)}
          >
            {finishing ? "Finishing..." : "Finish coding round"}
          </button>
        </div>
      }
    >
      {guard.fullscreenNeeded && !finishing && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/95 p-6" data-testid="fullscreen-cover">
          <div className="max-w-md rounded-2xl bg-white p-6 text-center shadow-2xl">
            <p className="text-lg font-bold text-slate-900">Full screen is required</p>
            <p className="mt-2 text-sm text-slate-600">
              The coding test runs in full screen. Leaving full screen or switching to other tabs / apps is recorded for
              the interviewer.
            </p>
            <button
              data-testid="fullscreen-back"
              className="mt-5 rounded-xl bg-indigo-600 px-5 py-2.5 font-semibold text-white"
              onClick={() => enterFullscreen()}
            >
              Back to full screen
            </button>
          </div>
        </div>
      )}
      {guard.warning && (
        <div className="fixed inset-0 z-[61] flex items-center justify-center bg-black/50 p-4" data-testid="guard-warning">
          <div className="max-w-sm rounded-2xl border-2 border-rose-400 bg-white p-6 shadow-2xl">
            <p className="font-bold text-rose-700">⚠ {guard.warning.title}</p>
            <p className="mt-2 text-sm text-slate-700">{guard.warning.text}</p>
            {!guard.warning.final && (
              <div className="mt-4 text-right">
                <button className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white" onClick={guard.clearWarning}>
                  Back to the test
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {confirmFinish && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="max-w-sm rounded-2xl bg-white p-6 shadow-2xl">
            <p className="font-semibold text-slate-900">Finish the coding round?</p>
            <p className="mt-2 text-sm text-slate-600">
              Problems you changed but did not submit are submitted now. You cannot come back.
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button className="rounded-lg border border-slate-300 px-4 py-2 text-sm" onClick={() => setConfirmFinish(false)}>
                Keep coding
              </button>
              <button data-testid="coding-finish-yes" className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white" onClick={() => finish("candidate")}>
                Yes, finish
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(320px,2fr)_3fr] p-4">
        {/* problem */}
        <section
          className={`rounded-2xl border border-slate-200 bg-white p-4 overflow-auto max-h-[calc(100vh-110px)] ${view.block_copy_question ? "select-none" : ""}`}
          data-testid="coding-problem"
          onCopy={guard.onCopyQuestion}
          onCut={guard.onCopyQuestion}
          onContextMenu={view.block_copy_question ? (e) => e.preventDefault() : undefined}
          onDragStart={view.block_copy_question ? (e) => e.preventDefault() : undefined}
        >
          {questions.length > 1 && (
            <div className="mb-3 flex flex-wrap gap-2">
              {questions.map((item, i) => {
                const v = item.last_submission?.verdict;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      setActive(i);
                      setError("");
                    }}
                    className={`rounded-lg px-3 py-1 text-sm font-semibold ${i === active ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-700"}`}
                  >
                    {i + 1}. {item.title.slice(0, 24)}
                    {v === "accepted" ? " ✓" : v ? " •" : ""}
                  </button>
                );
              })}
            </div>
          )}
          {q && (
            <>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-bold text-slate-900" data-testid="coding-title">{q.title}</h2>
                <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-semibold capitalize text-slate-600">{q.difficulty}</span>
              </div>
              <div className="mt-3 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">{q.description}</div>
              <p className="mt-3 text-xs text-slate-500">
                Read the input from standard input (stdin) and print the answer to standard output. Time limit {q.time_limit}s per test.
              </p>
              <h3 className="mt-5 mb-2 text-sm font-bold text-slate-800">Examples</h3>
              <SampleTests samples={q.samples} hiddenCount={q.hidden_count} />
              {q.last_submission && (
                <p className="mt-4 rounded-lg bg-slate-50 p-2 text-xs text-slate-600">
                  Last submit: {VERDICT_TEXT[q.last_submission.verdict] || q.last_submission.verdict}
                  {q.last_submission.total ? ` - ${q.last_submission.passed}/${q.last_submission.total} tests` : ""}
                </p>
              )}
            </>
          )}
        </section>

        {/* editor */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <LanguageSelector
              languages={view.languages}
              value={lang}
              disabled={!!busy}
              onChange={(l) => setLangs((old) => ({ ...old, [q.id]: l }))}
            />
            <div className="flex flex-wrap gap-2">
              {view.custom_input && (
                <button
                  className={`rounded-lg border px-3 py-1.5 text-sm font-semibold ${showCustom ? "border-indigo-500 text-indigo-700" : "border-slate-300 text-slate-700"}`}
                  onClick={() => setShowCustom((v) => !v)}
                >
                  My input
                </button>
              )}
              <button
                data-testid="coding-run"
                className="rounded-lg bg-slate-800 px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                disabled={!!busy || finishing}
                onClick={() => run(showCustom ? "custom" : "samples")}
              >
                {showCustom ? "Run with my input" : "Run examples"}
              </button>
              <button
                data-testid="coding-submit"
                className="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm font-semibold text-white disabled:opacity-50"
                disabled={!!busy || finishing}
                onClick={submit}
              >
                Submit
              </button>
            </div>
          </div>
          {q && (
            <CodeEditor
              key={`${q.id}`}
              value={code}
              language={monacoLang}
              onChange={setCode}
              onPaste={onPaste}
              blockExternalPaste={Boolean(view.block_paste)}
              onBlockedPaste={guard.onBlockedPaste}
              readOnly={finishing}
              height="min(58vh, 520px)"
            />
          )}
          {showCustom && (
            <textarea
              data-testid="custom-input"
              className="w-full rounded-xl border border-slate-300 bg-white p-3 font-mono text-sm"
              rows={3}
              placeholder="Your own input (stdin)"
              value={customInput}
              onChange={(e) => setCustomInput(e.target.value)}
            />
          )}
          <CodeOutput busy={busy} error={error} result={result} />
        </section>
      </div>
    </Shell>
  );
}

function Shell({ children, topRight }) {
  return (
    <div className="min-h-screen bg-[#f5f7fa] text-slate-900" data-testid="coding-round">
      <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-2">
        <p className="font-bold text-slate-800">
          CodePad <span className="font-normal text-slate-500">- coding round</span>
        </p>
        {topRight}
      </header>
      {children}
    </div>
  );
}
