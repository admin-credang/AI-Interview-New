// v125: shared pipeline pieces - dialogs (move, schedule, feedback, AI interview, offer) and the
// per-application panel used on the candidate profile.
import AptitudeResult from "./AptitudeResult";
import LiveRound from "./LiveRound";
import { createPortal } from "react-dom";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { IconX } from "../dashboard/icons";
import { ErrorBox, fmtDateTime, inputCls, money } from "./common";
import { errorText } from "../../services/companyService";
import {
  OFFER_LABEL, RECOMMENDATIONS, SCHEDULE_KINDS, SCHEDULE_MODES, aiInboxService, assignmentService, feedbackService, isoToLocal,
  fileToBase64, localToIso, messageService, offerService, onboardingService, pipelineService, roundService, scheduleService,
} from "../../services/recruitFlowService";

export function Modal({ title, onClose, children, wide = false }) {
  useEffect(() => {
    const k = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  // on <body>: a page animation (transform) would otherwise clip a fixed layer
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-navy-950/40 p-4 sm:p-8" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={title} className={`ui-card w-full ${wide ? "max-w-3xl" : "max-w-lg"} p-6`}>
        <div className="mb-4 flex items-center gap-3">
          <h2 className="text-lg font-bold text-navy-900">{title}</h2>
          <button data-plain type="button" aria-label="Close" onClick={onClose} className="ml-auto rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><IconX className="h-5 w-5" /></button>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

const Lbl = ({ htmlFor, children }) => <label htmlFor={htmlFor} className="mb-1 block text-xs font-semibold text-slate-600">{children}</label>;
const Btns = ({ onClose, busy, label = "Save", disabled }) => (
  <div className="mt-5 flex justify-end gap-2">
    <button data-plain type="button" className="ui-btn-ghost" onClick={onClose}>Cancel</button>
    <button type="submit" className="ui-btn" disabled={busy || disabled}>{busy ? "Working…" : label}</button>
  </div>
);

export const STAGE_TONE = {
  slate: "bg-slate-400", sky: "bg-sky-500", violet: "bg-violet-500", indigo: "bg-indigo-500", amber: "bg-amber-500",
  emerald: "bg-emerald-500", green: "bg-green-600", rose: "bg-rose-500", brand: "bg-brand-600",
};

// ------------------------------------------------------------------ move
export function MoveDialog({ app, name, stages, toStage, onClose, onDone }) {
  const target = stages.find((s) => s.key === toStage);
  const [note, setNote] = useState("");
  const [tell, setTell] = useState(target?.kind === "rejected" ? false : !!target?.automation?.notify_candidate);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try { await pipelineService.move(app, { to_stage: toStage, note: note.trim() || null, notify_candidate: tell }); onDone(); }
    catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Move ${name} to ${target?.name || toStage}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        {target?.kind === "rejected" && <p className="rounded-xl bg-rose-50 p-3 text-sm text-rose-700">This rejects the candidate for this job. It is saved in the history.</p>}
        {target?.automation?.action && target.automation.action !== "none" && target.kind !== "rejected" && (
          <p className="rounded-xl bg-brand-50 p-3 text-sm text-brand-800">Automation for this stage: <b>{target.automation.action.replaceAll("_", " ")}</b>{target.automation.require_approval !== false && target.automation.action === "send_ai_interview" ? " (waits for your approval in AI Inbox)" : ""}.</p>
        )}
        <div><Lbl htmlFor="mv-note">Note (optional)</Lbl><textarea id="mv-note" rows={3} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why are you moving this candidate?" /></div>
        <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={tell} onChange={(e) => setTell(e.target.checked)} /> E-mail the candidate about this</label>
        <Btns onClose={onClose} busy={busy} label="Move" />
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ schedule
export function ScheduleDialog({ app, name, defaultKind = "technical", suggestionId, existing, onClose, onDone }) {
  const [f, setF] = useState(existing ? {
    kind: existing.kind, mode: existing.mode, title: existing.title, start: isoToLocal(existing.start_at), duration: existing.duration_min,
    link: existing.meeting_link || "", location: existing.location || "", interviewers: (existing.interviewers || []).join(", "), notes: existing.notes || "",
  } : { kind: defaultKind, mode: "google_meet", title: "", start: "", duration: 45, link: "", location: "", interviewers: "", notes: "" });
  const [mail, setMail] = useState(true);
  const [guard, setGuard] = useState(null); // null = the usual choice: on for technical rounds
  const video = ["google_meet", "zoom", "teams"].includes(f.mode);
  const guarded = video && (guard ?? ["technical", "coding"].includes(f.kind));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    const interviewers = f.interviewers.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
    try {
      if (existing) {
        await scheduleService.update(existing.id, { start_at: localToIso(f.start), duration_min: Number(f.duration), meeting_link: f.link.trim() || null, location: f.location.trim() || null, interviewers, notes: f.notes, send_email: mail });
      } else {
        await scheduleService.create({ live_guard: guarded, application_id: app, kind: f.kind, mode: f.mode, title: f.title.trim() || null, start_at: localToIso(f.start), duration_min: Number(f.duration), meeting_link: f.link.trim() || null, location: f.location.trim() || null, interviewers, notes: f.notes.trim() || null, send_email: mail, suggestion_id: suggestionId || null });
      }
      onDone();
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={existing ? `Reschedule: ${existing.title}` : `Schedule an interview with ${name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        {!existing && (
          <div className="grid gap-3 sm:grid-cols-2">
            <div><Lbl htmlFor="sc-kind">Round</Lbl><select id="sc-kind" className={inputCls} value={f.kind} onChange={set("kind")}>{SCHEDULE_KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
            <div><Lbl htmlFor="sc-mode">How</Lbl><select id="sc-mode" className={inputCls} value={f.mode} onChange={set("mode")}>{SCHEDULE_MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
          </div>
        )}
        {!existing && <div><Lbl htmlFor="sc-title">Title (optional)</Lbl><input id="sc-title" className={inputCls} value={f.title} onChange={set("title")} placeholder="Technical interview - AI/ML Engineer" /></div>}
        <div className="grid gap-3 sm:grid-cols-2">
          <div><Lbl htmlFor="sc-start">Date and time</Lbl><input id="sc-start" required type="datetime-local" className={inputCls} value={f.start} onChange={set("start")} /></div>
          <div><Lbl htmlFor="sc-dur">Duration</Lbl><select id="sc-dur" className={inputCls} value={f.duration} onChange={set("duration")}>{[30, 45, 60, 90, 120].map((m) => <option key={m} value={m}>{m} minutes</option>)}</select></div>
        </div>
        {f.mode !== "in_person" && f.mode !== "phone" && (
          <div><Lbl htmlFor="sc-link">Meeting link {f.mode === "google_meet" ? "(leave empty to create a Google Meet automatically)" : ""}</Lbl>
            <input id="sc-link" className={inputCls} value={f.link} onChange={set("link")} placeholder="https://" /></div>
        )}
        {(f.mode === "in_person" || f.mode === "phone") && (
          <div><Lbl htmlFor="sc-loc">{f.mode === "phone" ? "Phone / instructions" : "Location"}</Lbl><input id="sc-loc" className={inputCls} value={f.location} onChange={set("location")} required={f.mode === "in_person"} /></div>
        )}
        <div><Lbl htmlFor="sc-int">Interviewers' e-mails</Lbl><input id="sc-int" className={inputCls} value={f.interviewers} onChange={set("interviewers")} placeholder="anil@company.com, priya@company.com" /></div>
        <div><Lbl htmlFor="sc-notes">Notes for the candidate</Lbl><textarea id="sc-notes" rows={2} className={inputCls} value={f.notes} onChange={set("notes")} /></div>
        {!existing && video && (
          <label className="flex items-start gap-2 text-sm text-slate-700"><input type="checkbox" className="mt-1" checked={guarded} onChange={(e) => setGuard(e.target.checked)} />
            <span>Use Live Interview Guard<span className="block text-xs text-slate-500">Watches eyes, hands and screen, records the interview, saves a report, and lets you send a CodePad test. The invitation tells the candidate.</span></span></label>
        )}
        <label className="flex items-center gap-2 text-sm text-slate-700"><input type="checkbox" checked={mail} onChange={(e) => setMail(e.target.checked)} /> E-mail the invite (with a calendar file) to the candidate and interviewers</label>
        <Btns onClose={onClose} busy={busy} label={existing ? "Save" : "Schedule"} />
      </form>
    </Modal>
  );
}

export function FeedbackDialog({ schedule, onClose, onDone }) {
  const [f, setF] = useState({ rating: 4, recommendation: "yes", feedback: "", outcome: "completed" });
  const [hints, setHints] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try {
      const h = hints.split("\n").map((x) => x.trim()).filter(Boolean);
      await scheduleService.feedback(schedule.id, { ...f, rating: Number(f.rating) });
      if (h.length && f.outcome === "completed") await feedbackService.create({ application_id: schedule.application_id, schedule_id: schedule.id, hints: h });
      onDone();
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Feedback: ${schedule.title}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <div className="flex gap-4 text-sm">
          {[["completed", "Interview happened"], ["no_show", "Candidate didn't join"]].map(([k, l]) => (
            <label key={k} className="flex items-center gap-2"><input type="radio" name="outcome" checked={f.outcome === k} onChange={() => setF({ ...f, outcome: k })} />{l}</label>
          ))}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div><Lbl htmlFor="fb-r">Rating</Lbl><select id="fb-r" className={inputCls} value={f.rating} onChange={(e) => setF({ ...f, rating: e.target.value })}>{[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n} / 5</option>)}</select></div>
          <div><Lbl htmlFor="fb-rec">Recommendation</Lbl><select id="fb-rec" className={inputCls} value={f.recommendation} onChange={(e) => setF({ ...f, recommendation: e.target.value })}>{RECOMMENDATIONS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
        </div>
        <div><Lbl htmlFor="fb-t">Notes</Lbl><textarea id="fb-t" rows={4} className={inputCls} value={f.feedback} onChange={(e) => setF({ ...f, feedback: e.target.value })} placeholder="Strengths, concerns, topics covered" /></div>
        <div><Lbl htmlFor="fb-h">Short hints for AI feedback (optional, one per line, up to 8)</Lbl><textarea id="fb-h" rows={3} className={inputCls} value={hints} onChange={(e) => setHints(e.target.value)} placeholder={"Strong SQL joins\nWeak on system design\nClear communication"} /></div>
        <p className="text-xs text-slate-500">Notes stay private to the hiring team. Hints become structured feedback (strengths, weaknesses, study topics, next-round tips) that you can choose to share with the candidate.</p>
        <Btns onClose={onClose} busy={busy} label="Save feedback" />
      </form>
    </Modal>
  );
}

export function AIInterviewDialog({ app, name, suggestionId, defaultInterview, onClose, onDone }) {
  const [list, setList] = useState(null);
  const [iv, setIv] = useState(defaultInterview || "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { aiInboxService.aiInterviews().then(setList).catch((x) => { setList([]); setErr(errorText(x)); }); }, []);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try {
      if (suggestionId) await aiInboxService.approve(suggestionId, { interview_id: iv });
      else await scheduleService.sendAI({ application_id: app, interview_id: iv });
      onDone();
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Send an AI interview to ${name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <p className="text-sm text-slate-600">Uses your existing AI interviews (same ID + face check, coding round, recording and report). The candidate gets the link by e-mail; the score comes back here when they finish. AI also asks questions from their resume when one is uploaded here.</p>
        <div><Lbl htmlFor="ai-iv">AI interview</Lbl>
          <select id="ai-iv" required className={inputCls} value={iv} onChange={(e) => setIv(e.target.value)}>
            <option value="">{list === null ? "Loading…" : list.length ? "Choose…" : "No AI interviews yet - create one first"}</option>
            {(list || []).map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
          </select></div>
        <Btns onClose={onClose} busy={busy} label="Send invitation" disabled={!iv} />
      </form>
    </Modal>
  );
}

// ------------------------------------------------------------------ offer
export function OfferDialog({ app, name, jobTitle, suggestionId, existing, onClose, onDone }) {
  const [f, setF] = useState(existing ? {
    salary: existing.salary ?? "", currency: existing.currency, joining: isoToLocal(existing.joining_date).slice(0, 10),
    expires: isoToLocal(existing.expires_at).slice(0, 10), location: existing.location || "", letter: existing.letter,
  } : { salary: "", currency: "INR", joining: "", expires: "", location: "", letter: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const day = (v, end) => (v ? new Date(`${v}T${end ? "23:59" : "09:00"}`).toISOString() : null);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    const body = { salary: f.salary === "" ? null : Number(f.salary), currency: f.currency, joining_date: day(f.joining), expires_at: day(f.expires, true), location: f.location.trim() || null, letter: f.letter.trim() || null };
    try {
      if (existing) await offerService.update(existing.id, body);
      else await offerService.create({ ...body, application_id: app, suggestion_id: suggestionId || null });
      onDone();
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={existing ? "Edit offer" : `Offer for ${name}${jobTitle ? ` · ${jobTitle}` : ""}`} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <div className="grid gap-3 sm:grid-cols-4">
          <div className="sm:col-span-2"><Lbl htmlFor="of-s">Annual salary</Lbl><input id="of-s" type="number" min="0" className={inputCls} value={f.salary} onChange={set("salary")} placeholder="1200000" /></div>
          <div><Lbl htmlFor="of-c">Currency</Lbl><select id="of-c" className={inputCls} value={f.currency} onChange={set("currency")}>{["INR", "USD", "EUR", "GBP", "AED", "SGD"].map((c) => <option key={c}>{c}</option>)}</select></div>
          <div><Lbl htmlFor="of-l">Location</Lbl><input id="of-l" className={inputCls} value={f.location} onChange={set("location")} /></div>
          <div className="sm:col-span-2"><Lbl htmlFor="of-j">Joining date</Lbl><input id="of-j" type="date" className={inputCls} value={f.joining} onChange={set("joining")} /></div>
          <div className="sm:col-span-2"><Lbl htmlFor="of-e">Respond by</Lbl><input id="of-e" type="date" className={inputCls} value={f.expires} onChange={set("expires")} /></div>
        </div>
        <div><Lbl htmlFor="of-letter">Offer letter {existing ? "" : "(leave empty to use the standard letter)"}</Lbl><textarea id="of-letter" rows={existing ? 10 : 4} className={inputCls} value={f.letter} onChange={set("letter")} /></div>
        <p className="text-xs text-slate-500">Offers always need a company owner's approval before they can be sent. Editing an approved offer sends it back for approval.</p>
        <Btns onClose={onClose} busy={busy} label={existing ? "Save" : "Submit for approval"} />
      </form>
    </Modal>
  );
}

// Candidates answer by e-mail or phone; the hiring team records it.
export function OfferReplyDialog({ offer, name, onClose, onDone }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async (decision) => {
    setBusy(true); setErr("");
    try { onDone(await offerService.reply(offer.id, { decision, note: note.trim() || null })); } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`What did ${name} say?`} onClose={onClose}>
      <div className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <p className="text-sm text-slate-600">Accepted moves them to Onboarding and e-mails them the welcome note with the list of documents to send.</p>
        <div><Lbl htmlFor="or-n">Note (optional)</Lbl><textarea id="or-n" rows={3} maxLength={1000} className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Accepted by e-mail on 23 Dec, can join on 2 Jan" /></div>
        <div className="flex justify-end gap-2">
          <button data-plain type="button" className="ui-btn-ghost text-rose-600" disabled={busy} onClick={() => send("decline")}>Declined</button>
          <button type="button" className="ui-btn" disabled={busy} onClick={() => send("accept")}>{busy ? "Saving…" : "Accepted"}</button>
        </div>
      </div>
    </Modal>
  );
}

// Add a file and / or text the candidate sent. `save` gets { filename, content_base64, text, response, link }.
export function CollectDialog({ title, hint, textLabel, withFile = true, withLink = false, textRequired = false, maxMb = 5, save, onClose, onDone }) {
  const [file, setFile] = useState(null);
  const [text, setText] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault();
    if (file && file.size > maxMb * 1024 * 1024) { setErr(`Files can be up to ${maxMb} MB.`); return; }
    setBusy(true); setErr("");
    try {
      const t = text.trim() || null;
      const body = withLink ? { text: t, link: link.trim() || null } : { response: t };
      if (file) Object.assign(body, { filename: file.name, content_base64: await fileToBase64(file) });
      onDone(await save(body));
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        {withFile && <div><Lbl htmlFor="cl-f">File</Lbl><input id="cl-f" type="file" className="text-sm" onChange={(e) => setFile(e.target.files?.[0] || null)} />{hint && <p className="mt-1 text-xs text-slate-500">{hint}</p>}</div>}
        {withLink && <div><Lbl htmlFor="cl-l">Link</Lbl><input id="cl-l" type="url" className={inputCls} value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" /></div>}
        <div><Lbl htmlFor="cl-t">{textLabel}</Lbl><textarea id="cl-t" rows={3} required={textRequired} className={inputCls} value={text} onChange={(e) => setText(e.target.value)} /></div>
        <Btns onClose={onClose} busy={busy} label="Save" disabled={!file && !text.trim() && !link.trim()} />
      </form>
    </Modal>
  );
}

export function OfferPill({ status }) {
  const tone = { accepted: "bg-emerald-50 text-emerald-700 ring-emerald-100", sent: "bg-brand-50 text-brand-700 ring-brand-100", approved: "bg-sky-50 text-sky-700 ring-sky-100", pending_approval: "bg-amber-50 text-amber-700 ring-amber-100", declined: "bg-rose-50 text-rose-700 ring-rose-100" }[status] || "bg-slate-100 text-slate-600 ring-slate-200";
  return <span className={`ui-pill ring-1 ${tone}`}>{OFFER_LABEL[status] || status}</span>;
}

export function ScheduleStatus({ s }) {
  const tone = { scheduled: "bg-brand-50 text-brand-700", invited: "bg-violet-50 text-violet-700", in_progress: "bg-amber-50 text-amber-700", completed: "bg-emerald-50 text-emerald-700", cancelled: "bg-slate-100 text-slate-500", no_show: "bg-rose-50 text-rose-700" }[s.status] || "bg-slate-100";
  return <span className={`ui-pill ${tone}`}>{s.status.replace("_", " ")}{s.ai_score != null ? ` · ${s.ai_score}%` : ""}</span>;
}

// ------------------------------------------------------------------ candidate profile panel
export function ApplicationPipeline({ app, name, canEdit, isOwner, onChanged }) {
  const [stages, setStages] = useState([]);
  const [hist, setHist] = useState(null);
  const [sched, setSched] = useState([]);
  const [offers, setOffers] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [assign, setAssign] = useState([]);
  const [fbs, setFbs] = useState([]);
  const [dlg, setDlg] = useState(null);
  const [err, setErr] = useState("");
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    Promise.all([roundService.stages(app.id), pipelineService.history(app.id), scheduleService.list({ application_id: app.id }),
      offerService.list({ application_id: app.id }), onboardingService.tasks(app.id), assignmentService.list({ application_id: app.id }),
      feedbackService.list(app.id)])
      .then(([st, h, s, o, t, as, fb]) => { if (alive) { setStages(st.stages); setHist(h); setSched(s); setOffers(o); setTasks(t); setAssign(as); setFbs(fb); } })
      .catch((x) => alive && setErr(errorText(x)));
    return () => { alive = false; };
  }, [app.id, app.job_id, tick, app.current_stage]);
  const done = () => { setDlg(null); setTick((t) => t + 1); onChanged?.(); };
  const act = async (fn) => { try { await fn(); done(); } catch (x) { setErr(errorText(x)); } };
  const cur = stages.find((s) => s.key === app.current_stage);
  const order = stages.filter((s) => s.kind !== "rejected");
  const idx = order.findIndex((s) => s.key === app.current_stage);
  const openOffer = offers.find((o) => ["pending_approval", "approved", "sent", "accepted"].includes(o.status));

  return (
    <div className="mt-3 space-y-3 border-t border-slate-100 pt-3">
      <ErrorBox>{err}</ErrorBox>
      <ol className="flex flex-wrap items-center gap-1" aria-label="Pipeline">
        {order.map((s, i) => (
          <li key={s.key} className={`rounded-full px-2.5 py-1 text-xs font-medium ${s.key === app.current_stage ? "bg-brand-600 text-white" : i < idx ? "bg-brand-50 text-brand-700" : "bg-slate-100 text-slate-500"}`} title={s.extra ? "Added just for this candidate" : undefined}>
            {s.name}{s.extra && <span className="ml-1 opacity-70">★</span>}
            {s.extra && canEdit && s.key !== app.current_stage && <button data-plain type="button" aria-label={`Remove ${s.name}`} className="ml-1 font-bold opacity-60 hover:opacity-100" onClick={() => window.confirm(`Remove "${s.name}" from this candidate's process?`) && act(() => roundService.remove(app.id, s.key))}>×</button>}
          </li>
        ))}
        {cur?.kind === "rejected" && <li className="rounded-full bg-rose-600 px-2.5 py-1 text-xs font-medium text-white">Rejected</li>}
      </ol>
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs font-semibold text-slate-500" htmlFor={`mv-${app.id}`}>Move to</label>
          <select id={`mv-${app.id}`} value="" onChange={(e) => e.target.value && setDlg({ t: "move", to: e.target.value })} className={`${inputCls} max-w-[200px]`}>
            <option value="">Choose stage…</option>
            {stages.filter((s) => s.key !== app.current_stage).map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
          </select>
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "schedule" })}>Schedule interview</button>
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "ai" })}>Send AI interview</button>
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "assign" })}>Send assignment</button>
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "round" })}>+ Round for this candidate</button>
          <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "hints" })}>Feedback from hints</button>
          {!openOffer && <button data-plain type="button" className="ui-btn-ghost" onClick={() => setDlg({ t: "offer" })}>Prepare offer</button>}
        </div>
      )}
      <AptitudeResult appId={app.id} name={name} canEdit={canEdit} refresh={`${tick}|${app.current_stage}`} onChanged={onChanged} />
      {sched.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-semibold text-slate-500">Interviews</p>
          <ul className="space-y-1.5">
            {sched.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
                <span className="font-medium text-navy-900">{s.title}</span><ScheduleStatus s={s} />
                <span className="text-xs text-slate-500">{s.start_at ? fmtDateTime(s.start_at) : "Link sent"}</span>
                {s.recommendation && <span className="text-xs text-slate-600">{s.rating}/5 · {s.recommendation.replace("_", " ")}</span>}
                <span className="ml-auto flex gap-2">
                  {s.session_id && <Link className="text-xs font-semibold text-brand-700" to={`/dashboard/candidates/${s.session_id}`}>AI report</Link>}
                  {s.meeting_link && ["scheduled", "invited"].includes(s.status) && <a className="text-xs font-semibold text-brand-700" href={s.meeting_link} target="_blank" rel="noreferrer">Link</a>}
                  {canEdit && s.status === "scheduled" && <>
                    <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => setDlg({ t: "feedback", s })}>Feedback</button>
                    {!s.live_guard_id && ["google_meet", "zoom", "teams"].includes(s.mode) && <button data-plain type="button" className="text-xs font-semibold text-teal-700" onClick={() => window.confirm("Switch on Live Guard? The candidate gets the check page link by e-mail.") && act(() => scheduleService.addLiveGuard(s.id))}>Add Live Guard</button>}
                    <button data-plain type="button" className="text-xs font-semibold text-slate-600" onClick={() => setDlg({ t: "schedule", s })}>Reschedule</button>
                    <button data-plain type="button" className="text-xs font-semibold text-rose-600" onClick={() => window.confirm("Cancel this interview? The candidate is told by e-mail.") && act(() => scheduleService.cancel(s.id, { notify_candidate: true }))}>Cancel</button>
                  </>}
                </span>
                {canEdit && s.live_guard_id && <LiveRound s={s} name={name} Modal={Modal} />}
              </li>
            ))}
          </ul>
        </div>
      )}
      {assign.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-semibold text-slate-500">Assignments</p>
          <ul className="space-y-1.5">
            {assign.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
                <span className="font-medium text-navy-900">{t.title}</span>
                <span className={`ui-pill ${t.status === "reviewed" ? "bg-emerald-50 text-emerald-700" : t.status === "submitted" ? "bg-amber-50 text-amber-700" : "bg-slate-100 text-slate-600"}`}>{t.status}{t.score != null ? ` · ${t.score}/100` : ""}</span>
                <span className="text-xs text-slate-500">due {fmtDateTime(t.due_at)}</span>
                <span className="ml-auto flex gap-2">
                  {canEdit && ["submitted", "reviewed"].includes(t.status) && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => setDlg({ t: "review", task: t })}>{t.status === "reviewed" ? "Re-review" : "Review"}</button>}
                  {canEdit && ["sent", "submitted"].includes(t.status) && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => setDlg({ t: "work", task: t })}>{t.status === "sent" ? "Add their work" : "Replace work"}</button>}
                  {canEdit && t.status === "sent" && <button data-plain type="button" className="text-xs font-semibold text-rose-600" onClick={() => window.confirm("Cancel this assignment?") && act(() => assignmentService.cancel(t.id))}>Cancel</button>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {fbs.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-semibold text-slate-500">Structured feedback</p>
          {fbs.map((f) => (
            <details key={f.id} className="mb-1.5 rounded-lg bg-slate-50 px-3 py-2">
              <summary className="cursor-pointer text-sm"><b className="text-navy-900">{f.round_name}</b> <span className="text-xs text-slate-500">· {f.hints.length} hint(s) · {f.shared_at ? `shared ${fmtDateTime(f.shared_at)}` : "not shared"}</span></summary>
              <div className="mt-2"><FeedbackSections fb={f.feedback} /></div>
              {canEdit && !f.shared_at && <button type="button" className="ui-btn mt-3" onClick={() => window.confirm(`E-mail this feedback to ${name}?`) && act(() => feedbackService.share(f.id))}>Share with candidate</button>}
            </details>
          ))}
        </div>
      )}
      {offers.length > 0 && (
        <div>
          <p className="mb-1 text-xs font-semibold text-slate-500">Offers</p>
          {offers.map((o) => (
            <div key={o.id} className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
              <OfferPill status={o.status} /><span>{o.salary ? money(o.salary, o.currency) : "Salary not set"}</span>
              {o.joining_date && <span className="text-xs text-slate-500">joins {fmtDateTime(o.joining_date).split(",")[0]}</span>}
              <span className="ml-auto flex gap-2">
                {canEdit && ["pending_approval", "approved"].includes(o.status) && <button data-plain type="button" className="text-xs font-semibold text-slate-600" onClick={() => setDlg({ t: "offer", o })}>Edit</button>}
                {isOwner && o.status === "pending_approval" && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => act(() => offerService.approve(o.id))}>Approve</button>}
                {canEdit && o.status === "approved" && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => window.confirm(`Send the offer to ${name}?`) && act(() => offerService.send(o.id))}>Send</button>}
                {canEdit && ["sent", "expired"].includes(o.status) && <button data-plain type="button" className="text-xs font-semibold text-brand-700" onClick={() => setDlg({ t: "reply", o })}>Record reply</button>}
                {canEdit && ["pending_approval", "approved", "sent"].includes(o.status) && <button data-plain type="button" className="text-xs font-semibold text-rose-600" onClick={() => window.confirm("Withdraw this offer?") && act(() => offerService.withdraw(o.id))}>Withdraw</button>}
              </span>
            </div>
          ))}
        </div>
      )}
      {tasks.length > 0 && (
        <p className="text-sm text-slate-600">Onboarding: {tasks.filter((t) => t.status === "approved").length}/{tasks.length} approved · <Link className="font-semibold text-brand-700" to={`/dashboard/onboarding?app=${app.id}`}>Open checklist</Link></p>
      )}
      {hist?.moves?.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-xs font-semibold text-slate-500">Stage history ({hist.moves.length})</summary>
          <ol className="mt-2 space-y-1 border-l border-slate-200 pl-3">
            {hist.moves.slice().reverse().map((m, i) => (
              <li key={i} className="text-xs text-slate-600"><b className="text-navy-900">{m.to_name}</b>{m.from_name ? ` (from ${m.from_name})` : ""} · {fmtDateTime(m.at)} · {m.actor || (m.actor_kind === "candidate" ? "candidate" : m.actor_kind)}{m.note ? ` · "${m.note}"` : ""}</li>
            ))}
          </ol>
        </details>
      )}
      {dlg?.t === "move" && <MoveDialog app={app.id} name={name} stages={stages} toStage={dlg.to} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "schedule" && <ScheduleDialog app={app.id} name={name} existing={dlg.s} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "feedback" && <FeedbackDialog schedule={dlg.s} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "ai" && <AIInterviewDialog app={app.id} name={name} defaultInterview={stages.find((s) => s.kind === "ai_interview")?.automation?.interview_id} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "assign" && <AssignmentDialog app={app} name={name} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "reply" && <OfferReplyDialog offer={dlg.o} name={name} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "work" && <CollectDialog title={`Add the work: ${dlg.task.title}`} hint="PDF, Word, ZIP, image, text or code file, up to 10 MB, or a link." maxMb={10} withLink textLabel="Note (optional)" save={(b) => assignmentService.submission(dlg.task.id, b)} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "review" && <ReviewAssignmentDialog task={dlg.task} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "round" && <AddRoundDialog app={app} name={name} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "hints" && <HintsDialog app={app} onClose={() => setDlg(null)} onDone={done} />}
      {dlg?.t === "offer" && <OfferDialog app={app.id} name={name} jobTitle={app.job_title} existing={dlg.o} onClose={() => setDlg(null)} onDone={done} />}
    </div>
  );
}

