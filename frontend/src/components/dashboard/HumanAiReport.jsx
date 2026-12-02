/*
 * Human or AI check + ID card verification
 * INTERVIEWER ONLY. The candidate never sees this.
 *
 * `flag`     -> GET /hiring/candidates/{id} -> human_ai
 * `identity` -> GET /hiring/candidates/{id} -> identity
 */
import { useEffect, useState } from "react";

import api from "../../services/api";

export const VERDICT_STYLE = {
  HUMAN: {
    chip: "bg-emerald-600 text-white",
    box: "border-emerald-500/30 bg-emerald-500/10 text-emerald-800",
    icon: "🧑",
  },
  REVIEW: {
    chip: "bg-amber-500 text-white",
    box: "border-amber-500/30 bg-amber-500/10 text-amber-800",
    icon: "⚠️",
  },
  AI_SUSPECTED: {
    chip: "bg-rose-600 text-white",
    box: "border-rose-500/30 bg-rose-500/10 text-rose-800",
    icon: "🤖",
  },
};

const SIGNAL_STYLE = {
  ok: { text: "OK", cls: "text-emerald-700 bg-emerald-500/10 border-emerald-500/30" },
  warn: { text: "Check", cls: "text-amber-700 bg-amber-500/10 border-amber-500/30" },
  bad: { text: "Flag", cls: "text-rose-700 bg-rose-500/10 border-rose-500/30" },
  na: { text: "—", cls: "text-slate-500 bg-slate-100 border-slate-200" },
};

const RISK_TEXT = { LOW: "Low", MEDIUM: "Medium", HIGH: "High", UNKNOWN: "No data" };
const RISK_CLS = {
  LOW: "text-emerald-700",
  MEDIUM: "text-amber-700",
  HIGH: "text-rose-700",
  UNKNOWN: "text-slate-500",
};

const ID_STYLE = {
  verified: "bg-emerald-600 text-white",
  review: "bg-amber-500 text-white",
  mismatch: "bg-rose-600 text-white",
  failed: "bg-rose-600 text-white",
  missing: "bg-slate-500 text-white",
};

