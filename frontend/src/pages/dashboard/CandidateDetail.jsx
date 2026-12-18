import { useCallback, useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";

import api from "../../services/api";
import { takePrefetchedCandidate } from "../../services/prefetch";
import { confirmUiAction, playUiSound } from "../../services/uiSounds";
import {
  DecisionBadge,
  SkillBar,
  StatusBadge,
  fmtDuration,
  prettyReason,
  recommendation,
  scoreBar,
  scoreText,
} from "../../components/dashboard/hiring";
import { formatDate, useDashboard } from "../../context/DashboardContext";
import GazeReport from "../../components/dashboard/GazeReport";
import { IdentityBlock } from "../../components/dashboard/HumanAiReport";
import IntegrityReview from "../../components/dashboard/IntegrityReview";
import InterviewRecordingSection from "../../features/recording/InterviewRecordingSection";
import CodingReportSection from "../../components/dashboard/CodingReportSection";

const SKILL_LABELS = {
  relevance: "Relevance",
  accuracy: "Accuracy",
  technical_knowledge: "Technical knowledge",
  completeness: "Completeness",
  communication: "Communication",
};

const dateTime = (v) => (v ? new Date(v).toLocaleString() : "—");

function Card({ t, title, children, right }) {
  return (
    <section className={`rounded-2xl border ${t.card} p-6 md:p-8`}>
      <div className="flex items-center justify-between gap-4 mb-5">
        <h2 className="font-bold text-lg tracking-tight">{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

function Field({ label, children }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">{label}</p>
      <div className="text-sm font-semibold break-words">{children || "—"}</div>
    </div>
  );
}

/* v118: full answers transcribed later from the interview video */
function FullAnswersBar({ sessionId, transcript, onChange }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const status = transcript?.status;

  useEffect(() => {
    if (status !== "preparing") return undefined;
    const timer = setInterval(() => onChange?.(), 8000);
    return () => clearInterval(timer);
  }, [status, onChange]);

  const make = async () => {
    setBusy(true);
    setMsg("");
    try {
      await api.post(`/hiring/sessions/${sessionId}/full-transcript`);
      setMsg("Started - this takes about a minute for a 10-minute interview.");
      onChange?.();
    } catch (err) {
      setMsg(err?.response?.data?.detail || "Could not start.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/50 px-4 py-2 text-xs">
      <span className="text-indigo-900">
        {status === "ready"
          ? `Full answers from the interview video: ready (${Object.keys(transcript.by_question || {}).length} answers).`
          : status === "preparing"
            ? "Full answers from the interview video: preparing..."
            : status === "failed"
              ? `Full answers could not be made: ${transcript.note || "unknown error"}`
              : "The saved answers stop when the candidate pauses. Make the full answers from the interview video."}
        {msg ? <span className="ml-2 text-indigo-700">{msg}</span> : null}
      </span>
      <button
        data-testid="make-full-answers"
        className="rounded-lg bg-indigo-600 px-3 py-1 font-semibold text-white disabled:opacity-60"
        disabled={busy || status === "preparing"}
        onClick={make}
      >
        {status === "ready" || status === "failed" ? "Make again" : "Make full answers"}
      </button>
    </div>
  );
}

export default function CandidateDetail({ sessionId: propId, onClose, onSwitch, onChanged } = {}) {
  const params = useParams();
  const sessionId = propId || params.sessionId;
  const navigate = useNavigate();
  const location = useLocation();
  const { t, reloadHiring } = useDashboard();

  // back to the list the interviewer came from (same interview filter)
  const backTo = location.state?.back || "/dashboard/reports";

  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [sendEmail, setSendEmail] = useState(true);
  const [busy, setBusy] = useState("");
  const [feedback, setFeedback] = useState("");
  const [videoMsg, setVideoMsg] = useState("");
  const [openQ, setOpenQ] = useState(null);

  const load = useCallback(async () => {
    try {
      // first open: use the request that started when the row was hovered
      const res = await (takePrefetchedCandidate(sessionId) ||
        api.get(`/hiring/candidates/${sessionId}`));
      setData(res.data);
      setNote((prev) => prev || res.data.review?.note || "");
      setError("");
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not load this candidate.");
    }
  }, [sessionId]);

  useEffect(() => {
    load();
  }, [load]);

  const decide = async (decision) => {
    if (
      decision === "rejected" &&
      !confirmUiAction("Reject this candidate? They will receive a rejection email.")
    ) {
      return;
    }

    setBusy(decision);
    setFeedback("");

    try {
      const res = await api.post(`/hiring/candidates/${sessionId}/decision`, {
        decision,
        note,
        send_email: sendEmail,
      });

      const email = res.data.email;
      setFeedback(
        email === "queued"
          ? "Saved. The email to the candidate is being sent."
          : email === "already_sent"
          ? "Saved. The candidate was already emailed for this decision."
          : "Saved."
      );
      playUiSound("success-tap");

      await load();
      reloadHiring?.();
      onChanged?.();
    } catch (err) {
      setFeedback(err?.response?.data?.detail || "Could not save the decision.");
    } finally {
      setBusy("");
    }
  };

  // download the bullet-point PDF report (same file the interviewer is e-mailed)
  // v101: ONE report only (4 pages)
  const downloadPdf = async (full = false) => {
    setBusy(full ? "pdf-full" : "pdf");

    try {
      const res = await api.get(
        `/hiring/candidates/${sessionId}/report.pdf${full ? "?full=1" : ""}`,
        { responseType: "blob", timeout: 120000 }
      );

      const url = window.URL.createObjectURL(
        new Blob([res.data], { type: "application/pdf" })
      );

      const link = document.createElement("a");
      link.href = url;
      link.download = `interview_report_${data?.candidate?.name || "candidate"}${full ? "_full" : ""}.pdf`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      setFeedback("Could not download the PDF report.");
    } finally {
      setBusy("");
    }
  };

  // v111: score again the answers that got the "AI did not respond" placeholder
  const reEvaluate = async () => {
    setBusy("reeval");
    setVideoMsg("");
    try {
      const res = await api.post(`/hiring/sessions/${sessionId}/re-evaluate`);
      setVideoMsg(res.data?.message || "Re-running the AI evaluation. Reload the report in a minute.");
    } catch (err) {
      setVideoMsg(err?.response?.data?.detail || "Could not start the AI evaluation again.");
    } finally {
      setBusy("");
    }
  };

  // v108: download the full interview video, like the PDF
  const downloadVideo = async () => {
    setBusy("video");
    setVideoMsg("");
    try {
      const res = await api.get(`/hiring/sessions/${sessionId}/recordings`);
      const parts = res.data?.recordings || [];
      if (!parts.length) {
        setVideoMsg(
          res.data?.recording_enabled
            ? `No video. ${res.data?.why_no_video || "No video reached the server."}`
            : "Video recording was switched off for this interview.",
        );
        return;
      }
      // v109: same way as the PDF - a logged-in request, saved as a file
      // (MP4 when the server has ffmpeg, otherwise WebM)
      const format = res.data?.mp4_available ? "mp4" : "webm";
      const who = (data?.candidate?.name || "candidate").replace(/[^A-Za-z0-9_-]+/g, "_");
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i];
        if (parts.length > 1) setVideoMsg(`Preparing part ${i + 1} of ${parts.length}...`);
        const file = await api.get(`${p.download_url}?format=${format}`, {
          responseType: "blob",
          timeout: 15 * 60 * 1000,
        });
        const type = file.headers?.["content-type"] || (format === "mp4" ? "video/mp4" : "video/webm");
        const ext = type.includes("mp4") ? "mp4" : "webm";
        const url = window.URL.createObjectURL(new Blob([file.data], { type }));
        const link = document.createElement("a");
        link.href = url;
        link.download = `interview_video_${who}${parts.length > 1 ? `_part${i + 1}` : ""}.${ext}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => window.URL.revokeObjectURL(url), 60000);
      }
      setVideoMsg("");
    } catch (err) {
      let detail = err?.response?.data?.detail;
      if (err?.response?.data instanceof Blob) {
        try {
          detail = JSON.parse(await err.response.data.text())?.detail;
        } catch {
          /* not JSON */
        }
      }
      setVideoMsg(
        err?.response?.status === 404 && !detail
          ? "The server has no video download yet - update the backend (app folder) and restart it."
          : `Could not download the video${detail ? `: ${detail}` : "."}`,
      );
    } finally {
      setBusy("");
    }
  };

  if (error) {
    return (
      <div className="space-y-6">
        <button data-plain onClick={() => (onClose ? onClose() : navigate(backTo))} className="text-sm font-bold text-slate-700">
          ← Back
        </button>
        <div className="p-6 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-sm text-rose-700">
          {error}
        </div>
      </div>
    );
  }

  if (!data) {
    return <p className="text-sm opacity-70 animate-pulse">Loading candidate...</p>;
  }

  const { candidate, interview, session, analysis, monitoring, review, history } = data;
  const job = interview.job || {};
  const score = analysis.overall_score;
  const finished = session.status === "completed";
  const answeredCount = analysis.questions.filter((q) => q.answer).length;
  const rec = recommendation(score);

  const skillEntries = Object.entries(analysis.skills || {}).filter(
    ([, v]) => v !== null && v !== undefined
  );
  const strongest = skillEntries.length
    ? skillEntries.reduce((a, b) => (b[1] > a[1] ? b : a))
    : null;
  const weakest = skillEntries.length
    ? skillEntries.reduce((a, b) => (b[1] < a[1] ? b : a))
    : null;

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between gap-4 print:hidden">
        <button data-plain
          onClick={() => (onClose ? onClose() : navigate(backTo))}
          className="text-sm font-bold text-slate-700 hover:underline"
        >
          {onClose ? "✕ Close" : "← Back"}
        </button>

        <div className="flex items-center gap-2">
          <button
            onClick={() => downloadPdf(false)}
            disabled={busy === "pdf" || busy === "pdf-full"}
            className="px-4 py-2 rounded-xl bg-brand-600 hover:bg-brand-700 hover:bg-slate-700 disabled:opacity-60 text-white text-xs font-bold transition"
          >
            {busy === "pdf" ? "Preparing PDF..." : "Download PDF report"}
          </button>

          <button
            onClick={downloadVideo}
            disabled={busy === "video"}
            className="px-4 py-2 rounded-xl bg-violet-700 hover:bg-violet-600 disabled:opacity-60 text-white text-xs font-bold transition"
          >
            {busy === "video" ? "Preparing video..." : "Download video"}
          </button>
          {videoMsg && <span className="max-w-md text-[11px] font-semibold text-rose-700">{videoMsg}</span>}
          {data?.ai_evaluation_retrying > 0 && (
            <button
              onClick={reEvaluate}
              disabled={busy === "reeval"}
              className="px-4 py-2 rounded-xl border border-amber-400 bg-amber-50 text-amber-800 hover:bg-amber-100 disabled:opacity-60 text-xs font-bold transition"
              title="Some answers were not scored because the AI service did not respond during the interview"
            >
              {busy === "reeval" ? "Re-running..." : `Re-run AI evaluation (${data.ai_evaluation_retrying})`}
            </button>
          )}

          <button
            onClick={() => window.print()}
            className="bg-white text-navy-800 px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-100 text-xs font-bold transition"
          >
            Print
          </button>
        </div>
      </div>

      {/* HEADER */}
      <header className={`p-8 md:p-10 rounded-[3rem] border ${t.welcome} relative overflow-hidden`}>
        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-3 mb-3">
              <StatusBadge status={session.status} />
              <DecisionBadge value={review.decision} />
            </div>
            <h1 className="text-3xl md:text-4xl font-bold tracking-tight truncate">{candidate.name}</h1>
            <p className="opacity-75 mt-1 text-sm break-all">
              {candidate.email}
            </p>
            <p className="opacity-60 mt-1 text-xs">
              Applied for {interview.assigned_role || interview.title}
              {interview.assigned_role && interview.assigned_role !== interview.title
                ? ` · ${interview.title}`
                : ""}
            </p>
            {rec && (
              <span className={`inline-block mt-3 px-3 py-1 rounded-full border text-[11px] font-bold ${rec.cls}`}>
                {rec.label} · based on AI score
              </span>
            )}
          </div>

          <div className="text-center shrink-0">
            <p className={`text-6xl font-bold ${scoreText(score)}`}>
              {score === null ? "—" : Math.round(score)}
            </p>
            <p className="text-[11px] uppercase tracking-wider opacity-60 font-bold mt-1">Overall score</p>
          </div>
        </div>
      </header>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-8">
        {/* LEFT / MAIN */}
        <div className="xl:col-span-2 space-y-8">
          {/* AI ANALYSIS */}
          <Card t={t} title="AI analysis">
            {analysis.summary ? (
              <p className="text-sm leading-relaxed opacity-90 mb-6">{analysis.summary}</p>
            ) : (
              <p className="text-sm opacity-60 mb-6">
                {finished
                  ? "No summary was generated for this interview."
                  : "The analysis appears once the candidate has answered."}
              </p>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-4">
              {Object.entries(SKILL_LABELS).map(([key, label]) => (
                <SkillBar key={key} label={label} value={analysis.skills[key]} />
              ))}
            </div>

            {strongest && weakest && strongest[0] !== weakest[0] && (
              <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="p-4 rounded-2xl border border-emerald-500/30 bg-emerald-500/10">
                  <p className="text-[11px] uppercase tracking-wider font-bold text-emerald-700 mb-1">Strongest area</p>
                  <p className="text-sm font-semibold">
                    {SKILL_LABELS[strongest[0]]} · {Math.round(strongest[1])}
                  </p>
                </div>
                <div className="p-4 rounded-2xl border border-amber-500/30 bg-amber-500/10">
                  <p className="text-[11px] uppercase tracking-wider font-bold text-amber-700 mb-1">Needs work</p>
                  <p className="text-sm font-semibold">
                    {SKILL_LABELS[weakest[0]]} · {Math.round(weakest[1])}
                  </p>
                </div>
              </div>
            )}
          </Card>

          {/* FEEDBACK THE CANDIDATE RECEIVES */}
          {data.candidate_feedback?.available && (
            <Card t={t} title="Feedback for the candidate">
              <p className="text-xs opacity-60 mb-5">
                This is sent to the candidate in the result e-mail (no scores).
              </p>

              {[
                ["Strengths", "strengths", "text-emerald-600"],
                ["Weak points", "weaknesses", "text-amber-600"],
                ["How to improve", "improvements", "text-slate-700"],
              ].map(([title, key, color]) =>
                (data.candidate_feedback[key] || []).length > 0 ? (
                  <div key={key} className="mb-5">
                    <h4 className={`text-xs font-bold uppercase tracking-wider mb-2 ${color}`}>
                      {title}
                    </h4>
                    <ul className="list-disc pl-5 space-y-1.5 text-sm leading-relaxed opacity-90">
                      {data.candidate_feedback[key].map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </div>
                ) : null
              )}

              {(data.candidate_feedback.answer_notes || []).length > 0 && (
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider mb-2 text-slate-700">
                    Comments on the answers
                  </h4>
                  <ol className="list-decimal pl-5 space-y-2 text-sm leading-relaxed opacity-90">
                    {data.candidate_feedback.answer_notes.map((n, i) => (
                      <li key={i}>
                        <span className="opacity-70">{n.question}</span>
                        <br />
                        {n.feedback}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </Card>
          )}

          {/* Q&A */}
          <Card
            t={t}
            title="Questions & answers"
            right={
              <span className="text-xs opacity-60 font-semibold">
                {answeredCount}/{analysis.questions.length} answered
              </span>
            }
          >
            {analysis.questions.length === 0 ? (
              <p className="text-sm opacity-60">No questions were generated for this session.</p>
            ) : (
              <div className="space-y-3">
                <FullAnswersBar sessionId={sessionId} transcript={data.full_transcript} onChange={load} />
                {analysis.questions.map((q) => {
                  const open = openQ === q.question_id;
                  const heard =
                    data.full_transcript?.status === "ready"
                      ? data.full_transcript?.by_question?.[q.question_id] || ""
                      : "";
                  const overall = q.scores?.overall ?? null;

                  return (
                    <div key={q.question_id} className="rounded-2xl border border-slate-200 overflow-hidden">
                      <button data-plain
                        onClick={() => setOpenQ(open ? null : q.question_id)}
                        className="w-full flex items-center justify-between gap-4 px-5 py-4 text-left hover:bg-slate-50 transition"
                      >
                        <div className="min-w-0">
                          <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">
                            {q.is_follow_up ? "Follow-up" : `Question ${q.order}`}
                            {q.category ? ` · ${String(q.category).replace(/_/g, " ")}` : ""}
                          </p>
                          <p className="text-sm font-semibold">{q.question}</p>
                        </div>
                        <span className={`text-lg font-bold shrink-0 ${scoreText(overall)}`}>
                          {overall === null ? "—" : Math.round(overall)}
                        </span>
                      </button>

                      {open && (
                        <div className="px-5 pb-5 pt-1 space-y-4 border-t border-slate-200">
                          <div>
                            <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">Answer</p>
                            <p className="text-sm leading-relaxed whitespace-pre-wrap">
                              {q.answer || <span className="opacity-50">Not answered</span>}
                            </p>
                          </div>
                          {heard && heard.length > (q.answer || "").length + 15 ? (
                            <div className="rounded-xl bg-indigo-50 p-3" data-testid="full-answer">
                              <p className="text-[11px] uppercase tracking-wider text-indigo-700 font-bold mb-1">
                                Full answer (from the interview video, approximate)
                              </p>
                              <p className="text-sm leading-relaxed whitespace-pre-wrap text-indigo-950">{heard}</p>
                            </div>
                          ) : null}

                          {q.scores && (
                            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                              {Object.entries(SKILL_LABELS).map(([key, label]) => (
                                <div key={key} className="rounded-xl bg-slate-100 px-3 py-2">
                                  <p className="text-[10px] opacity-60">{label}</p>
                                  <p className="font-bold">{q.scores[key] === null ? "—" : Math.round(q.scores[key])}</p>
                                  <div className="h-1 rounded-full bg-slate-100 mt-1">
                                    <div
                                      className={`h-full rounded-full ${scoreBar(q.scores[key] || 0)}`}
                                      style={{ width: `${Math.min(100, q.scores[key] || 0)}%` }}
                                    />
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}

                          {q.feedback && (
                            <div>
                              <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">AI feedback</p>
                              <p className="text-sm leading-relaxed opacity-90">{q.feedback}</p>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          {/* ID CARD VERIFICATION (separate) - interviewer only */}
          {data.identity &&
            !(data.identity.status === "missing" && !data.identity.required) && (
              <Card t={t} title="ID card verification">
                <p className="text-xs opacity-60 mb-4">
                  1. Live photo of the candidate → 2. ID proof shown to the camera → both compared.
                </p>
                <IdentityBlock identity={data.identity} sessionId={session.id} />
              </Card>
            )}

          {/* v112: CODING ASSESSMENT */}
          {data.coding && (
            <Card t={t} title="Coding assessment">
              <CodingReportSection coding={data.coding} aiScore={score} />
            </Card>
          )}

          {/* v107: FULL INTERVIEW VIDEO */}
          <Card t={t} title="Interview recording">
            <InterviewRecordingSection sessionId={session.id} />
          </Card>

          {/* MONITORING */}
          <Card t={t} title="Eye & face monitoring">
            {!monitoring.required ? (
              <p className="text-sm opacity-70">
                Monitoring was not required for this interview. The candidate attended without a camera.
              </p>
            ) : (
              <div className="space-y-5">
                <div className="flex flex-wrap gap-2">
                  <span className="px-3 py-1 rounded-full text-[11px] font-bold border border-emerald-500/30 bg-emerald-500/10 text-emerald-700">
                    Camera required
                  </span>
                  {monitoring.face && (
                    <span className="px-3 py-1 rounded-full text-[11px] font-bold border border-slate-200 bg-slate-50">
                      Face detection
                    </span>
                  )}
                  {monitoring.eye && (
                    <span className="px-3 py-1 rounded-full text-[11px] font-bold border border-slate-200 bg-slate-50">
                      Eye / gaze detection
                    </span>
                  )}
                  {monitoring.phone && (
                    <span className="px-3 py-1 rounded-full text-[11px] font-bold border border-slate-200 bg-slate-50">
                      Phone detection
                    </span>
                  )}
                </div>

                {monitoring.terminated_reason ? (
                  <div className="p-4 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-sm text-rose-700">
                    Interview ended early: <b>{prettyReason(monitoring.terminated_reason)}</b>
                  </div>
                ) : (
                  <div className="p-4 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 text-sm text-emerald-700">
                    The interview was not ended by monitoring.
                  </div>
                )}

                {(monitoring.evidence || []).length > 0 && (
                  <div>
                    <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-2">
                      Snapshot evidence
                    </p>
                    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                      {monitoring.evidence.map((e, i) => (
                        <figure
                          key={`${e.at}-${i}`}
                          className={`space-y-1 ${e.type === "screen_cheating" ? "col-span-2" : ""}`}
                        >
                          <a href={e.image} target="_blank" rel="noreferrer">
                            <img
                              src={e.image}
                              alt={prettyReason(e.type)}
                              className={`w-full rounded-xl border ${
                                e.type === "screen_cheating" ? "border-rose-300" : "border-slate-200"
                              }`}
                            />
                          </a>
                          <figcaption className="text-[11px] opacity-70 leading-tight">
                            {prettyReason(e.type)}
                            {e.detail ? (
                              <>
                                <br />
                                <span className="font-semibold">{e.detail}</span>
                              </>
                            ) : null}
                            {e.question ? ` · Q${e.question}` : ""}
                            <br />
                            {dateTime(e.at)}
                          </figcaption>
                        </figure>
                      ))}
                    </div>
                  </div>
                )}

                {monitoring.events.length > 0 && (
                  <ul className="space-y-2">
                    {monitoring.events.map((e, i) => (
                      <li
                        key={`${e.at}-${i}`}
                        className="flex items-center justify-between gap-4 text-sm px-4 py-2.5 rounded-xl bg-slate-100"
                      >
                        <span>
                          {prettyReason(e.type)}
                          {e.type?.startsWith("screen_") && e.detail ? (
                            <span className="block text-xs opacity-70">{e.detail}</span>
                          ) : null}
                        </span>
                        <span className="text-xs opacity-50 shrink-0">{dateTime(e.at)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </Card>

          {/* INTEGRITY REVIEW (final status, per question, fusion, timeline) */}
          {data.integrity?.final && (
            <Card t={t} title="Integrity review">
              <IntegrityReview integrity={data.integrity} />
            </Card>
          )}

          {/* EYE MOVEMENT (AI-ASSISTED ANSWER CHECK) + HUMAN / AI FLAG - interviewer only */}
          {((monitoring.required && monitoring.eye) || data.human_ai) && (
            <Card t={t} title="Answer check">
              <GazeReport
                gaze={monitoring.gaze}
                eyeRequired={monitoring.required && monitoring.eye}
                humanAi={data.human_ai}
              />
            </Card>
          )}
        </div>

        {/* RIGHT / SIDE */}
        <div className="space-y-8">
          {/* DECISION */}
          <section className={`rounded-2xl border ${t.card} p-6 md:p-8 xl:sticky xl:top-28 print:hidden`}>
            <h2 className="font-bold text-lg tracking-tight mb-1">Your decision</h2>
            <p className="text-xs opacity-60 mb-5">
              The candidate is emailed the result with feedback (strengths, weak points, how to improve). They never see scores.
            </p>

            <textarea
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Internal note, or message for the candidate if selected..."
              className={`w-full px-4 py-3 rounded-xl border ${t.input} outline-none focus:ring-2 focus:ring-slate-400 text-sm mb-4`}
            />

            <label className="flex items-start gap-3 text-sm mb-5 cursor-pointer">
              <input
                type="checkbox"
                checked={sendEmail}
                onChange={(e) => setSendEmail(e.target.checked)}
                className="mt-1 accent-slate-700"
              />
              <span>Email the candidate about this decision</span>
            </label>

            <div className="grid grid-cols-1 gap-3">
              <button
                data-ui-sound="success"
                disabled={Boolean(busy)}
                onClick={() => decide("selected")}
 className="py-3 rounded-xl font-semibold text-white bg-emerald-600 hover:bg-emerald-700 shadow-sm shadow-emerald-600/20 transition disabled:opacity-50"
              >
                {busy === "selected" ? "Saving..." : "Select candidate"}
              </button>
              <button
                data-ui-sound="success"
                disabled={Boolean(busy)}
                onClick={() => decide("on_hold")}
                className="py-3 rounded-xl font-semibold text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 transition disabled:opacity-50"
              >
                {busy === "on_hold" ? "Saving..." : "Put on hold"}
              </button>
              <button
                data-ui-sound="success"
                disabled={Boolean(busy)}
                onClick={() => decide("rejected")}
                className="py-3 rounded-xl font-semibold text-rose-700 bg-white border border-rose-200 hover:bg-rose-50 transition disabled:opacity-50"
              >
                {busy === "rejected" ? "Saving..." : "Reject candidate"}
              </button>
            </div>

            {feedback && <p className="mt-4 text-xs font-semibold opacity-80">{feedback}</p>}

            <div className="mt-6 pt-5 border-t border-slate-200 space-y-2 text-xs opacity-70">
              <p>Decision: <b>{review.decision.replace("_", " ")}</b> {review.decided_at ? `· ${dateTime(review.decided_at)}` : ""}</p>
              <p>
                Thank-you email:{" "}
                <b>{review.ack_sent_at ? `sent ${dateTime(review.ack_sent_at)}` : "not sent"}</b>
              </p>
              <p>
                Result email:{" "}
                <b>{review.notification_status || "not sent"}</b>
              </p>
            </div>
          </section>

          {/* CANDIDATE */}
          <Card t={t} title="Candidate details">
            <div className="grid grid-cols-1 gap-4">
              <Field label="Name">{candidate.name}</Field>
              <Field label="Email">{candidate.email}</Field>
              <Field label="Joined">{formatDate(candidate.joined_at)}</Field>
            </div>
          </Card>

          {/* INTERVIEW */}
          <Card t={t} title="Interview details">
            <div className="grid grid-cols-2 gap-4">
              <Field label="Interview">{interview.title}</Field>
              <Field label="Duration">{interview.duration ? `${interview.duration} min` : ""}</Field>
              <Field label="Difficulty">{interview.difficulty}</Field>
              <Field label="Level">{interview.knowledge_expectation}</Field>
              <Field label="Questions">{interview.question_count}</Field>
              <Field label="Took">{fmtDuration(session.duration_seconds)}</Field>
              <Field label="Started">{dateTime(session.started_at)}</Field>
              <Field label="Ended">{dateTime(session.ended_at)}</Field>
            </div>

            {interview.categories?.length > 0 && (
              <div className="mt-5 flex flex-wrap gap-2">
                {interview.categories.map((c) => (
                  <span key={c} className="px-3 py-1 rounded-full text-[11px] font-bold capitalize border border-slate-200 bg-slate-50">
                    {String(c).replace(/_/g, " ")}
                  </span>
                ))}
              </div>
            )}

            {(job.role || job.company || job.location) && (
              <div className="mt-5 pt-5 border-t border-slate-200 grid grid-cols-2 gap-4">
                <Field label="Role">{job.role}</Field>
                <Field label="Company">{job.company}</Field>
                <Field label="Location">{job.location}</Field>
              </div>
            )}
          </Card>

          {/* HISTORY */}
          {history.length > 0 && (
            <Card t={t} title="Other interviews">
              <ul className="space-y-3">
                {history.map((h) => (
                  <li key={h.session_id}>
                    <button data-plain
                      onClick={() =>
                        onSwitch ? onSwitch(h.session_id) : navigate(`/dashboard/candidates/${h.session_id}`)
                      }
                      className="w-full flex items-center justify-between gap-3 text-left px-4 py-3 rounded-xl bg-slate-100 hover:bg-slate-100 transition"
                    >
                      <span className="text-sm font-semibold truncate">{h.interview_title}</span>
                      <DecisionBadge value={h.decision} />
                    </button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}