// ------------------------------------------------------------------ v127 dialogs
export function AddRoundDialog({ app, name, onClose, onDone }) {
  const [f, setF] = useState({ name: "", kind: "interview" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try {
      await roundService.add(app.id, { name: f.name.trim(), kind: f.kind, automation: f.kind === "assignment" ? { action: "send_assignment" } : f.kind === "interview" ? { action: "schedule_interview" } : {} });
      onDone();
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Add a round for ${name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <p className="text-sm text-slate-600">Only this candidate gets this round. It comes right after their current stage; the job's pipeline doesn't change.</p>
        <div><Lbl htmlFor="ar-n">Round name</Lbl><input id="ar-n" required maxLength={60} className={inputCls} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Founder chat" /></div>
        <div><Lbl htmlFor="ar-k">How it's run</Lbl>
          <select id="ar-k" className={inputCls} value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>
            <option value="interview">Human interview</option><option value="assignment">Take-home assignment</option>
            <option value="ai_interview">AI interview</option><option value="other">Other</option>
          </select></div>
        <Btns onClose={onClose} busy={busy} label="Add round" />
      </form>
    </Modal>
  );
}

export function AssignmentDialog({ app, name, onClose, onDone, suggestionId }) {
  const due0 = new Date(Date.now() + 3 * 86400e3);
  const [f, setF] = useState({ title: "", brief: "", due: isoToLocal(due0.toISOString()).slice(0, 10) });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try {
      await assignmentService.create({ application_id: app.id, title: f.title.trim() || null, brief: f.brief.trim() || null, due_at: new Date(`${f.due}T23:59`).toISOString(), suggestion_id: suggestionId || null });
      onDone();
    } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Send a take-home assignment to ${name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <div><Lbl htmlFor="as-t">Title (optional)</Lbl><input id="as-t" className={inputCls} value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder={`Take-home - ${app.job_title || ""}`} /></div>
        <div><Lbl htmlFor="as-b">Brief (empty = the stage's brief)</Lbl><textarea id="as-b" rows={5} className={inputCls} value={f.brief} onChange={(e) => setF({ ...f, brief: e.target.value })} placeholder="What to build, how to submit, what you'll look at" /></div>
        <div><Lbl htmlFor="as-d">Due date</Lbl><input id="as-d" type="date" required className={inputCls} value={f.due} onChange={(e) => setF({ ...f, due: e.target.value })} /></div>
        <p className="text-xs text-slate-500">The candidate gets the brief by e-mail and replies with a file or a link. Add it here when it arrives.</p>
        <Btns onClose={onClose} busy={busy} label="Send" />
      </form>
    </Modal>
  );
}

export function ReviewAssignmentDialog({ task, onClose, onDone }) {
  const [f, setF] = useState({ score: 70, note: "", hints: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try { await assignmentService.review(task.id, { score: Number(f.score), note: f.note, hints: f.hints.split("\n").map((x) => x.trim()).filter(Boolean) }); onDone(); }
    catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Review: ${task.title}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <div className="rounded-xl bg-slate-50 p-3 text-sm text-slate-700">
          {task.submission_link && <p>Link: <a className="font-semibold text-brand-700" href={task.submission_link} target="_blank" rel="noreferrer">{task.submission_link}</a></p>}
          {task.file_name && <p>File: <button data-plain type="button" className="font-semibold text-brand-700" onClick={() => assignmentService.download(task).catch((x) => setErr(errorText(x)))}>{task.file_name}</button></p>}
          {task.submission_text && <p className="mt-1 whitespace-pre-wrap">{task.submission_text}</p>}
          <p className="mt-1 text-xs text-slate-500">Submitted {fmtDateTime(task.submitted_at)}{task.due_at && new Date(task.submitted_at) > new Date(task.due_at) ? " (after the due date)" : ""}</p>
        </div>
        <div><Lbl htmlFor="rv-s">Score (0-100)</Lbl><input id="rv-s" type="number" min="0" max="100" required className={inputCls} value={f.score} onChange={(e) => setF({ ...f, score: e.target.value })} /></div>
        <div><Lbl htmlFor="rv-n">Review notes (private)</Lbl><textarea id="rv-n" rows={3} className={inputCls} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></div>
        <div><Lbl htmlFor="rv-h">Hints for AI feedback (optional, one per line)</Lbl><textarea id="rv-h" rows={3} className={inputCls} value={f.hints} onChange={(e) => setF({ ...f, hints: e.target.value })} placeholder={"Clean API design\nWeak test coverage"} /></div>
        <p className="text-xs text-slate-500">At or above the stage's pass mark, AI Inbox suggests the next round (Autopilot moves them). Below it, you decide.</p>
        <Btns onClose={onClose} busy={busy} label="Save review" />
      </form>
    </Modal>
  );
}

export function HintsDialog({ app, onClose, onDone }) {
  const [hints, setHints] = useState("");
  const [round, setRound] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try { await feedbackService.create({ application_id: app.id, round_name: round.trim() || null, hints: hints.split("\n").map((x) => x.trim()).filter(Boolean) }); onDone(); }
    catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title="Generate feedback from hints" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <div><Lbl htmlFor="hd-r">Round (empty = current stage)</Lbl><input id="hd-r" className={inputCls} value={round} onChange={(e) => setRound(e.target.value)} /></div>
        <div><Lbl htmlFor="hd-h">Interviewer hints (one per line, up to 8)</Lbl><textarea id="hd-h" rows={5} required className={inputCls} value={hints} onChange={(e) => setHints(e.target.value)} placeholder={"Good React hooks knowledge\nNeeds improvement in testing\nStruggled with SQL joins"} /></div>
        <Btns onClose={onClose} busy={busy} label="Generate" />
      </form>
    </Modal>
  );
}

const FB = [["strengths", "Strengths", "text-emerald-700", (x) => [x.point, x.detail]], ["weaknesses", "Weaknesses", "text-rose-700", (x) => [x.point, x.detail]],
  ["improvements", "Areas for improvement", "text-amber-700", (x) => [x.area, `${x.why_it_matters} How to practise: ${x.practice}`]],
  ["study_topics", "Study topics", "text-violet-700", (x) => [x.topic, x.reason]], ["next_round_tips", "Next round tips", "text-sky-700", (x) => [null, x.tip]]];
export function FeedbackSections({ fb }) {
  return (
    <div className="space-y-3">
      {FB.filter(([k]) => fb?.[k]?.length).map(([k, title, tone, fmt]) => (
        <div key={k}>
          <p className={`text-xs font-bold uppercase tracking-wide ${tone}`}>{title}</p>
          <ul className="mt-1 space-y-1 text-sm text-slate-700">
            {fb[k].map((x, i) => { const [h, t] = fmt(x); return <li key={i}>{h && <b className="text-navy-900">{h}: </b>}{t}</li>; })}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function MessageDialog({ candidate, onClose, onDone }) {
  const T = [["Custom", "", ""], ["Interview reminder", "Reminder about your interview", `Hi ${candidate.name.split(" ")[0]},\n\nA quick reminder about your upcoming interview. The time and link are in the invitation we e-mailed you.\n`],
    ["Documents", "Documents needed", `Hi ${candidate.name.split(" ")[0]},\n\nPlease send the pending documents as a reply to this e-mail.\n`],
    ["Status update", "Update on your application", `Hi ${candidate.name.split(" ")[0]},\n\nThanks for your patience. Your application is moving ahead and we'll share the next step soon.\n`]];
  const [f, setF] = useState({ subject: "", body: "", email: true });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setBusy(true);
    try { const r = await messageService.send(candidate.id, f); onDone(r); } catch (x) { setErr(errorText(x)); setBusy(false); }
  };
  return (
    <Modal title={`Message ${candidate.name}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorBox>{err}</ErrorBox>
        <div className="flex flex-wrap gap-1.5">{T.map(([l, s, b]) => <button data-plain key={l} type="button" className="rounded-full border border-brand-200 px-2.5 py-1 text-xs text-brand-700 hover:bg-brand-50" onClick={() => setF({ ...f, subject: s, body: b })}>{l}</button>)}</div>
        <div><Lbl htmlFor="mg-s">Subject</Lbl><input id="mg-s" required maxLength={200} className={inputCls} value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></div>
        <div><Lbl htmlFor="mg-b">Message</Lbl><textarea id="mg-b" required rows={6} className={inputCls} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></div>
        <Btns onClose={onClose} busy={busy} label="Send" />
      </form>
    </Modal>
  );
}