/** Small chip for the report header: "🧑 Human" / "🤖 AI suspected". */
export function HumanAiBadge({ flag }) {
  if (!flag) return null;
  const style = VERDICT_STYLE[flag.verdict] || VERDICT_STYLE.REVIEW;
  return (
    <span
      className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11px] font-bold ${style.chip}`}
      title={flag.headline}
    >
      {style.icon} {flag.label}
    </span>
  );
}

function useProtectedImage(url, enabled) {
  const [src, setSrc] = useState("");

  useEffect(() => {
    if (!enabled || !url) return undefined;
    let objectUrl = "";
    let alive = true;
    api
      .get(url, { responseType: "blob" })
      .then((res) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(res.data);
        setSrc(objectUrl);
      })
      .catch(() => alive && setSrc(""));
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, enabled]);

  return src;
}

export function IdentityBlock({ identity, sessionId }) {
  const photos = Boolean(identity?.has_photos);
  const idSrc = useProtectedImage(
    `/hiring/candidates/${sessionId}/identity/id`,
    photos
  );
  const selfieSrc = useProtectedImage(
    `/hiring/candidates/${sessionId}/identity/selfie`,
    photos
  );

  if (!identity) return null;

  if (identity.status === "missing" && !identity.required) {
    return (
      <p className="text-sm opacity-70">
        ID card verification was switched off for this interview.
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`px-3 py-1 rounded-full text-[11px] font-bold ${
            ID_STYLE[identity.status] || ID_STYLE.review
          }`}
        >
          {identity.label}
        </span>
        {identity.document_type && (
          <span className="px-3 py-1 rounded-full text-[11px] font-bold border border-slate-200 bg-slate-50">
            {identity.document_type}
          </span>
        )}
        {identity.attempts ? (
          <span className="text-[11px] opacity-60">
            {identity.attempts} attempt{identity.attempts === 1 ? "" : "s"}
          </span>
        ) : null}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3 text-sm">
        <div>
          <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">Name on card</p>
          <p className="font-semibold break-words">{identity.name_on_card || "—"}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">Face match</p>
          <p className="font-semibold">
            {identity.checked_by === "ai" && identity.face_match
              ? `${identity.face_match.replace("_", " ")} (${identity.face_match_confidence || 0}%)`
              : "Compare photos"}
          </p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wider opacity-50 font-bold mb-1">Live photo</p>
          <p className="font-semibold">
            {identity.selfie_looks_live === false
              ? "May not be live"
              : identity.selfie_looks_live
                ? "Live person"
                : "—"}
          </p>
        </div>
      </div>

      {(identity.reasons || []).length > 0 && (
        <ul className="space-y-1 text-sm opacity-90 list-disc pl-5">
          {identity.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}

      {photos && (
        <div className="grid grid-cols-2 gap-3">
          {[
            ["Live photo", selfieSrc],
            ["ID proof", idSrc],
          ].map(([label, src]) => (
            <figure key={label} className="space-y-1">
              {src ? (
                <img
                  src={src}
                  alt={label}
                  className="w-full aspect-video object-contain rounded-xl border border-slate-200 bg-slate-50"
                />
              ) : (
                <div className="w-full aspect-video rounded-xl border border-slate-200 bg-slate-50 animate-pulse" />
              )}
              <figcaption className="text-[11px] text-center opacity-60">{label}</figcaption>
            </figure>
          ))}
        </div>
      )}
    </div>
  );
}

/*
 * THE Human / AI flag. Shown INSIDE the eye-movement section:
 * live person on camera, voice (human or AI) and own answers.
 * The ID card check is a separate card.
 */
export default function HumanAiFlag({ flag }) {
  if (!flag) return null;

  const style = VERDICT_STYLE[flag.verdict] || VERDICT_STYLE.REVIEW;
  const checks = flag.checks || [];

  return (
    <div className={`mb-6 rounded-2xl border ${style.box} overflow-hidden`}>
      <div className="px-5 py-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="text-2xl" aria-hidden>
          {style.icon}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] uppercase tracking-wider font-bold opacity-70">
              Human / AI flag
            </span>
            <span className={`px-3 py-0.5 rounded-full text-xs font-bold ${style.chip}`}>
              {flag.label}
            </span>
            <span className="text-xs font-semibold opacity-80">
              AI-signal score {flag.ai_score}/100
            </span>
          </div>
          <p className="text-sm mt-1 opacity-90">{flag.headline}</p>
        </div>
      </div>

      <ul className="space-y-2 px-5 pb-5 bg-white/70 pt-4">
        {checks.map((c) => {
          const st = SIGNAL_STYLE[c.status] || SIGNAL_STYLE.na;
          return (
            <li
              key={c.key}
              className="flex items-start gap-3 text-sm px-4 py-2.5 rounded-xl bg-slate-100"
            >
              <span
                className={`shrink-0 w-16 text-center px-2 py-0.5 rounded-full border text-[11px] font-bold ${st.cls}`}
              >
                {c.result}
              </span>
              <span className="min-w-0">
                <b>{c.title}</b>
                <span className="opacity-80"> — {c.detail}</span>
              </span>
            </li>
          );
        })}
        <li className="text-xs opacity-60 pt-1">{flag.note}</li>
      </ul>
    </div>
  );
}

export const WHO_STYLE = {
  Human: "bg-emerald-600 text-white",
  Check: "bg-amber-500 text-white",
  AI: "bg-rose-600 text-white",
  "-": "bg-slate-200 text-slate-600",
};

/** "Human" / "Check" / "AI" chip for one question row. */
export function WhoChip({ item }) {
  if (!item) return "—";
  return (
    <span
      title={item.why || undefined}
      className={`inline-block px-3 py-1 rounded-md text-[11px] font-bold ${
        WHO_STYLE[item.label] || WHO_STYLE["-"]
      }`}
    >
      {item.label}
    </span>
  );
}
