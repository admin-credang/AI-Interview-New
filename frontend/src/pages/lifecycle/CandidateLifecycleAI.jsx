import React, { useState, useEffect, useRef, useLayoutEffect } from "react";
import {
  LayoutDashboard, Users, Video, Bell, Settings, UserCircle, Bot, Sparkles, Play, Square,
  CheckCircle2, XCircle, Calendar, Mail, MessageSquare, Smartphone, MessageCircle, Send, Zap,
  Clock, Search, X, ChevronRight, Mic, TrendingUp, Briefcase, FileText, Upload, ShieldCheck,
  Activity, ArrowRight, UserCheck, Circle, Building2, Lock, ChevronUp, ChevronDown, Trash2,
  Plus, ClipboardList, Minus, AlertTriangle, Save, RotateCcw, Pencil, Check, BellOff, Undo2, MapPin, GripVertical, Download, GraduationCap, LayoutGrid, List, Copy, Star, Eye, AlarmClock, Maximize2, Minimize2,
} from "lucide-react";
import { useNavigate, useParams } from "react-router-dom";
import "./lifecycle.css";
import API_BASE_URL from "../../apiBaseUrl";
import { getAccessToken } from "../../authStorage";

/* ------------------------------------------------------------------ */
/*  STAGES & ROUNDS                                                    */
/*  Applied, Offer and Onboarding are lifecycle stages every candidate */
/*  passes through. Interview rounds are NOT predefined: each client   */
/*  company creates its own, with any name. The round "type" only      */
/*  tells the system how to run it.                                    */
/* ------------------------------------------------------------------ */

const LOCKED = {
  applied: { id: "applied", label: "Applied", kind: "locked", owner: "AI", tool: "IntakeBot", desc: "Application received, resume parsed" },
  offer: { id: "offer", label: "Offer", kind: "locked", owner: "AI", tool: "OfferGen", desc: "AI-drafted offer, e-sign" },
  onboarding: { id: "onboarding", label: "Onboarding", kind: "locked", owner: "AI", tool: "OnboardBot", desc: "Documents, welcome kit, day-1 plan" },
};
const START = ["applied"];
const END = ["offer", "onboarding"];
const isLocked = (id) => !!LOCKED[id];

const KINDS = {
  human: { label: "Human interview", tool: "Interview panel + AI notes", desc: "Scheduled with your team; the interviewer records the result", scored: false },
  ai: { label: "AI-evaluated test", tool: "AI evaluator", desc: "AI scores the candidate and advances them above the pass mark", scored: true },
  aiVideo: { label: "AI video interview", tool: "InterviewAI", desc: "Runs in the AI Interview Room with live scoring", scored: true },
  assignment: { label: "Take-home assignment", tool: "TakeHome AI", desc: "Brief sent with a deadline; AI reviews the submission", scored: true },
};
const MAX_LABEL = 60;

const decorate = (r) => ({ ...r, owner: r.kind === "human" ? "Human" : "AI", tool: KINDS[r.kind]?.tool || "", desc: KINDS[r.kind]?.desc || "", scored: !!KINDS[r.kind]?.scored });

/* Registry of every round id seen (client rounds + per-candidate rounds), so labels resolve anywhere. */
const registry = { ...LOCKED };
const register = (rounds = []) => rounds.forEach((r) => { if (r && r.id && !LOCKED[r.id]) registry[r.id] = decorate(r); });
const R = (id) => registry[id] || { id, label: "Removed round", kind: "human", owner: "Human", tool: "", desc: "" };
const norm = (s = "") => s.trim().toLowerCase();

/* Shared validation: server.js uses the same rules. */
const validateRound = (r) => {
  if (!r || typeof r.id !== "string" || !r.id) return "Each round needs an id.";
  if (LOCKED[r.id]) return `"${r.id}" is reserved.`;
  const label = (r.label || "").trim();
  if (!label) return "Round name can't be empty.";
  if (label.length > MAX_LABEL) return `Round name must be ${MAX_LABEL} characters or fewer.`;
  if (LOCKED[norm(label)]) return `"${label}" is already a fixed stage.`;
  if (!KINDS[r.kind]) return `Choose how "${label}" is run.`;
  if (KINDS[r.kind].scored && (typeof r.passMark !== "number" || r.passMark < 0 || r.passMark > 100)) return `Pass mark for "${label}" must be 0–100.`;
  if (r.remind !== undefined && typeof r.remind !== "boolean") return `Reminder setting for "${label}" must be on or off.`;
  return null;
};
const CANDIDATE_ACTION_KINDS = ["ai", "aiVideo", "assignment"]; // rounds where the candidate has to do something
/* Recruiter contact per client (used for recruiter reminders). */
const validateRecruiter = (rc) => {
  if (!rc || typeof rc !== "object") return "Recruiter details are missing.";
  if ((rc.name || "").length > 80) return "Recruiter name must be 80 characters or fewer.";
  if (rc.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rc.email)) return "Enter a valid recruiter email.";
  if (rc.phone && !/^\+?[0-9][0-9 \-]{7,16}$/.test(rc.phone)) return "Enter a valid recruiter phone number, e.g. +91 98765 43210.";
  return null;
};
const validateRounds = (rounds, { allowEmpty = false } = {}) => {
  if (!Array.isArray(rounds)) return "Rounds must be a list.";
  if (!allowEmpty && rounds.length === 0) return "Add at least one interview round.";
  for (const r of rounds) { const e = validateRound(r); if (e) return e; }
  if (new Set(rounds.map((r) => r.id)).size !== rounds.length) return "Duplicate round ids.";
  const labels = rounds.map((r) => norm(r.label));
  const dup = labels.find((l, i) => labels.indexOf(l) !== i);
  if (dup) return `"${rounds.find((r) => norm(r.label) === dup).label}" is listed twice.`;
  return null;
};

/* A candidate's journey = Applied + client rounds (+ rounds added just for them) + Offer + Onboarding. */
const pipelineFor = (c, clients) => {
  const cl = clients.find((x) => x.id === c.clientId);
  let mid = (cl?.rounds || []).map((r) => r.id);
  (c.addedRounds || []).forEach(({ id, after }) => {
    if (mid.includes(id)) return;
    if (after === "applied") mid.unshift(id);
    else {
      const i = mid.indexOf(after);
      mid = i >= 0 ? [...mid.slice(0, i + 1), id, ...mid.slice(i + 1)] : [...mid, id];
    }
  });
  if (c.stageId && !isLocked(c.stageId) && !mid.includes(c.stageId)) mid.push(c.stageId);
  return [...START, ...mid, ...END];
};

/* ------------------------------------------------------------------ */
/*  API LAYER                                                          */
/*  Leave API_BASE empty to run fully in the browser (mock backend).   */
/*  Set it to e.g. "http://localhost:4000/api" to use server.js.       */
/* ------------------------------------------------------------------ */

const API_BASE = `${API_BASE_URL}/lifecycle`; // real backend (app/lifecycle). Set to "" to run the in-browser demo instead.
/* Server notification record -> the shape the UI uses */
const fromServerNotif = (n, candidates) => ({
  id: n.id, cid: n.candidateId, name: candidates.find((c) => c.id === n.candidateId)?.name || "",
  kind: n.manual ? "manual" : "auto", manual: !!n.manual, resent: !!n.resentFrom,
  title: n.subject, body: n.text, channels: n.channels, at: n.at, round: n.round, status: "sent",
  time: new Date(n.at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }), read: true,
});
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const http = async (method, path, body) => {
  let res;
  const token = getAccessToken();
  try { res = await fetch(`${API_BASE}${path}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { throw new Error("Couldn't reach the server, so nothing was saved. Check the connection and try again."); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = json.detail;
    throw new Error((Array.isArray(d) ? d.map((x) => x.msg).join(", ") : d) || json.error || `Request failed (${res.status})`);
  }
  return json;
};
const api = {
  async load() { return API_BASE ? http("GET", "/bootstrap") : null; },
  /* Sent emails / WhatsApp messages for one candidate and round, from the database */
  async getCommunications(candidateId, round) {
    if (!API_BASE) return null;
    return http("GET", `/candidates/${candidateId}/communications?round=${encodeURIComponent(round)}`);
  },
  async saveClientRounds(clientId, rounds) {
    const clean = rounds.map((r) => ({ id: r.id, label: r.label.trim(), kind: r.kind, ...(KINDS[r.kind].scored ? { passMark: r.passMark } : {}), ...(r.remind === false ? { remind: false } : {}) }));
    const err = validateRounds(clean, { allowEmpty: true });
    if (err) throw new Error(err);
    if (API_BASE) return http("PUT", `/clients/${clientId}/rounds`, { rounds: clean });
    await delay(350);
    return { id: clientId, rounds: clean };
  },
  async updateClient(clientId, patch) {
    const keys = Object.keys(patch);
    if (!keys.length || keys.some((k) => !["notifyWhatsApp", "notifyEmail", "recruiter", "prep"].includes(k))) throw new Error("Unknown client setting.");
    if (keys.some((k) => !["recruiter", "prep"].includes(k) && typeof patch[k] !== "boolean")) throw new Error("notifyWhatsApp / notifyEmail must be true or false.");
    if (patch.prep) { const e = validatePrep(patch.prep); if (e) throw new Error(e); }
    if (patch.recruiter) { const e = validateRecruiter(patch.recruiter); if (e) throw new Error(e); }
    if (API_BASE) return http("PATCH", `/clients/${clientId}`, patch);
    await delay(200);
    return { id: clientId, ...patch };
  },
  async scheduleInterview(candidateId, m) {
    const err = validateMeeting(m);
    if (err) throw new Error(err);
    if (API_BASE) return http("POST", `/candidates/${candidateId}/meeting`, m);
    await delay(500);
    return { ...m, link: MEETING_PLATFORMS[m.platform].makeLink() };
  },
  async cancelInterview(candidateId) { if (API_BASE) return http("DELETE", `/candidates/${candidateId}/meeting`); await delay(200); return { ok: true }; },
  /* Reminders (backend connected: the server runs the scheduler) */
  async getReminders() { return http("GET", "/reminders"); },
  async saveReminderSettings(s) { const e = validateReminderSettings(s); if (e) throw new Error(e); return API_BASE ? http("PUT", "/reminders/settings", s) : s; },
  async runReminderCheck() { return http("POST", "/reminders/run"); },
  async sendReminder(key) { return http("POST", `/reminders/send`, { key }); },
  async sendMessage(candidateId, m) {
    const err = validateMessage(m);
    if (err) throw new Error(err);
    if (API_BASE) return http("POST", `/candidates/${candidateId}/messages`, m);
    await delay(300);
    return { ok: true };
  },
  async createClient(client) { if (API_BASE) return http("POST", "/clients", client); await delay(200); return client; },
  async createCandidate(c) { if (API_BASE) return http("POST", "/candidates", c); return c; },
  async syncCandidate(c) { if (API_BASE) return http("PUT", `/candidates/${c.id}`, c); return c; },
  /* Server-owned processes (real backend only) */
  runAI: (id) => http("POST", `/candidates/${id}/run-ai`),
  runAutopilot: () => http("POST", "/autopilot/run"),
  notify: (id, kind, extra) => http("POST", `/candidates/${id}/notify`, { kind, extra }),
  saveSettings: (s) => http("PUT", "/settings", s),
  draftOffer: (id, b) => http("POST", `/candidates/${id}/offer`, b),
  sendOffer: (id) => http("POST", `/candidates/${id}/offer/send`),
  signOffer: (id, b) => http("POST", `/candidates/${id}/offer/sign`, b),
  updateDoc: (id, item, b) => http("PATCH", `/candidates/${id}/onboarding/items/${item}`, b),
  welcomeKit: (id) => http("POST", `/candidates/${id}/onboarding/welcome-kit`),
  completeOnboarding: (id) => http("POST", `/candidates/${id}/onboarding/complete`),
};

/* ------------------------------------------------------------------ */
/*  SEED DATA (sample clients; their rounds are fully editable)        */
/* ------------------------------------------------------------------ */

const rnd = (clientId, key, label, kind, passMark) => ({ id: `${clientId}-${key}`, label, kind, ...(KINDS[kind].scored ? { passMark: passMark ?? 60 } : {}) });
const SEED_CLIENTS = [
  { id: "acme", name: "Acme Fintech", industry: "Fintech", rounds: [
    { ...rnd("acme", "screen", "Resume screening", "ai", 65), remind: false }, rnd("acme", "apt", "Aptitude test", "ai", 60),
    rnd("acme", "video", "AI video interview", "aiVideo", 65), rnd("acme", "tech", "Technical round", "human"), rnd("acme", "hr", "HR round", "human"),
  ] },
];
SEED_CLIENTS.forEach((c) => { c.notifyWhatsApp = true; c.notifyEmail = true; c.recruiter = { name: "Riya Recruiter", email: "", phone: "" }; register(c.rounds); });
/* Example preparation-kit settings for the sample client (edit or clear them in Client Settings). */
SEED_CLIENTS[0].prep = {
  about: "Acme Fintech builds payments and lending products for small businesses in India.",
  shareInterviewers: false,
  interviewers: [],
  roles: {
    "Frontend Engineer": { responsibilities: ["Build and maintain customer-facing web apps in React", "Work with designers to ship accessible, responsive interfaces", "Improve the performance and reliability of the frontend"], skills: ["React", "TypeScript", "JavaScript", "HTML and CSS", "Testing"], qualifications: ["3–5 years of frontend development", "Experience shipping production React apps"], info: "Hybrid role in Bengaluru." },
    "Backend Engineer": { responsibilities: ["Design and build APIs and services", "Own database design and query performance", "Keep services reliable and observable"], skills: ["Node.js", "APIs and HTTP", "SQL", "System design", "Testing"], qualifications: ["4–7 years of backend development", "Experience running services in production"], info: "Remote within India." },
    "Data Analyst": { responsibilities: ["Analyse product and business data", "Build dashboards for teams", "Design and read A/B tests"], skills: ["SQL", "Statistics", "Excel", "Power BI", "Python"], qualifications: ["2–4 years in analytics"], info: "Onsite in Mumbai." },
    "Product Designer": { responsibilities: ["Design end-to-end product flows", "Run usability tests", "Contribute to the design system"], skills: ["Figma", "User research", "Prototyping", "Accessibility", "Design systems"], qualifications: ["3–6 years of product design", "A portfolio of shipped work"], info: "Hybrid role in Pune." },
  },
};
/* Which channels a client's automatic round-update notifications use. */
const notifyChannels = (cl) => ({ whatsapp: cl?.notifyWhatsApp ?? (cl?.notifyCandidates !== false), email: cl?.notifyEmail ?? (cl?.notifyCandidates !== false) });

const DEMO_JOBS = [
  { role: "Frontend Engineer", clientId: "acme", team: "Product Eng", loc: "Bengaluru · Hybrid", exp: "3–5 yrs" },
  { role: "Backend Engineer", clientId: "acme", team: "Platform", loc: "Remote · India", exp: "4–7 yrs" },
  { role: "Data Analyst", clientId: "acme", team: "Growth", loc: "Mumbai · Onsite", exp: "2–4 yrs" },
  { role: "Product Designer", clientId: "acme", team: "Design", loc: "Pune · Hybrid", exp: "3–6 yrs" },
];
// Live roles come from each company's preparation kit (same source as /lifecycle/portal/jobs).
let JOBS = [];
const setJobs = (clients) => {
  JOBS = clients.flatMap((cl) => Object.keys(cl.prep?.roles || {}).map((role) => ({ role, clientId: cl.id })));
  if (!API_BASE) JOBS = DEMO_JOBS;
};
const clientOfRole = (role) => JOBS.find((j) => j.role === role)?.clientId || SEED_CLIENTS[0].id;

const CHANNELS = {
  email: { label: "Email", icon: Mail },
  sms: { label: "SMS", icon: Smartphone },
  whatsapp: { label: "WhatsApp", icon: MessageCircle },
  inapp: { label: "In-app", icon: Bell },
};

const SCRIPT = [
  { q: "Hi {first}, I'm Aria, your AI interviewer. Could you walk me through a recent project you're proud of?", a: "Sure. I led the rebuild of our checkout flow, which cut load time by 40% and lifted conversions about 8%." },
  { q: "What was the hardest trade-off you made in that project?", a: "Choosing between server rendering and a client cache. We went hybrid. It added complexity but paid off on mobile." },
  { q: "Tell me about a time you disagreed with a teammate. How did you resolve it?", a: "We disagreed on test coverage targets. I proposed a small experiment, shared the data, and we agreed on a middle ground." },
  { q: "How do you keep your skills current?", a: "I build a side project every quarter and read engineering blogs. Lately I've been exploring AI-assisted tooling." },
  { q: "Last one: why are you interested in this role?", a: "The product's scale and the team's focus on craft. I want to work somewhere quality is valued." },
];

/* ------------------------------------------------------------------ */
/*  HELPERS                                                            */
/* ------------------------------------------------------------------ */

const now = () => new Date().toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const rand = (a, b) => Math.round(a + Math.random() * (b - a));
const uid = () => Math.random().toString(36).slice(2, 9);
const firstName = (n) => n.split(" ")[0];
const hue = (s) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
const dueDate = () => { const d = new Date(); d.setDate(d.getDate() + 3); return d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" }); };

const msgFor = (kind, c, extra = {}) => {
  const f = firstName(c.name);
  const fixed = {
    applied: ["Application received", `Hi ${f}, thanks for applying for ${c.role}! Our AI assistant is reviewing your profile. You'll hear from us within 24 hours.`],
    offer: ["🎉 Your offer letter is ready", `Congratulations ${f}! Your offer for ${c.role} is ready to review and e-sign.`],
    onboarding: ["Welcome aboard!", `${f}, your onboarding portal is live. Complete your documents and meet your buddy before Day 1.`],
    hired: ["Onboarding complete", `${f}, you're all set for Day 1. See you soon!`],
    assignmentSent: ["Your assignment brief", `${f}, your ${extra.round} for ${c.role} is ready. Please submit by ${extra.due}. TakeHome AI reviews submissions within 24 hours.`],
    scheduled: [`${extra.round} scheduled on ${extra.platform || "video call"}`, `${f}, your ${extra.round} is confirmed for ${extra.slot}${extra.platform ? ` on ${extra.platform}` : ""}.${extra.link ? ` Join here: ${extra.link}` : ""} A calendar invite is on the way.`],
    rescheduled: [`${extra.round} rescheduled`, `${f}, your ${extra.round} has moved to ${extra.slot} on ${extra.platform}. Join here: ${extra.link}. Your calendar invite has been updated.`],
    meetingCancelled: [`${extra.round} cancelled`, `${f}, your ${extra.round} on ${extra.slot} has been cancelled. We'll share a new time shortly.`],
    roundAdded: ["Your interview process was updated", `${f}, we've added a "${extra.round}" step to your process for ${c.role}. Details will follow.`],
    rejected: ["Update on your application", `Hi ${f}, thank you for your time. We won't move forward for ${c.role} right now, but we'll keep your profile for future roles. Your AI feedback report is attached.`],
    reminder: ["Friendly reminder", `${f}, you have a pending step: ${R(c.stageId).label}. Need help? Chat with our AI assistant any time.`],
  };
  if (fixed[kind]) { const [title, body] = fixed[kind]; return { title, body }; }
  // Otherwise `kind` is a round id: message depends on how the round is run.
  const r = R(kind);
  const byKind = {
    ai: [`Next step: ${r.label}`, `${f}, you're through to the ${r.label}. It's evaluated by our AI, and your link is on its way.`],
    aiVideo: [`Invitation: ${r.label}`, `Great progress, ${f}! Your next step is the ${r.label} with Aria, our AI interviewer. Join any time in the next 3 days.`],
    assignment: [`Next step: ${r.label}`, `Nice work so far, ${f}! Your next step is the ${r.label}. The brief is on its way.`],
    human: [`Moving to ${r.label}`, `Well done ${f}! We're now scheduling your ${r.label} with our team.`],
  };
  const [title, body] = byKind[r.kind] || [`Moving to ${r.label}`, `Hi ${f}, your application has moved to ${r.label}.`];
  return { title, body };
};

/* ------------------------------------------------------------------ */
/*  INTERVIEW SCHEDULING (Google Meet / Microsoft Teams)               */
/* ------------------------------------------------------------------ */

const letters = (n) => Array.from({ length: n }, () => "abcdefghijklmnopqrstuvwxyz"[rand(0, 25)]).join("");
const MEETING_PLATFORMS = {
  gmeet: { label: "Google Meet", short: "Meet", chip: "bg-emerald-50 text-emerald-700", ring: "border-emerald-400 bg-emerald-50", dot: "bg-emerald-500",
    makeLink: () => `https://meet.google.com/${letters(3)}-${letters(4)}-${letters(3)}`, invite: "Google Calendar invite" },
  teams: { label: "Microsoft Teams", short: "Teams", chip: "bg-indigo-50 text-indigo-700", ring: "border-indigo-400 bg-indigo-50", dot: "bg-indigo-500",
    makeLink: () => `https://teams.microsoft.com/l/meetup-join/19%3ameeting_${uid()}${uid()}%40thread.v2/0`, invite: "Outlook calendar invite" },
};
const DURATIONS = [30, 45, 60, 90];
const pad = (n) => String(n).padStart(2, "0");
const toISODate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const fmtSlot = (date, time) => {
  const d = new Date(`${date}T${time}`);
  if (isNaN(d)) return `${date} ${time}`;
  return `${d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })} · ${d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit" })}`;
};
const nextWorkday = (offset = 1) => {
  const d = new Date(); d.setDate(d.getDate() + offset);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d;
};
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

/* Shared validation (server.js uses the same rules). */
const validateMeeting = (m) => {
  if (!MEETING_PLATFORMS[m.platform]) return "Choose Google Meet or Microsoft Teams.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(m.date || "") || !/^\d{2}:\d{2}$/.test(m.time || "")) return "Pick a date and time.";
  if (new Date(`${m.date}T${m.time}`) < new Date()) return "The interview time must be in the future.";
  if (!DURATIONS.includes(Number(m.duration))) return "Choose a valid duration.";
  const bad = (m.interviewers || []).find((e) => !validEmail(e));
  if (bad) return `"${bad}" isn't a valid email address.`;
  return null;
};

const MeetingCard = ({ c, round, onReschedule, onCancel }) => {
  const m = c.meeting;
  const [copied, setCopied] = useState(false);
  if (!c.scheduled) return null;
  if (!m) return <div className="mt-3 text-sm bg-amber-50 text-amber-800 rounded-xl px-3 py-2 flex items-center gap-2"><Calendar size={14} />{round}: {c.scheduled}</div>;
  const P = MEETING_PLATFORMS[m.platform];
  const copy = () => { try { navigator.clipboard.writeText(m.link); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch (e) { /* clipboard may be blocked */ } };
  return (
    <div className="mt-3 rounded-xl border border-slate-200 p-3">
      <div className="flex items-center gap-2">
        <span className={`text-xs font-medium px-2 py-0.5 rounded-full flex items-center gap-1 ${P.chip}`}><Video size={12} />{P.label}</span>
        <span className="text-sm font-medium">{round}</span>
        <div className="flex-1" />
        <span className="text-xs text-slate-500">{m.duration} min</span>
      </div>
      <div className="text-sm text-slate-700 mt-2 flex items-center gap-1.5"><Calendar size={14} className="text-slate-400" />{c.scheduled}</div>
      {m.interviewers?.length > 0 && <div className="text-xs text-slate-500 mt-1">Interviewers: {m.interviewers.join(", ")}</div>}
      <div className="flex items-center gap-2 mt-2">
        <a href={m.link} target="_blank" rel="noreferrer" className="flex-1 min-w-0 text-xs text-violet-700 truncate hover:underline">{m.link}</a>
        <button data-plain onClick={copy} className="text-xs text-slate-500 hover:text-slate-800 flex items-center gap-1">{copied ? <Check size={12} /> : <Copy size={12} />}{copied ? "Copied" : "Copy"}</button>
      </div>
      {(onReschedule || onCancel) && (
        <div className="flex gap-2 mt-3">
          <a href={m.link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium bg-violet-600 hover:bg-violet-700 text-white"><Video size={14} />Join {P.short}</a>
          {onReschedule && <Btn variant="ghost" onClick={onReschedule}><Calendar size={14} />Reschedule</Btn>}
          {onCancel && <Btn variant="danger" onClick={onCancel}><X size={14} />Cancel</Btn>}
        </div>
      )}
    </div>
  );
};

function ScheduleModal({ c, round, defaultInterviewers, onClose, onConfirm }) {
  const existing = c.meeting;
  const d0 = nextWorkday(1);
  const [form, setForm] = useState({
    platform: existing?.platform || "gmeet",
    date: existing?.date || toISODate(d0),
    time: existing?.time || "11:00",
    duration: existing?.duration || 45,
    interviewers: (existing?.interviewers || defaultInterviewers || []).join(", "),
    notes: existing?.notes || "",
  });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k, v) => { setForm({ ...form, [k]: v }); setErr(""); };
  const suggest = () => {
    const d = nextWorkday(rand(1, 3));
    setForm({ ...form, date: toISODate(d), time: ["10:00", "11:30", "14:00", "15:30", "16:30"][rand(0, 4)] });
    setErr("");
  };
  const submit = async () => {
    const m = { platform: form.platform, date: form.date, time: form.time, duration: Number(form.duration),
      interviewers: form.interviewers.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean), notes: form.notes.trim() };
    const e = validateMeeting(m);
    if (e) return setErr(e);
    setBusy(true);
    try { await onConfirm(m); } catch (x) { setErr(x.message); setBusy(false); }
  };
  const P = MEETING_PLATFORMS[form.platform];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-lg p-6">
        <div className="flex items-start gap-3 mb-5">
          <div className="w-10 h-10 rounded-xl bg-violet-100 text-violet-600 flex items-center justify-center"><Calendar size={18} /></div>
          <div className="flex-1">
            <div className="font-semibold">{existing ? "Reschedule" : "Schedule"} {round}</div>
            <div className="text-sm text-slate-500">{c.name} · {c.role}</div>
          </div>
          <button data-plain onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100"><X size={18} /></button>
        </div>

        <div className="text-xs font-medium text-slate-600 mb-1.5">Meeting platform</div>
        <div className="grid grid-cols-2 gap-2 mb-4">
          {Object.entries(MEETING_PLATFORMS).map(([k, p]) => (
            <button data-plain key={k} onClick={() => set("platform", k)} className={`flex items-center gap-2 p-3 rounded-xl border text-left transition ${form.platform === k ? p.ring : "border-slate-200 hover:border-slate-300"}`}>
              <span className={`w-2.5 h-2.5 rounded-full ${p.dot}`} />
              <div className="flex-1"><div className="text-sm font-medium">{p.label}</div><div className="text-xs text-slate-500">Link + {p.invite}</div></div>
              {form.platform === k && <Check size={16} className="text-slate-700" />}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-3 gap-2 mb-2">
          <label className="text-xs text-slate-600">Date
            <input type="date" value={form.date} min={toISODate(new Date())} onChange={(e) => set("date", e.target.value)} className="w-full mt-1 border border-slate-200 rounded-xl px-2 py-2 text-sm" />
          </label>
          <label className="text-xs text-slate-600">Time (IST)
            <input type="time" value={form.time} onChange={(e) => set("time", e.target.value)} className="w-full mt-1 border border-slate-200 rounded-xl px-2 py-2 text-sm" />
          </label>
          <label className="text-xs text-slate-600">Duration
            <select value={form.duration} onChange={(e) => set("duration", Number(e.target.value))} className="w-full mt-1 border border-slate-200 rounded-xl px-2 py-2 text-sm bg-white">
              {DURATIONS.map((d) => <option key={d} value={d}>{d} min</option>)}
            </select>
          </label>
        </div>
        <button data-plain onClick={suggest} className="text-xs text-violet-700 font-medium flex items-center gap-1 mb-4 hover:underline"><Sparkles size={12} />Suggest a slot with AI (checks interviewer calendars)</button>

        <label className="text-xs text-slate-600 block mb-3">Interviewers (emails, comma separated)
          <input value={form.interviewers} onChange={(e) => set("interviewers", e.target.value)} placeholder="e.g. anil@acme.com, divya@acme.com" className="w-full mt-1 border border-slate-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-violet-400" />
        </label>
        <label className="text-xs text-slate-600 block mb-4">Note for the candidate (optional)
          <textarea value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={2} placeholder="e.g. Please keep your portfolio ready to share." className="w-full mt-1 border border-slate-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-violet-400" />
        </label>

        <div className="text-xs text-slate-500 bg-slate-50 rounded-xl px-3 py-2 mb-4">
          A {P.label} link is created and {/^[AEIOU]/.test(P.invite) ? "an" : "a"} {P.invite} goes to the candidate and interviewers. The candidate also gets the link on WhatsApp and/or email, depending on this client's notification settings.
        </div>
        {err && <div className="text-sm bg-rose-50 text-rose-700 rounded-xl px-3 py-2 mb-3">{err}</div>}
        <div className="flex justify-end gap-2">
          <Btn variant="ghost" onClick={onClose}>Cancel</Btn>
          <Btn onClick={submit} disabled={busy}><Video size={14} />{busy ? "Creating meeting…" : `${existing ? "Reschedule" : "Schedule"} on ${P.label}`}</Btn>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  AUTOMATIC PENDING REMINDERS                                         */
/*  Pending actions are worked out from each candidate's saved record   */
/*  (stage, when they entered it, meeting, assignment, feedback,        */
/*  documents). When the action is done it is no longer pending, so     */
/*  its reminders stop on their own. server.js uses the same rules.     */
/* ------------------------------------------------------------------ */

const HOUR = 3600e3;
const REMINDER_TYPES = {
  assessment: { label: "Pending test / AI interview", audience: "candidate", due: "after the round starts" },
  assignment: { label: "Assignment deadline", audience: "candidate", due: "the assignment's due date" },
  interview: { label: "Upcoming interview", audience: "candidate", due: "the interview start time" },
  documents: { label: "Documents pending", audience: "candidate", due: "after Offer / Onboarding starts" },
  offer: { label: "Offer awaiting response", audience: "candidate", due: "after the offer is sent" },
  review: { label: "Application review pending", audience: "recruiter", due: "after the candidate applies" },
  schedule: { label: "Interview not scheduled", audience: "recruiter", due: "after the round starts" },
  feedback: { label: "Interviewer feedback pending", audience: "recruiter", due: "after the interview ends" },
  advance: { label: "Update status / move to next round", audience: "recruiter", due: "after feedback is recorded" },
};
const FIXED_DUE = { assignment: true, interview: true }; // due date comes from the record, not a setting
const DEFAULT_REMINDER_SETTINGS = {
  enabled: true,
  types: {
    assessment: { on: true, dueAfter: 72, lead: 24, every: 24, max: 3 },
    assignment: { on: true, lead: 24, every: 12, max: 3 },
    interview: { on: true, lead: 24, every: 23, max: 2 },
    documents: { on: true, dueAfter: 72, lead: 48, every: 24, max: 3 },
    offer: { on: true, dueAfter: 72, lead: 48, every: 24, max: 3 },
    review: { on: true, dueAfter: 24, lead: 0, every: 24, max: 3 },
    schedule: { on: true, dueAfter: 24, lead: 0, every: 24, max: 3 },
    feedback: { on: true, dueAfter: 24, lead: 0, every: 24, max: 3 },
    advance: { on: true, dueAfter: 24, lead: 0, every: 24, max: 3 },
  },
};
const validateReminderSettings = (s) => {
  if (!s || typeof s.enabled !== "boolean") return "Turn automatic reminders on or off.";
  const num = (v, maxV) => typeof v === "number" && isFinite(v) && v >= 0 && v <= maxV;
  for (const [k, cfg] of Object.entries(s.types || {})) {
    const T = REMINDER_TYPES[k];
    if (!T) return `Unknown reminder type "${k}".`;
    if (typeof cfg.on !== "boolean") return `${T.label}: choose on or off.`;
    if (!FIXED_DUE[k] && !num(cfg.dueAfter, 2160)) return `${T.label}: due time must be 0–2160 hours.`;
    if (!num(cfg.lead, 720)) return `${T.label}: first reminder must be 0–720 hours before the due date.`;
    if (!num(cfg.every, 720)) return `${T.label}: repeat interval must be 0–720 hours.`;
    if (!(Number.isInteger(cfg.max) && cfg.max >= 1 && cfg.max <= 10)) return `${T.label}: maximum reminders must be 1–10.`;
  }
  return null;
};
const meetingStart = (m) => Date.parse(`${m.date}T${m.time}:00+05:30`);
/* When the candidate entered their current stage, from their timeline. */
const enteredAt = (c) => {
  const h = c.history || [];
  const e = c.stageId === "applied" ? [...h].reverse().find((x) => x.round === "applied") : h.find((x) => x.to === c.stageId);
  const t = e?.at ? Date.parse(e.at) : NaN;
  return isNaN(t) ? null : t;
};

/* Every pending action right now. roundOf(id, c) -> { kind, label, remind } */
const computeReminders = (candidates, settings, roundOf, nowMs = Date.now()) => {
  const out = [];
  candidates.forEach((c) => {
    if (c.status !== "active") return;
    const rr = roundOf(c.stageId, c) || {};
    const start = enteredAt(c);
    const add = (type, dueAt, extra = "") => {
      const cfg = settings.types[type];
      if (!cfg?.on || dueAt == null || isNaN(dueAt)) return;
      out.push({ key: [type, c.id, c.stageId, extra].filter(Boolean).join("|"), type, audience: REMINDER_TYPES[type].audience,
        cid: c.id, name: c.name, role: c.role, clientId: c.clientId, round: c.stageId, roundLabel: rr.label || c.stageId, dueAt, firstAt: dueAt - cfg.lead * HOUR });
    };
    const after = (type, t) => (t == null ? null : t + settings.types[type].dueAfter * HOUR);
    const fb = (c.feedback || {})[c.stageId] || [];
    if (c.stageId === "applied") add("review", after("review", start));
    else if (c.stageId === "offer") { add("offer", after("offer", start)); if (!c.documents?.received) add("documents", after("documents", start)); }
    else if (c.stageId === "onboarding") { if (!c.documents?.received) add("documents", after("documents", start)); }
    else if (rr.kind === "ai" || rr.kind === "aiVideo") { if (rr.remind !== false) add("assessment", after("assessment", start)); }
    else if (rr.kind === "assignment") { if (rr.remind !== false && c.assignment?.sent && c.assignment.dueAt) add("assignment", Date.parse(c.assignment.dueAt), c.assignment.dueAt); }
    else if (rr.kind === "human") {
      if (fb.length) add("advance", after("advance", Math.max(...fb.map((f) => Date.parse(f.at) || 0))));
      else if (!c.meeting) add("schedule", after("schedule", start));
      else {
        const st = meetingStart(c.meeting), end = st + (c.meeting.duration || 45) * 60000, mk = `${c.meeting.date}T${c.meeting.time}`;
        if (nowMs < st) add("interview", st, mk);
        else if (nowMs >= end) add("feedback", after("feedback", end), mk);
      }
    }
  });
  return out;
};

/* Where one pending action stands, given what was already sent for it (log is newest first). */
const reminderState = (item, log, cfg, nowMs = Date.now()) => {
  const sent = log.filter((l) => l.key === item.key);
  const count = sent.length;
  const last = sent[0] ? Date.parse(sent[0].sentAt) : null;
  let next = null;
  if (count < cfg.max) {
    if (last == null) next = item.firstAt;
    else if (cfg.every > 0) next = Math.max(item.firstAt, last + cfg.every * HOUR);
  }
  // Interviews: never remind after the start; always keep a last reminder about 1 hour before it.
  if (item.type === "interview" && next != null && next >= item.dueAt) {
    const finalAt = item.dueAt - HOUR;
    next = last != null && last < finalAt - 5 * 60000 ? finalAt : null;
  }
  const overdue = item.type !== "interview" && nowMs > item.dueAt;
  const status = count >= cfg.max ? "max" : next == null ? "sent" : nowMs >= next ? "due" : count ? "reminded" : "scheduled";
  return { count, last, next, overdue, status, sendNow: next != null && nowMs >= next };
};

const fmtWhen = (ms) => (ms == null ? "–" : new Date(ms).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }));
const reminderText = (item, c) => {
  const f = firstName(c.name), due = fmtWhen(item.dueAt), label = item.roundLabel;
  const plat = c.meeting ? ({ gmeet: "Google Meet", teams: "Microsoft Teams" })[c.meeting.platform] : null;
  const t = {
    assessment: [`Reminder: complete your ${label}`, `Hi ${f}, your ${label} for ${c.role} is still pending. Please complete it by ${due}.`],
    assignment: [`Reminder: ${label} due ${due}`, `Hi ${f}, your ${label} for ${c.role} is due by ${due}. Please submit it before the deadline.`],
    interview: [`Reminder: ${label} on ${c.scheduled}`, `Hi ${f}, your ${label} for ${c.role} is on ${c.scheduled}${plat ? ` on ${plat}` : ""}.${c.meeting?.link ? ` Join here: ${c.meeting.link}` : ""}`],
    documents: ["Reminder: joining documents pending", `Hi ${f}, please submit your joining documents (ID proof, address proof, education certificates and previous employment letters) by ${due}.`],
    offer: ["Reminder: your offer is waiting", `Hi ${f}, your offer for ${c.role} is waiting for your response. Please review and e-sign it by ${due}.`],
    review: [`Review pending: ${c.name}`, `${c.name} applied for ${c.role} and is waiting for an application review. Please review by ${due}.`],
    schedule: [`Schedule ${label}: ${c.name}`, `${c.name} (${c.role}) is in ${label}, but no interview is scheduled yet. Please schedule it by ${due}.`],
    feedback: [`Feedback pending: ${label} with ${c.name}`, `The ${label} with ${c.name} (${c.role}) on ${c.scheduled} has ended. Please record interviewer feedback by ${due}.`],
    advance: [`Update status: ${c.name}`, `Feedback for ${c.name}'s ${label} is recorded. Please move them to the next round or update their status by ${due}.`],
  }[item.type];
  return { title: t[0], body: t[1] };
};

/* Who receives it and on which channels, following the client's WhatsApp / Email switches. */
const reminderRoute = (item, c, client, prefs) => {
  if (item.audience === "candidate") {
    const channels = [prefs.whatsapp && c.phone && "whatsapp", prefs.email && c.email && "email"].filter(Boolean);
    return { channels, to: [channels.includes("email") && c.email, channels.includes("whatsapp") && c.phone].filter(Boolean),
      blocked: channels.length ? null : "WhatsApp and Email are off for this client" };
  }
  const rc = client?.recruiter || {};
  const emails = [...new Set([rc.email, ...(item.type === "feedback" ? (c.meeting?.interviewers || []) : [])].filter(Boolean))];
  const channels = [prefs.whatsapp && rc.phone && "whatsapp", prefs.email && emails.length && "email"].filter(Boolean);
  return { channels, emails, phone: rc.phone || null, to: [...(channels.includes("email") ? emails : []), ...(channels.includes("whatsapp") ? [rc.phone] : [])],
    blocked: channels.length ? null : (!rc.email && !rc.phone ? "Add a recruiter contact in Client Settings" : "WhatsApp and Email are off for this client") };
};

/* ------------------------------------------------------------------ */
/*  CANDIDATE PROFILES (sample data; new applicants get theirs from     */
/*  the application form + IntakeBot resume parsing)                    */
/* ------------------------------------------------------------------ */

const strHash = (s) => [...s].reduce((h, ch) => (h * 33 + ch.charCodeAt(0)) >>> 0, 5381);
const ROLE_PROFILE = {
  "Frontend Engineer": { titles: ["Frontend Engineer", "Software Engineer (UI)", "Junior Web Developer"], skills: ["React", "TypeScript", "Next.js", "Tailwind CSS", "Redux", "Jest", "Web performance", "Accessibility (WCAG)", "GraphQL"] },
  "Backend Engineer": { titles: ["Backend Engineer", "Software Engineer", "Associate Developer"], skills: ["Node.js", "Java", "Spring Boot", "PostgreSQL", "Redis", "Kafka", "AWS", "Docker", "System design", "REST APIs"] },
  "Data Analyst": { titles: ["Data Analyst", "Business Analyst", "Analytics Intern"], skills: ["SQL", "Python", "Power BI", "Tableau", "Excel", "A/B testing", "Statistics", "dbt", "Looker"] },
  "Product Designer": { titles: ["Product Designer", "UI/UX Designer", "Visual Designer"], skills: ["Figma", "User research", "Prototyping", "Design systems", "Interaction design", "Usability testing", "Wireframing", "Motion design"] },
};
const DEFAULT_PROFILE = { titles: ["Specialist", "Associate", "Trainee"], skills: ["Communication", "Problem solving", "Teamwork", "MS Office", "Project coordination", "Stakeholder management"] };
const COMPANIES = ["Razorpay", "Freshworks", "Zoho", "Swiggy", "Infosys", "Flipkart", "TCS", "Paytm", "CRED", "Meesho", "Wipro", "PhonePe"];
const CITIES = ["Bengaluru", "Chennai", "Hyderabad", "Pune", "Mumbai", "Delhi NCR", "Kochi", "Coimbatore"];
const COLLEGES = ["Anna University", "VIT Vellore", "NIT Trichy", "BITS Pilani", "IIIT Hyderabad", "Savitribai Phule Pune University", "PSG College of Technology", "Manipal Institute of Technology"];
const DEGREES = { "Product Designer": "B.Des, Interaction Design", "Data Analyst": "B.Sc, Statistics", default: "B.Tech, Computer Science" };
const NOTICE = ["Immediate", "15 days", "30 days", "60 days", "90 days"];

const makeProfile = (name, role, extra = {}) => {
  const h = strHash(name + role);
  const rp = ROLE_PROFILE[role] || DEFAULT_PROFILE;
  const years = 2 + (h % 7);
  const pick = (arr, k) => arr[(h >> k) % arr.length];
  const c1 = pick(COMPANIES, 2), c2 = COMPANIES[(COMPANIES.indexOf(c1) + 3) % COMPANIES.length], c3 = COMPANIES[(COMPANIES.indexOf(c1) + 7) % COMPANIES.length];
  const y = 2026;
  const s1 = y - Math.max(1, Math.ceil(years / 2)), s2 = s1 - Math.max(1, years - Math.ceil(years / 2) - (years > 4 ? 1 : 0)), s3 = s2 - 1;
  const work = [
    { title: `${years >= 5 ? "Senior " : ""}${rp.titles[0]}`, company: c1, from: `${s1}`, to: "Present", points: [`Owns key ${role.toLowerCase()} work for a product used by ${1 + (h % 9)}M+ users`, `Mentors ${1 + (h % 3)} junior team members and leads code / design reviews`] },
    { title: rp.titles[1], company: c2, from: `${s2}`, to: `${s1}`, points: ["Shipped features end to end with product and engineering partners", "Improved team processes and documentation"] },
  ];
  if (years > 4) work.push({ title: rp.titles[2], company: c3, from: `${s3}`, to: `${s2}`, points: ["Started career supporting delivery on client projects"] });
  const skills = [...rp.skills].sort((a, b) => strHash(a + name) - strHash(b + name)).slice(0, 6);
  const city = pick(CITIES, 5);
  return {
    location: city,
    experienceYears: years,
    currentTitle: work[0].title,
    currentCompany: c1,
    noticePeriod: pick(NOTICE, 4),
    workMode: ["Hybrid", "Remote", "Onsite"][h % 3],
    linkedin: `linkedin.com/in/${name.toLowerCase().replace(/[^a-z]+/g, "-")}`,
    languages: ["English", ["Hindi", "Tamil", "Kannada", "Marathi", "Telugu", "Malayalam"][h % 6]],
    summary: `${role} with ${years} years of experience at ${c1} and ${c2}. Strong in ${skills.slice(0, 3).join(", ")}. Looking for a ${["Hybrid", "Remote", "Onsite"][h % 3].toLowerCase()} role in ${city}.`,
    skills,
    work,
    education: [{ degree: DEGREES[role] || DEGREES.default, school: pick(COLLEGES, 3), year: `${s3 - 1}` }],
    resumeFile: `${name.split(" ")[0].toLowerCase()}_${name.split(" ").slice(-1)[0].toLowerCase()}_resume.pdf`,
    source: ["Careers page", "LinkedIn", "Referral", "Naukri"][h % 4],
    ...extra,
  };
};
// With a backend, never show generated sample details for a real person: keep the shape, blank the values.
const blank = (v) => Array.isArray(v) ? [] : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, blank(x)])) : typeof v === "number" ? 0 : "—";
const getProfile = (c) => API_BASE ? { ...blank(makeProfile(c.name, c.role)), ...c.profile } : c.profile || makeProfile(c.name, c.role);

const authFetch = async (path, options = {}) => {
  const res = await fetch(`${API_BASE_URL}${path}`, { ...options, headers: { ...options.headers, Authorization: `Bearer ${getAccessToken()}` } });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Request failed (${res.status})`);
  return res;
};
const postJson = (path, body) => authFetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const hasResume = (name) => /^[0-9a-f]{32}\.(pdf|docx?)$/.test(name || "");
const downloadResume = (c) => authFetch(`/lifecycle/candidates/${c.id}/resume`).then((r) => r.blob()).then((b) => {
  const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = `${c.name} resume.${c.profile.resumeFile.split(".").pop()}`; a.click();
}).catch((e) => alert(e.message));

function ScreenBox({ c, onDone }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const r = c.profile?.screening;
  const run = () => { setBusy(true); setErr(""); postJson(`/lifecycle/candidates/${c.id}/screen`, {}).then(onDone).catch((e) => setErr(e.message)).finally(() => setBusy(false)); };
  return (
    <div className="mt-3 text-sm">
      <Btn variant="ghost" disabled={busy} onClick={run}><Bot size={14} />{busy ? "Screening…" : "Screen resume with AI"}</Btn>
      {r && <div className="mt-2 rounded-xl bg-violet-50 px-3 py-2"><b>Skill match {r.score}/100</b><div>Found: {r.matched.join(", ") || "none"}</div><div>Not found: {r.missing.join(", ") || "none"}</div>{r.engine !== "ai" && <div className="text-amber-700">OpenAI was unavailable, so this used keyword matching only.</div>}</div>}
      {err && <div className="text-rose-700 mt-1">{err}</div>}
    </div>
  );
}

function ScoreBox({ id, onDone }) {
  const [score, setScore] = useState("");
  const [msg, setMsg] = useState("");
  const save = () => postJson(`/lifecycle/candidates/${id}/score`, { score: Number(score) }).then(() => { setScore(""); setMsg(""); onDone(); }).catch((e) => setMsg(e.message));
  return (
    <div className="flex items-center gap-2 mt-3 flex-wrap">
      <input type="number" min="0" max="100" value={score} onChange={(e) => setScore(e.target.value)} placeholder="Score 0-100" className="w-32 border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
      <Btn disabled={score === "" || score < 0 || score > 100} onClick={save}>Save real score</Btn>
      {msg && <span className="text-sm text-rose-700">{msg}</span>}
    </div>
  );
}

/* Bring people who already took an interview on this platform into the pipeline. */
function ImportBox({ clients, candidates, onDone }) {
  const [clientId, setClientId] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true); setMsg("");
    let added = 0;
    try {
      const rows = (await (await authFetch("/hiring/candidates")).json()).candidates || [];
      const seen = new Set(candidates.filter((c) => c.clientId === clientId).map((c) => `${c.email}|${c.role}`.toLowerCase()));
      for (const r of rows) {
        const key = `${r.candidate.email}|${r.role}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        await postJson("/lifecycle/candidates", { name: r.candidate.name || r.candidate.email, email: r.candidate.email, role: r.role, clientId, imported: true });
        added += 1;
      }
      setMsg(`${added} candidate(s) imported.`);
    } catch (e) { setMsg(`${added} imported, then stopped: ${e.message}`); }
    setBusy(false); onDone();
  };
  if (!API_BASE || !clients.length) return null;
  return (
    <div className="flex items-center gap-2 mb-4 flex-wrap">
      <select value={clientId} onChange={(e) => setClientId(e.target.value)} className="border border-slate-200 rounded-lg px-2 py-1.5 text-sm">
        <option value="">Import platform candidates into…</option>
        {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <Btn disabled={!clientId || busy} onClick={run}><Download size={14} />{busy ? "Importing…" : "Import"}</Btn>
      {msg && <span className="text-sm text-slate-600">{msg}</span>}
    </div>
  );
}

const mk = (name, role, stageLabel, extra = {}) => {
  const clientId = clientOfRole(role);
  const cl = SEED_CLIENTS.find((c) => c.id === clientId);
  const stageId = LOCKED[stageLabel] ? stageLabel : cl.rounds.find((r) => r.label === stageLabel).id;
  const base = { id: uid(), name, role, clientId, stageId, status: "active", scores: {}, scheduled: null, meeting: null, assignment: null, addedRounds: [] };
  const p = pipelineFor(base, SEED_CLIENTS);
  const idx = p.indexOf(stageId);
  const scores = {};
  const history = [];
  for (let i = 0; i <= idx; i++) {
    if (i < idx && !isLocked(p[i])) scores[p[i]] = rand(72, 93);
    history.unshift({ t: `Dec ${2 + i}, 10:${10 + i * 5}`, at: `2026-12-${String(2 + i).padStart(2, "0")}T10:${String(10 + i * 5).padStart(2, "0")}:00+05:30`, ...(i === 0 ? { round: "applied" } : { round: p[i - 1], to: p[i] }), text: i === 0 ? "Applied via careers page; IntakeBot parsed resume" : `Moved to ${R(p[i]).label}`, by: R(p[Math.max(i - 1, 0)]).owner === "AI" ? "ai" : "human" });
  }
  const { scores: extraScores, ...rest } = extra;
  const s2 = extraScores ? Object.fromEntries(Object.entries(extraScores).map(([k, v]) => [cl.rounds.find((r) => r.label === k)?.id || k, v])) : {};
  return {
    ...base, scores: { ...scores, ...s2 }, history, profile: makeProfile(name, role),
    feedback: Object.fromEntries(p.slice(0, idx).filter((r) => R(r).kind === "human").map((r, k) => [r, [{
      id: uid(), author: ["Anil Kumar", "Divya Rao"][k % 2], rating: scores[r] >= 85 ? 5 : 4, recommendation: scores[r] >= 85 ? "strongHire" : "hire",
      comment: `Solid ${R(r).label.toLowerCase()}. Clear communication and good depth on past projects. Recommend moving forward.`, at: `2026-12-0${Math.min(9, 3 + p.indexOf(r))}T16:00:00+05:30`,
    }]])),
    email: name.toLowerCase().replace(" ", ".") + "@mail.com", phone: "+91 98" + rand(10000000, 99999999), applied: "Dec 2", ...rest,
  };
};

const SEED = [
  mk("Priya Raman", "Frontend Engineer", "applied"),
  mk("Arjun Mehta", "Backend Engineer", "Resume screening"),
  mk("Sara Khan", "Data Analyst", "Resume screening"),
  mk("Rohit Verma", "Frontend Engineer", "Aptitude test"),
  mk("Ananya Iyer", "Product Designer", "Aptitude test"),
  mk("Dev Patel", "Backend Engineer", "AI video interview"),
  mk("Tanvi Shah", "Frontend Engineer", "AI video interview"),
  mk("Karan Malhotra", "Backend Engineer", "Technical round"),
  mk("Ritu Bansal", "Backend Engineer", "Technical round"),
  mk("Meera Nair", "Frontend Engineer", "Technical round"),
  mk("Kabir Singh", "Data Analyst", "HR round", { scheduled: fmtSlot("2026-12-15", "11:00"), meeting: { platform: "gmeet", link: "https://meet.google.com/kbr-tqxw-nfa", date: "2026-12-15", time: "11:00", duration: 45, interviewers: ["hr@acme.com"], notes: "" } }),
  mk("Isha Gupta", "Product Designer", "offer"),
  mk("Vikram Rao", "Backend Engineer", "onboarding"),
  mk("Neha Joshi", "Data Analyst", "Resume screening", { status: "rejected", scores: { "Resume screening": 52 } }),
];


/* ------------------------------------------------------------------ */
/*  SMALL UI PIECES                                                    */
/* ------------------------------------------------------------------ */

const Avatar = ({ name, size = 36 }) => {
  const h = hue(name);
  return (
    <div className="rounded-full flex items-center justify-center font-semibold shrink-0"
      style={{ width: size, height: size, fontSize: size * 0.38, background: `hsl(${h} 70% 92%)`, color: `hsl(${h} 55% 32%)` }}>
      {name.split(" ").map((p) => p[0]).join("").slice(0, 2)}
    </div>
  );
};

const OwnerBadge = ({ owner }) => owner === "AI"
  ? <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full bg-violet-100 text-violet-700"><Bot size={12} />AI</span>
  : <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-700"><UserCheck size={12} />Human</span>;

const StatusPill = ({ c }) => {
  if (c.status === "rejected") return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-rose-100 text-rose-700">Rejected</span>;
  if (c.status === "hired") return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">Hired</span>;
  return <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">{R(c.stageId).label}</span>;
};

const Toggle = ({ on, onChange }) => (
  <button data-plain onClick={() => onChange(!on)} className={`w-10 h-6 rounded-full relative transition-colors shrink-0 ${on ? "bg-violet-600" : "bg-slate-300"}`}>
    <span className="absolute top-1 w-4 h-4 bg-white rounded-full shadow transition-all" style={{ left: on ? 20 : 4 }} />
  </button>
);

const ScoreBar = ({ label, value }) => (
  <div>
    <div className="flex justify-between text-xs mb-1"><span className="text-slate-600 truncate pr-2">{label}</span><span className="font-semibold text-slate-800">{value ?? "–"}</span></div>
    <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
      <div className={`h-full rounded-full ${value >= 80 ? "bg-emerald-500" : value >= 65 ? "bg-violet-500" : "bg-rose-400"}`} style={{ width: `${value || 0}%`, transition: "width .6s" }} />
    </div>
  </div>
);

const Card = ({ children, className = "" }) => <div className={`bg-white rounded-2xl border border-slate-200 ${className}`}>{children}</div>;

const Btn = ({ children, onClick, variant = "primary", disabled, className = "" }) => {
  const v = {
    primary: "bg-violet-600 hover:bg-violet-700 text-white",
    ghost: "bg-white hover:bg-slate-50 text-slate-700 border border-slate-200",
    danger: "bg-white hover:bg-rose-50 text-rose-600 border border-rose-200",
    success: "bg-emerald-600 hover:bg-emerald-700 text-white",
  }[variant];
  return (
    <button data-plain disabled={disabled} onClick={onClick}
      className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium transition disabled:opacity-40 disabled:cursor-not-allowed ${v} ${className}`}>
      {children}
    </button>
  );
};

const KindSelect = ({ value, onChange, className = "" }) => (
  <select value={value} onChange={(e) => onChange(e.target.value)} className={`border border-slate-200 rounded-xl px-3 py-2 text-sm bg-white ${className}`}>
    {Object.entries(KINDS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
  </select>
);

/* done / current / rejected / skipped / upcoming for one step of a candidate's journey */
const stepState = (c, p, i) => {
  const idx = p.indexOf(c.stageId);
  if (c.status === "hired") return "done";
  if (i === idx) return c.status === "rejected" ? "rejected" : "current";
  if (i < idx) return !isLocked(p[i]) && c.scores[p[i]] == null ? "skipped" : "done";
  return "upcoming";
};

/* ------------------------------------------------------------------ */
/*  MAIN APP                                                           */
/* ------------------------------------------------------------------ */

export default function CandidateLifecycleAI() {
  const { view = "pipeline" } = useParams();
  const navigate = useNavigate();
  const setView = (v) => navigate(`/dashboard/hiring/${v}`);
  const [candidates, setCandidates] = useState(API_BASE ? [] : SEED);
  const [clients, setClients] = useState(API_BASE ? [] : SEED_CLIENTS);
  const [notifs, setNotifs] = useState([]); // only messages actually sent; no sample messages
  const [selectedId, setSelectedId] = useState(null);
  const [interviewId, setInterviewId] = useState(null);
  const [profileId, setProfileId] = useState(null);
  const [scheduleId, setScheduleId] = useState(null);
  const [toasts, setToasts] = useState([]);
  const [settings, setSettings] = useState({
    autopilot: true,
    channels: { email: true, sms: false, whatsapp: true, inapp: true },
    tools: { proctoring: true, sentiment: true, biasGuard: true, autoSchedule: true, aiFeedback: true, plagiarism: true },
  });

  const [reminderSettings, setReminderSettings] = useState(DEFAULT_REMINDER_SETTINGS);
  const [reminderLog, setReminderLog] = useState([]); // reminders actually sent (newest first)
  const [remoteRem, setRemoteRem] = useState(null);   // backend connected: pending + history from the server
  const [, setTick] = useState(0);
  const [ready, setReady] = useState(!API_BASE);

  const cRef = useRef(candidates);
  const clRef = useRef(clients);
  const sRef = useRef(settings);
  const rsRef = useRef(reminderSettings);
  const rlRef = useRef(reminderLog);
  const savedSettings = useRef("");
  useEffect(() => {
    sRef.current = settings;
    const json = JSON.stringify(settings);
    if (API_BASE && savedSettings.current && savedSettings.current !== json) {
      savedSettings.current = json;
      api.saveSettings(settings).catch((e) => toast(`Settings not saved: ${e.message}`, "rose"));
    }
  }, [settings]);

  const commitClients = (list) => { setJobs(list); list.forEach((cl) => register(cl.rounds)); clRef.current = list; setClients(list); };
  const commit = (list) => { list.forEach((c) => register(c.addedRounds)); cRef.current = list; setCandidates(list); };

  useEffect(() => {
    api.load().then((data) => {
      if (!data) return;
      commitClients(data.clients);
      commit(data.candidates);
      if (data.reminderSettings) { rsRef.current = data.reminderSettings; setReminderSettings(data.reminderSettings); }
      if (data.settings) { savedSettings.current = JSON.stringify(data.settings); sRef.current = data.settings; setSettings(data.settings); }
      setNotifs((data.notifications || []).map((n) => fromServerNotif(n, data.candidates)));
    }).catch((e) => toast(`Backend unavailable: ${e.message}`, "rose")).finally(() => setReady(true));
  }, []);

  /* Real backend: pull the saved state again after the server moved someone or sent something. */
  const reload = () => api.load().then((data) => {
    if (!data) return;
    commitClients(data.clients); commit(data.candidates);
    setNotifs((data.notifications || []).map((n) => fromServerNotif(n, data.candidates)));
  }).catch((e) => toast(`Refresh failed: ${e.message}`, "rose"));
  const replaceCandidate = (cand) => commit(cRef.current.map((x) => (x.id === cand.id ? cand : x)));

  /* ---------- engine ---------- */
  const pipe = (c) => pipelineFor(c, clRef.current);
  const getC = (id) => cRef.current.find((c) => c.id === id);
  const patch = (id, fn) => {
    const cur = getC(id); if (!cur) return null;
    const next = fn(cur);
    commit(cRef.current.map((c) => (c.id === id ? next : c)));
    api.syncCandidate(next).catch((e) => toast(`Sync failed: ${e.message}`, "rose"));
    return next;
  };
  const addEvt = (c, text, by = "ai", tag = {}) => ({ ...c, history: [{ t: now(), at: new Date().toISOString(), text, by, round: tag.round ?? c.stageId, ...(tag.to ? { to: tag.to } : {}) }, ...c.history] });

  const toast = (text, tone = "violet") => {
    const id = uid();
    setToasts((t) => [...t, { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 3200);
  };

  /* Automatic round-update notifications use the client's WhatsApp and Email switches independently.
     SMS / in-app are added if switched on in AI Automation. If both are off, nothing is sent. */
  const notify = (c, kind, extra) => {
    if (API_BASE) { // the server sends (email now, WhatsApp/SMS when a provider is configured) and records it
      api.notify(c.id, kind, extra).then((r) => { toast(r.sent ? `Update sent to ${firstName(c.name)}` : `Not sent to ${firstName(c.name)}: WhatsApp and email are off for this client`, r.sent ? "violet" : "muted"); return reload(); })
        .catch((e) => toast(`Notification failed: ${e.message}`, "rose"));
      return;
    }
    const cl = clRef.current.find((x) => x.id === c.clientId);
    const m = msgFor(kind, c, extra);
    const nc = notifyChannels(cl);
    const base = [nc.whatsapp && "whatsapp", nc.email && "email"].filter(Boolean);
    if (!base.length) {
      toast(`Not sent to ${firstName(c.name)}: WhatsApp and email are off for ${cl?.name || "this client"}`, "muted");
      return;
    }
    const g = sRef.current.channels;
    const ch = [...base, ...["sms", "inapp"].filter((k) => g[k])];
    setNotifs((n) => [{ id: uid(), cid: c.id, name: c.name, kind, ...m, channels: ch, time: now(), at: new Date().toISOString(), round: c.stageId, status: "sent", read: false }, ...n]);
    toast(`Sent to ${firstName(c.name)} on ${base.map((k) => CHANNELS[k].label).join(" & ")} · ${m.title}`, kind === "rejected" ? "rose" : "violet");
  };

  /* ---------- automatic pending reminders ---------- */
  const deliverReminder = (it, mode) => {
    const c = getC(it.cid);
    if (!c) return null;
    const cl = clRef.current.find((x) => x.id === c.clientId);
    const route = reminderRoute(it, c, cl, notifyChannels(cl));
    if (route.blocked) { if (mode === "manual") toast(`Not sent: ${route.blocked}`, "muted"); return null; }
    const { title, body } = reminderText(it, c);
    const at = new Date().toISOString();
    // Candidate reminders go through the same notification records as every other candidate message,
    // so they also appear on the Notifications page and in the candidate's round-wise Communication.
    if (it.audience === "candidate") {
      setNotifs((n) => [{ id: uid(), cid: c.id, name: c.name, kind: "reminder", reminderType: it.type, title, body, channels: route.channels, time: now(), at, round: c.stageId, status: "sent", read: false }, ...n]);
    }
    const entry = { id: uid(), key: it.key, type: it.type, audience: it.audience, cid: c.id, name: c.name, round: it.round, roundLabel: it.roundLabel, title, body, channels: route.channels, to: route.to, sentAt: at, mode };
    rlRef.current = [entry, ...rlRef.current];
    setReminderLog(rlRef.current);
    return entry;
  };
  const runReminders = ({ force = null, silent = false } = {}) => {
    if (API_BASE) return 0;
    const rs = rsRef.current, nowMs = Date.now();
    let sent = 0;
    computeReminders(cRef.current, rs, (id) => R(id), nowMs).forEach((it) => {
      const st = reminderState(it, rlRef.current, rs.types[it.type], nowMs);
      if (force ? it.key !== force : !(rs.enabled && st.sendNow)) return;
      if (deliverReminder(it, force ? "manual" : "auto")) sent++;
    });
    if (sent && !force && !silent) toast(`${sent} automatic reminder${sent > 1 ? "s" : ""} sent`);
    setTick((t) => t + 1);
    return sent;
  };
  const refreshRemote = () => api.getReminders().then(setRemoteRem).catch((e) => toast(`Reminders unavailable: ${e.message}`, "rose"));
  useEffect(() => {
    if (API_BASE) { refreshRemote(); const iv = setInterval(refreshRemote, 30000); return () => clearInterval(iv); }
    const t0 = setTimeout(() => runReminders(), 1500);
    const iv = setInterval(() => runReminders(), 30000);
    return () => { clearTimeout(t0); clearInterval(iv); };
  }, []);
  const sendReminderNow = async (key) => {
    if (API_BASE) { await api.sendReminder(key); await refreshRemote(); toast("Reminder sent"); return; }
    if (runReminders({ force: key })) toast("Reminder sent");
  };
  const runReminderCheckNow = async () => {
    if (API_BASE) { const r = await api.runReminderCheck(); await refreshRemote(); toast(r.sent ? `${r.sent} reminder(s) sent` : "No reminders due right now"); return; }
    const n = runReminders({ silent: true });
    toast(n ? `${n} reminder${n > 1 ? "s" : ""} sent` : "No reminders due right now");
  };
  const saveReminderSettings = async (s) => {
    const saved = await api.saveReminderSettings(s);
    rsRef.current = saved; setReminderSettings(saved);
    if (API_BASE) await refreshRemote();
    toast(`Reminder settings saved${saved.enabled ? "" : " · automatic reminders paused"}`);
  };
  const buildReminderData = () => {
    if (API_BASE) return remoteRem || { settings: reminderSettings, pending: [], history: [] };
    const nowMs = Date.now();
    const items = computeReminders(candidates, reminderSettings, (id) => R(id), nowMs);
    const pending = items.map((it) => {
      const c = candidates.find((x) => x.id === it.cid);
      const cl = clients.find((x) => x.id === c.clientId);
      const route = reminderRoute(it, c, cl, notifyChannels(cl));
      return { ...it, ...reminderState(it, reminderLog, reminderSettings.types[it.type], nowMs), blocked: route.blocked, to: route.to };
    }).sort((a, b) => a.dueAt - b.dueAt);
    const keys = new Set(items.map((i) => i.key));
    return { settings: reminderSettings, pending, history: reminderLog.map((h) => ({ ...h, resolved: !keys.has(h.key) })) };
  };

  /* ---------- AI feedback (in-app demo engine) ---------- */
  const generateRoundFeedback = (id, round, { auto = false } = {}) => {
    const c = getC(id);
    if (!c) return { error: "Candidate not found." };
    const prev = (c.aiFeedback || {})[round] || {};
    const res = buildRoundFeedback(c, round, (prev.version || 0) + 1);
    if (res.error) { if (!auto) toast(res.error, "muted"); return res; }
    patch(id, (cur) => ({
      ...cur,
      ...(res.demoData ? { demoData: { ...(cur.demoData || {}), [round]: res.demoData } } : {}),
      aiFeedback: { ...(cur.aiFeedback || {}), [round]: { ...((cur.aiFeedback || {})[round] || {}), feedback: res.feedback, generatedAt: new Date().toISOString(), version: (prev.version || 0) + 1, auto } },
    }));
    if (!auto) toast(`Feedback ${prev.feedback ? "regenerated" : "generated"} for ${R(round).label}`);
    return res;
  };
  // AI-conducted rounds: generate automatically as soon as a round is finished
  useEffect(() => {
    candidates.forEach((c) => {
      const p = pipelineFor(c, clients);
      p.forEach((r) => { if (!isLocked(r) && isAIRound(r) && roundFinished(c, p, r) && !(c.aiFeedback || {})[r]?.feedback) generateRoundFeedback(c.id, r, { auto: true }); });
    });
  }, [candidates, clients]);
  const sendFeedbackEmail = async (id, round, { subject, body, version }) => {
    const c = getC(id);
    const m = { channels: ["email"], title: subject.trim(), body: body.trim(), kind: "feedback", round };
    await api.sendMessage(id, m);   // same send path as every recruiter message (server: deliver() -> sendEmail)
    const at = new Date().toISOString();
    setNotifs((n) => [{ id: uid(), cid: c.id, name: c.name, kind: "aiFeedback", manual: true, title: m.title, body: m.body, channels: ["email"], time: now(), at, round, status: "sent", read: true }, ...n]);
    patch(id, (cur) => {
      const entry = (cur.aiFeedback || {})[round] || {};
      const next = { ...cur, aiFeedback: { ...(cur.aiFeedback || {}), [round]: { ...entry, emails: [{ subject: m.title, to: cur.email, sentAt: at, version }, ...(entry.emails || [])] } } };
      return addEvt(next, `AI feedback for ${R(round).label} emailed to the candidate: "${m.title}"`, "human", { round });
    });
    toast(`Feedback emailed to ${firstName(c.name)}`);
  };
  const saveFeedbackHints = (id, round, hints) => {
    patch(id, (cur) => ({ ...cur, aiFeedback: { ...(cur.aiFeedback || {}), [round]: { ...((cur.aiFeedback || {})[round] || {}), hints } } }));
  };

  /* Joining documents for Offer / Onboarding (stops document reminders) */
  const markDocuments = (id) => {
    patch(id, (cur) => addEvt({ ...cur, documents: { received: true, at: new Date().toISOString() } }, "Joining documents received", "human"));
    toast("Documents marked as received · document reminders stopped");
  };

  /* Interview Preparation Kit */
  const savePrep = async (clientId, prep) => {
    const saved = await api.updateClient(clientId, { prep });
    commitClients(clRef.current.map((c) => (c.id === clientId ? { ...c, prep: saved.prep || prep } : c)));
    toast("Preparation kit settings saved");
  };
  const togglePrepItem = (cid, round, itemId) => {
    patch(cid, (cur) => {
      const m = { ...((cur.prepChecklist || {})[round] || {}) };
      if (m[itemId]) delete m[itemId]; else m[itemId] = new Date().toISOString();
      return { ...cur, prepChecklist: { ...(cur.prepChecklist || {}), [round]: m } };
    });
  };

  const saveRecruiter = async (clientId, rc) => {
    const clean = { name: (rc.name || "").trim(), email: (rc.email || "").trim(), phone: (rc.phone || "").trim() };
    const saved = await api.updateClient(clientId, { recruiter: clean });
    commitClients(clRef.current.map((c) => (c.id === clientId ? { ...c, recruiter: saved.recruiter || clean } : c)));
    toast("Recruiter contact saved");
  };

  /* Manual messages from the Communication tab: sent on exactly the channels the recruiter picks. */
  /* Round feedback: add / edit / delete, stored per round on the candidate */
  const saveFeedback = async (id, round, f) => {
    const err = validateFeedback(f);
    if (err) throw new Error(err);
    const entry = { id: f.id || uid(), author: f.author, rating: f.rating, recommendation: f.recommendation, comment: f.comment, at: new Date().toISOString(), ...(f.id ? { edited: true } : {}) };
    patch(id, (cur) => {
      const list = (cur.feedback || {})[round] || [];
      const next = f.id ? list.map((x) => (x.id === f.id ? { ...entry, at: x.at } : x)) : [...list, entry];
      return addEvt({ ...cur, feedback: { ...(cur.feedback || {}), [round]: next } }, `${f.author} ${f.id ? "updated" : "added"} feedback for ${R(round).label}: ${RECOMMENDATIONS[f.recommendation].label}, ${f.rating}/5`, "human", { round });
    });
    toast(`Feedback ${f.id ? "updated" : "saved"} for ${R(round).label}`);
  };
  const deleteFeedback = (id, round, fid) => {
    patch(id, (cur) => ({ ...cur, feedback: { ...(cur.feedback || {}), [round]: ((cur.feedback || {})[round] || []).filter((x) => x.id !== fid) } }));
    toast(`Feedback removed from ${R(round).label}`, "muted");
  };

  const sendManual = async (id, m) => {
    await api.sendMessage(id, m);
    const c = getC(id);
    const title = m.title?.trim() || "Message from TalentFlow";
    setNotifs((n) => [{ id: uid(), cid: c.id, name: c.name, kind: "manual", manual: true, resent: !!m.resentFrom, title, body: m.body.trim(), channels: m.channels, time: now(), at: new Date().toISOString(), round: c.stageId, status: "sent", read: true }, ...n]);
    patch(id, (cur) => addEvt(cur, `Recruiter ${m.resentFrom ? "resent" : "sent"} a message: "${title}" (${m.channels.map((k) => CHANNELS[k].label).join(", ")})`, "human"));
    toast(`Message ${m.resentFrom ? "resent" : "sent"} to ${firstName(c.name)} on ${m.channels.map((k) => CHANNELS[k].label).join(" & ")}`);
  };

  const advance = (id, o = {}) => {
    const c = patch(id, (cur) => {
      const p = pipe(cur);
      const idx = p.indexOf(cur.stageId);
      const last = idx === p.length - 1;
      const ns = last ? cur.stageId : p[idx + 1];
      let n = { ...cur, stageId: ns, scheduled: null, meeting: null, assignment: null, status: last ? "hired" : cur.status };
      if (o.scoreKey) n.scores = { ...cur.scores, [o.scoreKey]: o.score };
      return addEvt(n, o.note || (last ? "Onboarding complete, marked as hired" : `Moved to ${R(ns).label}`), o.by || "ai", { round: cur.stageId, to: last ? null : ns });
    });
    if (c) notify(c, c.status === "hired" ? "hired" : c.stageId);
    return c;
  };

  const reject = (id, o = {}) => {
    const c = patch(id, (cur) => {
      let n = { ...cur, status: "rejected" };
      if (o.scoreKey) n.scores = { ...cur.scores, [o.scoreKey]: o.score };
      return addEvt(n, o.note || "Application closed", o.by || "ai");
    });
    if (c) notify(c, "rejected");
  };

  const scoreRound = (id, stageId) => {
    if (API_BASE) return runAI(id); // real backend: only a recorded result can pass or fail a round
    const st = R(stageId);
    const th = st.passMark ?? 60;
    const score = rand(50, 97);
    if (score >= th) return advance(id, { scoreKey: stageId, score, note: `${st.tool} scored ${st.label} ${score}/100, above the pass mark of ${th}. Auto-advanced.` });
    return reject(id, { scoreKey: stageId, score, note: `${st.tool} scored ${st.label} ${score}/100, below the pass mark of ${th}. Closed with feedback.` });
  };

  const sendAssignment = (id) => {
    const d = new Date(); d.setDate(d.getDate() + 3); d.setHours(23, 59, 0, 0);
    const due = d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
    const label = R(getC(id).stageId).label;
    const c = patch(id, (cur) => addEvt({ ...cur, assignment: { sent: true, due, dueAt: d.toISOString() } }, `TakeHome AI sent the ${label} brief (due ${due})`));
    notify(c, "assignmentSent", { due, round: label });
  };

  const runAI = (id) => {
    if (API_BASE) {
      return api.runAI(id).then(({ action, candidate }) => {
        replaceCandidate(candidate);
        if (action === "waiting") toast("Waiting for a real result: a test score, interviewer feedback or the candidate's action", "muted");
        return reload();
      }).catch((e) => toast(e.message, "rose"));
    }
    const c = getC(id);
    if (!c || c.status !== "active") return;
    const st = R(c.stageId);
    if (c.stageId === "applied") return advance(id, { note: `IntakeBot parsed resume: ${rand(5, 9)} skills, ${rand(2, 7)}.${rand(0, 9)} yrs experience extracted` });
    if (st.kind === "assignment") return c.assignment?.sent ? scoreRound(id, c.stageId) : sendAssignment(id);
    if (st.kind === "ai") return scoreRound(id, c.stageId);
    if (c.stageId === "offer") return advance(id, { note: "Candidate e-signed the offer via OfferGen" });
    if (c.stageId === "onboarding") return advance(id, { note: "OnboardBot: all documents verified, laptop dispatched" });
  };

  /* Human interviews: schedule on Google Meet or Microsoft Teams */
  const scheduleInterview = async (id, m) => {
    const before = getC(id); const st = R(before.stageId);
    const meeting = await api.scheduleInterview(id, m);
    const slot = fmtSlot(meeting.date, meeting.time);
    const P = MEETING_PLATFORMS[meeting.platform];
    const re = !!before.meeting;
    const n = patch(id, (cur) => addEvt({ ...cur, scheduled: slot, meeting }, `${st.label} ${re ? "rescheduled" : "scheduled"} on ${P.label}: ${slot} (${meeting.duration} min)${meeting.interviewers.length ? ` with ${meeting.interviewers.join(", ")}` : ""}`, "human"));
    notify(n, re ? "rescheduled" : "scheduled", { round: st.label, slot, platform: P.label, link: meeting.link });
  };
  const cancelInterview = async (id) => {
    const c = getC(id); const st = R(c.stageId);
    await api.cancelInterview(id);
    const n = patch(id, (cur) => addEvt({ ...cur, scheduled: null, meeting: null }, `${st.label} on ${c.scheduled} cancelled`, "human"));
    notify(n, "meetingCancelled", { round: st.label, slot: c.scheduled });
  };

  const passHuman = (id) => {
    const c = getC(id);
    if (API_BASE) { // real backend: no invented score, the interviewer's pass is recorded as such
      advance(id, { by: "human", note: `${R(c.stageId).label}: interviewer recorded a pass` });
      return;
    }
    const score = rand(72, 95);
    advance(id, { scoreKey: c.stageId, score, by: "human", note: `${R(c.stageId).label} feedback recorded (${score}/100, strong hire). AI summarised the notes.` });
  };

  const nudge = (id) => {
    const c = patch(id, (cur) => addEvt(cur, "Manual reminder sent", "human"));
    notify(c, "reminder");
  };

  const moveTo = (id, stageId) => {
    const cur = getC(id);
    if (!cur || cur.stageId === stageId || !pipe(cur).includes(stageId)) return;
    const c = patch(id, (x) => addEvt({ ...x, stageId, scheduled: null, meeting: null, assignment: null }, `Recruiter moved candidate to ${R(stageId).label}`, "human", { round: x.stageId, to: stageId }));
    notify(c, stageId);
  };

  /* Add a custom round to one candidate's journey, right after their current stage */
  const addRoundToCandidate = (id, round) => {
    const cur = getC(id);
    if (!cur || END.includes(cur.stageId)) return "Can't add rounds after the offer stage.";
    const err = validateRound(round);
    if (err) return err;
    if (pipe(cur).some((s) => norm(R(s).label) === norm(round.label))) return `"${round.label}" is already in this candidate's process.`;
    register([round]);
    const c = patch(id, (x) => addEvt({ ...x, addedRounds: [...(x.addedRounds || []), { ...round, after: x.stageId }] }, `"${round.label}" added to this candidate's process`, "human"));
    notify(c, "roundAdded", { round: round.label });
    return null;
  };

  const runAutopilot = () => {
    if (API_BASE) {
      toast("Autopilot is processing candidates…");
      return api.runAutopilot().then((r) => { toast(r.processed ? `Autopilot processed ${r.processed} candidate${r.processed > 1 ? "s" : ""}` : "Nothing for the AI to process right now"); return reload(); })
        .catch((e) => toast(e.message, "rose"));
    }
    const targets = cRef.current.filter((c) => c.status === "active" && (isLocked(c.stageId) || ["ai", "assignment"].includes(R(c.stageId).kind)));
    if (!targets.length) return toast("Nothing for the AI to process right now");
    toast(`Autopilot processing ${targets.length} candidates…`);
    targets.forEach((c, i) => setTimeout(() => runAI(c.id), 700 * (i + 1)));
  };

  const applyNew = (form) => {
    const c = {
      id: uid(), name: form.name, role: form.role, clientId: form.clientId, email: form.email, phone: form.phone,
      stageId: "applied", status: "active", scores: {}, scheduled: null, meeting: null, assignment: null, addedRounds: [], applied: "Today",
      profile: makeProfile(form.name, form.role, { resumeFile: form.file }),
      ...(API_BASE ? { profile: { resumeFile: form.file, resumeName: form.fileName } } : {}),
      history: [{ t: now(), at: new Date().toISOString(), text: `Applied via candidate portal, resume "${form.file}" uploaded`.replace(form.file, form.fileName || form.file), by: "ai", round: "applied" }],
    };
    commit([c, ...cRef.current]);
    const saved = api.createCandidate(c);
    saved.catch((e) => { commit(cRef.current.filter((x) => x.id !== c.id)); toast(`Application was not saved: ${e.message}`, "rose"); });
    if (API_BASE) { // the server already emailed the candidate; wait until it is saved before the AI step
      // applied -> first round, then that round (e.g. Resume Screening) is scored; later AI steps wait for real results
      saved.then(() => sRef.current.autopilot && runAI(c.id).then(() => runAI(c.id))).catch(() => {});
      return c.id;
    }
    notify(c, "applied");
    if (sRef.current.autopilot) {
      setTimeout(() => runAI(c.id), 2200);
      setTimeout(() => runAI(c.id), 5000);
    }
    return c.id;
  };

  const submitInterview = (id, score, details) => {
    const c = getC(id);
    if (!c) return;
    const st = R(c.stageId);
    if (st.kind === "aiVideo" && c.status === "active") {
      if (details?.transcript?.length) patch(id, (cur) => ({ ...cur, interviews: { ...(cur.interviews || {}), [cur.stageId]: { transcript: details.transcript, metrics: details.metrics, at: new Date().toISOString() } } }));
      const th = st.passMark ?? 65;
      if (score >= th) advance(id, { scoreKey: c.stageId, score, note: `InterviewAI report for ${st.label}: ${score}/100. Recommended for the next round.` });
      else reject(id, { scoreKey: c.stageId, score, note: `InterviewAI report for ${st.label}: ${score}/100, below the pass mark of ${th}` });
    } else {
      patch(id, (cur) => addEvt(cur, `Practice AI interview scored ${score}/100`));
      toast("Practice interview report saved");
    }
  };

  /* ---------- client interview-process settings ---------- */
  const saveClientRounds = async (clientId, rounds) => {
    const old = clRef.current;
    const saved = await api.saveClientRounds(clientId, rounds);
    const nextClients = old.map((cl) => (cl.id === clientId ? { ...cl, rounds: saved.rounds } : cl));
    const keep = saved.rounds.map((r) => r.id);

    // Active candidates in a removed round move to the next step that still exists.
    const moves = cRef.current
      .filter((c) => c.clientId === clientId && c.status === "active" && !isLocked(c.stageId)
        && !keep.includes(c.stageId) && !(c.addedRounds || []).some((a) => a.id === c.stageId))
      .map((c) => {
        const op = pipelineFor(c, old);
        const np = pipelineFor({ ...c, stageId: "applied" }, nextClients);
        const to = op.slice(op.indexOf(c.stageId) + 1).find((s) => np.includes(s)) || "offer";
        return { id: c.id, from: R(c.stageId).label, to };
      });

    commitClients(nextClients);
    moves.forEach((m) => {
      const c = patch(m.id, (x) => addEvt({ ...x, stageId: m.to, scheduled: null, meeting: null, assignment: null }, `"${m.from}" removed from the client's process; moved to ${R(m.to).label}`, "human", { round: x.stageId, to: m.to }));
      notify(c, m.to);
    });
    const name = nextClients.find((c) => c.id === clientId)?.name;
    toast(`${name}: interview process saved${moves.length ? `, ${moves.length} candidate(s) moved` : ""}`);
  };

  const setClientNotify = async (clientId, channel, value) => {
    const key = channel === "whatsapp" ? "notifyWhatsApp" : "notifyEmail";
    const saved = await api.updateClient(clientId, { [key]: value });
    commitClients(clRef.current.map((c) => (c.id === clientId ? { ...c, [key]: saved[key] } : c)));
    const name = clRef.current.find((c) => c.id === clientId)?.name;
    toast(`${name}: ${CHANNELS[channel].label} notifications ${value ? "on" : "off"}`);
  };

  const createClient = async (name) => {
    const client = { id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + "-" + uid().slice(0, 3), name, industry: "New client", rounds: [], notifyWhatsApp: true, notifyEmail: true };
    const saved = await api.createClient(client);
    commitClients([...clRef.current, saved]);
    toast(`${name} added. Now add its interview rounds.`);
    return saved.id;
  };

  const actions = { reload, replace: replaceCandidate, markDocuments, runAI, scheduleInterview, cancelInterview, openSchedule: (id) => setScheduleId(id), passHuman, nudge, reject, advance, moveTo, addRoundToCandidate, sendAssignment, scoreRound };
  const selected = candidates.find((c) => c.id === selectedId);
  const unread = notifs.filter((n) => !n.read).length;
  const reminderData = buildReminderData();
  const remindersDue = reminderData.pending.filter((p) => p.overdue || p.status === "due").length;

  const NAV = [
    { id: "dashboard", label: "Dashboard", icon: LayoutDashboard },
    { id: "pipeline", label: "Pipeline", icon: Users },
    { id: "interview", label: "AI Interview Room", icon: Video },
    { id: "notifications", label: "Notifications", icon: Bell, badge: unread },
    { id: "reminders", label: "Reminders", icon: AlarmClock, badge: remindersDue },
    { id: "clients", label: "Client Settings", icon: Building2 },
    { id: "automation", label: "AI Automation", icon: Settings },
    { id: "portal", label: "Candidate Portal", icon: UserCircle },
  ];

  return (
    <div className="lc-root min-h-[80vh] flex rounded-2xl overflow-hidden border border-slate-200 bg-slate-50 text-slate-900">

      <main className="flex-1 min-w-0 flex flex-col">
        <header className="h-16 bg-white border-b border-slate-200 flex items-center px-6 gap-4">
          <h1 className="font-semibold text-lg flex items-center gap-3"><span className="lc-title-icon">{(() => { const I = { pipeline: Users, interview: Video, notifications: Bell, automation: Bot, portal: UserCircle, clients: Settings, dashboard: LayoutDashboard }[view] || Sparkles; return <I size={18} />; })()}</span>{NAV.find((n) => n.id === view)?.label}</h1>
          <div className="flex-1" />
          <span className="text-sm text-slate-600">AI Autopilot</span>
          <Toggle on={settings.autopilot} onChange={(v) => setSettings({ ...settings, autopilot: v })} />
        </header>

        <div className="flex-1 overflow-auto p-6">
          {!ready ? <div className="text-sm text-slate-500">Loading…</div> : <>
          {view === "dashboard" && <Dashboard candidates={candidates} clients={clients} notifs={notifs} open={setSelectedId} go={setView} runAutopilot={runAutopilot} />}
          {view === "pipeline" && <ImportBox clients={clients} candidates={candidates} onDone={reload} />}
          {view === "pipeline" && <Pipeline candidates={candidates} clients={clients} open={setSelectedId} openProfile={setProfileId} runAutopilot={runAutopilot} />}
          {view === "interview" && <InterviewRoom candidates={candidates} settings={settings} initialId={interviewId} onSubmit={submitInterview} />}
          {view === "notifications" && <Notifications notifs={notifs} setNotifs={setNotifs} />}
          {view === "reminders" && <RemindersPage data={reminderData} onSendNow={sendReminderNow} onRunNow={runReminderCheckNow} onSaveSettings={saveReminderSettings} openCandidate={setSelectedId} go={setView} />}
          {view === "clients" && <ClientSettings clients={clients} candidates={candidates} onSave={saveClientRounds} onCreate={createClient} onToggleNotify={setClientNotify} onSaveRecruiter={saveRecruiter} onSavePrep={savePrep} />}
          {view === "automation" && <Automation settings={settings} setSettings={setSettings} clients={clients} go={setView} />}
          {view === "portal" && <Portal onAddRole={() => setView("clients")} candidates={candidates} clients={clients} notifs={notifs} onApply={applyNew} tools={settings.tools} onTogglePrep={togglePrepItem} />}
          </>}
        </div>
      </main>

      {profileId && candidates.find((c) => c.id === profileId) && (
        <ProfileModal c={candidates.find((c) => c.id === profileId)} clients={clients} notifs={notifs.filter((n) => n.cid === profileId)}
          onClose={() => setProfileId(null)}
          onManage={() => { setSelectedId(profileId); setProfileId(null); }} />
      )}

      {scheduleId && candidates.find((c) => c.id === scheduleId) && (() => {
        const sc = candidates.find((c) => c.id === scheduleId);
        return <ScheduleModal c={sc} round={R(sc.stageId).label} onClose={() => setScheduleId(null)}
          onConfirm={async (m) => { await scheduleInterview(sc.id, m); setScheduleId(null); }} />;
      })()}

      {selected && (
        <Drawer c={selected} onReload={reload} onGenerateAIFeedback={generateRoundFeedback} onSendFeedbackEmail={sendFeedbackEmail} onSaveHints={saveFeedbackHints} onSendMessage={sendManual} onSaveFeedback={saveFeedback} onDeleteFeedback={deleteFeedback} openProfile={() => { setProfileId(selected.id); setSelectedId(null); }} clients={clients} notifs={notifs.filter((n) => n.cid === selected.id)} actions={actions}
          onClose={() => setSelectedId(null)}
          goInterview={() => { setInterviewId(selected.id); setSelectedId(null); setView("interview"); }} />
      )}

      <div className="fixed bottom-5 right-5 space-y-2 z-50">
        {toasts.map((t) => (
          <div key={t.id} className={`flex items-center gap-2 px-4 py-3 rounded-xl shadow-lg text-sm text-white ${t.tone === "rose" ? "bg-rose-600" : t.tone === "muted" ? "bg-slate-600" : "bg-slate-900"}`}>
            <Send size={14} /> {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

/* Board / funnel columns, built live from every client's saved rounds (nothing hardcoded).
   Rounds with the same name across clients share a column; each client's order is preserved. */
const columnsFor = (clients, candidates) => {
  const lockedCol = (id) => ({ key: id, ...R(id), match: (c) => c.stageId === id });
  const groups = [];
  const addSeq = (ids) => {
    let prev = null;
    ids.forEach((id) => {
      const r = R(id); const k = norm(r.label);
      let at = groups.findIndex((g) => g.key === k);
      if (at < 0) {
        const pi = prev == null ? -1 : groups.findIndex((g) => g.key === prev);
        groups.splice(pi + 1, 0, { key: k, ...r, match: (c) => !isLocked(c.stageId) && norm(R(c.stageId).label) === k });
      }
      prev = k;
    });
  };
  clients.forEach((cl) => addSeq(cl.rounds.map((r) => r.id)));
  candidates.forEach((c) => addSeq(pipelineFor(c, clients).filter((id) => !isLocked(id))));
  return [...START.map(lockedCol), ...groups, ...END.map(lockedCol)];
};

/* ------------------------------------------------------------------ */
/*  DASHBOARD                                                          */
/* ------------------------------------------------------------------ */

function Dashboard({ candidates, clients, notifs, open, go, runAutopilot }) {
  const scoped = candidates;
  const active = scoped.filter((c) => c.status === "active");
  const feed = scoped.flatMap((c) => c.history.map((h) => ({ ...h, c }))).sort((a, b) => (a.t < b.t ? 1 : -1)).slice(0, 8);
  const attention = active.filter((c) => R(c.stageId).owner === "Human" && !c.scheduled);
  const cols = columnsFor(clients, candidates);
  const max = Math.max(1, ...cols.map((col) => active.filter(col.match).length));
  const kpis = [
    { label: "Active candidates", value: active.length, icon: Users, sub: `${scoped.length} total` },
    { label: "Handled by AI", value: `${Math.round((active.filter((c) => R(c.stageId).owner === "AI").length / Math.max(active.length, 1)) * 100)}%`, icon: Bot, sub: "of active pipeline" },
    { label: "Avg. time to hire", value: "9.4 d", icon: Clock, sub: "↓ 62% vs manual" },
    { label: "Notifications sent", value: notifs.length, icon: Send, sub: "email · WhatsApp · in-app" },
  ];

  return (
    <div className="space-y-6">
      <div className="rounded-2xl p-6 bg-gradient-to-r from-violet-600 to-fuchsia-600 text-white flex items-center justify-between">
        <div>
          <div className="text-sm opacity-80">Good afternoon, Riya</div>
          <div className="text-2xl font-semibold mt-1">AI handled {feed.filter((f) => f.by === "ai").length} lifecycle events today</div>
          <div className="text-sm opacity-80 mt-1">{attention.length} candidates are waiting on a human round.</div>
        </div>
        <div className="flex gap-2">
          <Btn variant="ghost" onClick={() => go("pipeline")}>Open pipeline <ArrowRight size={14} /></Btn>
          <button data-plain onClick={runAutopilot} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium bg-white/15 hover:bg-white/25"><Zap size={14} />Run AI cycle</button>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-4">
        {kpis.map((k) => (
          <Card key={k.label} className="p-5">
            <div className="flex items-center justify-between text-slate-500 text-sm">{k.label}<k.icon size={16} /></div>
            <div className="text-3xl font-semibold mt-2">{k.value}</div>
            <div className="text-xs text-slate-500 mt-1">{k.sub}</div>
          </Card>
        ))}
      </div>

      <div className="grid grid-cols-3 gap-4">
        <Card className="p-5 col-span-2">
          <div className="font-semibold mb-4 flex items-center gap-2"><TrendingUp size={16} />Lifecycle funnel</div>
          <div className="space-y-3">
            {cols.map((col) => {
              const n = active.filter(col.match).length;
              return (
                <div key={col.key} className="flex items-center gap-3">
                  <div className="w-44 text-sm text-slate-600 truncate">{col.label}</div>
                  <div className="flex-1 h-7 bg-slate-100 rounded-lg overflow-hidden">
                    <div className={`h-full rounded-lg flex items-center px-2 text-xs font-medium text-white ${col.owner === "AI" ? "bg-violet-500" : "bg-amber-500"}`}
                      style={{ width: `${Math.max((n / max) * 100, n ? 8 : 0)}%`, transition: "width .5s" }}>{n || ""}</div>
                  </div>
                  <OwnerBadge owner={col.owner} />
                </div>
              );
            })}
          </div>
        </Card>

        <Card className="p-5">
          <div className="font-semibold mb-4 flex items-center gap-2"><UserCheck size={16} />Needs human action</div>
          {attention.length === 0 && <div className="text-sm text-slate-500">All clear. AI has everything covered.</div>}
          <div className="space-y-2">
            {attention.map((c) => (
              <button data-plain key={c.id} onClick={() => open(c.id)} className="w-full flex items-center gap-3 p-2 rounded-xl hover:bg-slate-50 text-left">
                <Avatar name={c.name} size={32} />
                <div className="flex-1 min-w-0"><div className="text-sm font-medium">{c.name}</div><div className="text-xs text-slate-500">{R(c.stageId).label} · not scheduled</div></div>
                <ChevronRight size={16} className="text-slate-400" />
              </button>
            ))}
          </div>
        </Card>
      </div>

      <Card className="p-5">
        <div className="font-semibold mb-4 flex items-center gap-2"><Activity size={16} />Live activity</div>
        <div className="divide-y divide-slate-100">
          {feed.map((f, i) => (
            <button data-plain key={i} onClick={() => open(f.c.id)} className="w-full flex items-center gap-3 py-2.5 text-left hover:bg-slate-50 px-2 rounded-lg">
              <div className={`w-7 h-7 rounded-lg flex items-center justify-center ${f.by === "ai" ? "bg-violet-100 text-violet-600" : "bg-amber-100 text-amber-600"}`}>{f.by === "ai" ? <Bot size={14} /> : <UserCheck size={14} />}</div>
              <div className="flex-1 text-sm"><span className="font-medium">{f.c.name}</span> <span className="text-slate-600">· {f.text}</span></div>
              <div className="text-xs text-slate-400">{f.t}</div>
            </button>
          ))}
        </div>
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  PIPELINE                                                           */
/* ------------------------------------------------------------------ */

function Pipeline({ candidates, clients, open, openProfile, runAutopilot }) {
  const [q, setQ] = useState("");
  const [role, setRole] = useState("All");
  const [layout, setLayout] = useState("board");
  /* Focused column: its key, or null for the normal layout. Layout only; no candidate data changes. */
  const [focus, setFocus] = useState(null);
  const boardRef = useRef(null);
  const [boardW, setBoardW] = useState(0);
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const measure = () => setBoardW(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") { window.addEventListener("resize", measure); return () => window.removeEventListener("resize", measure); }
    const ro = new ResizeObserver(measure); ro.observe(el); return () => ro.disconnect();
  }, [layout]);
  const list = candidates.filter((c) => (role === "All" || c.role === role) && c.name.toLowerCase().includes(q.toLowerCase()));
  const cols = [
    ...columnsFor(clients, candidates).map((col) => ({ ...col, items: list.filter((c) => c.status !== "rejected" && col.match(c)) })),
    { key: "rejected", label: "Closed", owner: "AI", tool: "Feedback sent", items: list.filter((c) => c.status === "rejected") },
  ];
  const latest = (c) => { const v = Object.values(c.scores); return v.length ? v[v.length - 1] : null; };
  const clientName = (id) => clients.find((c) => c.id === id)?.name || "";
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  /* A focused round removed in Client Settings falls back to the normal layout. */
  const focused = cols.some((col) => col.key === focus) ? focus : null;
  const toggleFocus = (key) => setFocus((f) => (f === key ? null : key));
  /* Focused layout: the focused column sits on the left and fills the width; every collapsed column follows on the right in its original order. */
  const COL_W = 256, MINI_W = 44, GAP = 12, MINI_GAP = 8, FOCUS_MIN = 320;
  const focusW = Math.max(FOCUS_MIN, boardW - (cols.length - 1) * (MINI_W + MINI_GAP));
  const colRefs = useRef({});
  const lastLeft = useRef({});
  /* Slide columns to their new places (FLIP) so the reorder animates instead of jumping. */
  useLayoutEffect(() => {
    const els = colRefs.current, prev = lastLeft.current, next = {};
    Object.entries(els).forEach(([k, el]) => { if (el?.getBoundingClientRect) next[k] = el.getBoundingClientRect().left; });
    Object.entries(els).forEach(([k, el]) => {
      const dx = prev[k] != null && next[k] != null ? prev[k] - next[k] : 0;
      if (!el || !dx || !el.animate) return;
      el.animate([{ transform: `translateX(${dx}px)` }, { transform: "translateX(0)" }], { duration: 300, easing: "ease-out" });
    });
    lastLeft.current = next;
  }, [focused]);
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    /* Collapsed columns start at the left edge; scroll only if the screen is too narrow to fit everything. */
    el.scrollTo?.({ left: focused ? 0 : el.scrollLeft, behavior: "smooth" });
  }, [focused]);

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-xl px-3 py-2 w-72">
          <Search size={16} className="text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search candidates" className="outline-none text-sm flex-1 bg-transparent" />
        </div>
        <select value={role} onChange={(e) => setRole(e.target.value)} className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm">
          <option>All</option>{[...new Set(JOBS.map((j) => j.role))].map((r) => <option key={r}>{r}</option>)}
        </select>
        <div className="flex gap-1 bg-white border border-slate-200 p-1 rounded-xl">
          {[["board", "Board", LayoutGrid], ["list", "All profiles", List]].map(([k, l, I]) => (
            <button data-plain key={k} onClick={() => setLayout(k)} className={`px-3 py-1 text-sm rounded-lg flex items-center gap-1.5 ${layout === k ? "bg-slate-900 text-white" : "text-slate-600"}`}><I size={14} />{l}</button>
          ))}
        </div>
        <div className="flex-1" />
        <Btn onClick={runAutopilot}><Zap size={14} />Run AI autopilot cycle</Btn>
      </div>
      <div className="text-xs text-slate-500 flex items-center gap-1"><Building2 size={12} />
        {layout === "board" ? (focused ? "Click the focused column's exit-focus button to show all columns at normal width, or click a column on the right to expand it." : "Click the expand button in a column header to focus on that stage. Click a candidate to open their full profile. Columns update automatically from the interview rounds saved in Client Settings.") : `${list.length} candidate${list.length === 1 ? "" : "s"}. Click a row to open their full profile.`}
      </div>

      {layout === "board" ? (
        <div ref={boardRef} data-testid="pipeline-board" style={{ gap: focused ? MINI_GAP : GAP }} className="flex overflow-x-auto pb-4 items-stretch">
          {cols.map((col, i) => {
            const isFocus = focused === col.key, mini = !!focused && !isFocus;
            const width = isFocus ? focusW : mini ? MINI_W : COL_W;
            const order = isFocus ? -1 : i; /* focused column first (left); collapsed ones follow on the right in their original order */
            if (mini) return (
              <div key={col.key} ref={(el) => (colRefs.current[col.key] = el)} data-col={col.key} data-state="collapsed"
                onClick={() => toggleFocus(col.key)} title={`${col.label} · ${col.items.length} candidate${col.items.length === 1 ? "" : "s"}. Click to expand.`}
                style={{ width, order, minHeight: "16rem" }} className="shrink-0 bg-slate-100 hover:bg-slate-200 rounded-xl py-3 flex flex-col items-center gap-2 overflow-hidden cursor-pointer transition-all duration-300 ease-out">
                <button data-plain type="button" data-expand onClick={(e) => { e.stopPropagation(); toggleFocus(col.key); }} aria-expanded={false}
                  aria-label={`Expand ${col.label}, ${col.items.length} candidate${col.items.length === 1 ? "" : "s"}`} title={`Expand ${col.label}`}
                  className="w-7 h-7 rounded-lg bg-white text-slate-500 hover:text-violet-700 hover:bg-violet-50 flex items-center justify-center transition"><Maximize2 size={13} /></button>
                <span data-count style={{ minWidth: "1.5rem" }} className="text-xs bg-white rounded-full px-1.5 py-0.5 text-slate-600 font-medium text-center">{col.items.length}</span>
                {col.key !== "rejected" && <span className={`w-2 h-2 rounded-full ${col.owner === "AI" ? "bg-violet-500" : "bg-amber-500"}`} title={col.owner === "AI" ? "AI-run stage" : "Human stage"} />}
                <span className="text-sm font-semibold text-slate-700 whitespace-nowrap" style={{ writingMode: "vertical-rl", transform: "rotate(180deg)" }}>{col.label}</span>
              </div>
            );
            return (
              <div key={col.key} ref={(el) => (colRefs.current[col.key] = el)} data-col={col.key} data-state={isFocus ? "expanded" : "normal"}
                style={{ width, order }} className={`shrink-0 rounded-2xl p-3 overflow-hidden transition-all duration-300 ease-out ${isFocus ? "bg-violet-50/60 ring-2 ring-violet-400" : "bg-slate-100"}`}>
                <div>
                  <div className="flex items-center justify-between mb-1 gap-2">
                    <div className="text-sm font-semibold truncate flex items-center gap-1.5">{col.label}
                      {isFocus && <span data-focus-badge className="text-xs font-medium bg-violet-600 text-white rounded-full px-2 py-0.5">Focused</span>}</div>
                    <span className="flex items-center gap-1.5 shrink-0">
                      <span data-count className="text-xs bg-white rounded-full px-2 py-0.5 text-slate-600">{col.items.length}</span>
                      <button data-plain type="button" data-expand onClick={() => toggleFocus(col.key)} aria-expanded={isFocus}
                        title={isFocus ? "Exit focus: show all columns at normal width" : `Expand ${col.label}`}
                        aria-label={isFocus ? `Exit focus on ${col.label} and show all columns` : `Expand ${col.label}`}
                        className={`w-7 h-7 rounded-lg flex items-center justify-center transition ${isFocus ? "bg-violet-600 text-white hover:bg-violet-700" : "bg-white text-slate-500 hover:text-violet-700 hover:bg-violet-50"}`}>
                        {isFocus ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                      </button>
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 mb-3">
                    {col.key !== "rejected" && <OwnerBadge owner={col.owner} />}
                    <span className="text-xs text-slate-500 truncate">{col.tool}</span>
                  </div>
                </div>
                <div className={isFocus ? "grid gap-3" : "space-y-2"} style={isFocus ? { gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))" } : undefined}>
                  {col.items.map((c) => (
                  <div key={c.id} role="button" tabIndex={0} onClick={() => openProfile(c.id)} onKeyDown={(e) => e.key === "Enter" && openProfile(c.id)}
                    className="cursor-pointer w-full text-left bg-white rounded-xl p-3 border border-slate-200 hover:border-violet-300 hover:shadow-sm transition">
                    <div className="flex items-center gap-2">
                      <Avatar name={c.name} size={28} />
                      <div className="min-w-0 flex-1"><div className="text-sm font-medium truncate">{c.name}</div><div className="text-xs text-slate-500 truncate">{c.role} · {getProfile(c).experienceYears} yrs</div></div>
                    </div>
                    <div className="flex items-center gap-1.5 mt-2.5 flex-wrap">
                      <span className="text-xs px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600">{clientName(c.clientId)}</span>
                      {latest(c) != null && <span className={`text-xs px-1.5 py-0.5 rounded-md font-medium ${latest(c) >= 65 ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-700"}`}>AI {latest(c)}</span>}
                      {c.scheduled && <span className={`text-xs px-1.5 py-0.5 rounded-md flex items-center gap-1 ${c.meeting ? MEETING_PLATFORMS[c.meeting.platform].chip : "bg-amber-50 text-amber-700"}`}>{c.meeting ? <Video size={10} /> : <Calendar size={10} />}{c.meeting ? `${MEETING_PLATFORMS[c.meeting.platform].short} · ` : ""}{c.scheduled.split("·")[0]}</span>}
                      {c.assignment?.sent && <span className="text-xs px-1.5 py-0.5 rounded-md bg-sky-50 text-sky-700">Due {c.assignment.due}</span>}
                      {c.status === "hired" && <span className="text-xs px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-700">Hired</span>}
                    </div>
                    <div className="flex items-center gap-3 mt-2.5 pt-2 border-t border-slate-100">
                      <button data-plain onClick={stop(() => openProfile(c.id))} className="text-xs text-violet-700 font-medium flex items-center gap-1 hover:underline"><UserCircle size={12} />View profile</button>
                      <button data-plain onClick={stop(() => open(c.id))} className="text-xs text-slate-500 flex items-center gap-1 hover:text-slate-800"><Settings size={12} />Manage</button>
                    </div>
                  </div>
                ))}
                  {col.items.length === 0 && <div className={`text-xs text-slate-400 text-center py-4 ${isFocus ? "col-span-full" : ""}`}>{isFocus ? "No candidates in this stage." : "Empty"}</div>}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <Card className="overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 text-left">
              <tr>{["Candidate", "Applied role", "Experience", "Location", "Current stage", "Status", "Applied", "Score", ""].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {list.map((c) => {
                const p = getProfile(c);
                return (
                  <tr key={c.id} onClick={() => openProfile(c.id)} className="cursor-pointer hover:bg-violet-50/40">
                    <td className="px-4 py-3"><div className="flex items-center gap-2.5"><Avatar name={c.name} size={30} /><div className="min-w-0"><div className="font-medium">{c.name}</div><div className="text-xs text-slate-500">{c.email}</div></div></div></td>
                    <td className="px-4 py-3"><div>{c.role}</div><div className="text-xs text-slate-500">{clientName(c.clientId)}</div></td>
                    <td className="px-4 py-3"><div>{p.experienceYears} yrs</div><div className="text-xs text-slate-500 truncate">{p.currentCompany}</div></td>
                    <td className="px-4 py-3 text-slate-600">{p.location}</td>
                    <td className="px-4 py-3">{c.status === "hired" ? "Hired" : R(c.stageId).label}</td>
                    <td className="px-4 py-3"><StatusPill c={c.status === "active" ? { ...c, status: "active" } : c} /></td>
                    <td className="px-4 py-3 text-slate-600">{c.applied}</td>
                    <td className="px-4 py-3">{latest(c) ?? "–"}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button data-plain onClick={stop(() => openProfile(c.id))} className="text-xs text-violet-700 font-medium hover:underline mr-3">View profile</button>
                      <button data-plain onClick={stop(() => open(c.id))} className="text-xs text-slate-500 hover:text-slate-800">Manage</button>
                    </td>
                  </tr>
                );
              })}
              {list.length === 0 && <tr><td colSpan={9} className="px-4 py-8 text-center text-slate-400">No candidates match your search.</td></tr>}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  CANDIDATE PROFILE                                                  */
/* ------------------------------------------------------------------ */

const resumeHtml = (c, p, clientName) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${c.name} – Resume</title>
<style>body{font-family:Inter,system-ui,sans-serif;max-width:760px;margin:40px auto;color:#0f172a;line-height:1.5}h1{margin:0}h2{font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#7c3aed;border-bottom:1px solid #e2e8f0;padding-bottom:4px;margin-top:24px}.muted{color:#64748b;font-size:14px}ul{margin:4px 0 12px 18px;padding:0}</style></head><body>
<h1>${c.name}</h1><div class="muted">${p.currentTitle} · ${p.location} · ${c.email} · ${c.phone} · ${p.linkedin}</div>
<h2>Summary</h2><p>${p.summary}</p>
<h2>Experience</h2>${p.work.map((w) => `<div><b>${w.title}</b>, ${w.company} <span class="muted">(${w.from} – ${w.to})</span><ul>${w.points.map((x) => `<li>${x}</li>`).join("")}</ul></div>`).join("")}
<h2>Education</h2>${p.education.map((e) => `<div><b>${e.degree}</b>, ${e.school} <span class="muted">(${e.year})</span></div>`).join("")}
<h2>Skills</h2><p>${p.skills.join(" · ")}</p>
<h2>Languages</h2><p>${p.languages.join(", ")}</p>
<p class="muted" style="margin-top:32px">Applied for ${c.role}${clientName ? ` at ${clientName}` : ""} via TalentFlow AI.</p></body></html>`;

const InfoRow = ({ label, value }) => (
  <div className="flex justify-between gap-4 py-2 border-b border-slate-100 last:border-0 text-sm">
    <span className="text-slate-500 shrink-0">{label}</span><span className="text-slate-800 text-right break-all">{value || "–"}</span>
  </div>
);

function ProfileModal({ c, clients, notifs = [], onClose, onManage }) {
  const [tab, setTab] = useState("overview");
  const [viewRound, setViewRound] = useState(c.stageId);
  useEffect(() => { setViewRound(c.stageId); }, [c.id, c.stageId]);
  const p = getProfile(c);
  const client = clients.find((x) => x.id === c.clientId);
  const pipe = pipelineFor(c, clients);
  const stepNo = pipe.indexOf(c.stageId) + 1;
  const scored = pipe.filter((r) => !isLocked(r) && c.scores[r] != null);
  const avg = scored.length ? Math.round(scored.reduce((a, r) => a + c.scores[r], 0) / scored.length) : null;

  useEffect(() => { setTab("overview"); }, [c.id]);
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const download = () => {
    if (hasResume(c.profile?.resumeFile)) return downloadResume(c);
    try {
      const blob = new Blob([resumeHtml(c, p, client?.name)], { type: "text/html" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = p.resumeFile.replace(/\.pdf$/i, ".html");
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) { /* downloads can be blocked in sandboxed previews */ }
  };

  const TABS = [["overview", "Overview"], ["experience", "Experience"], ["resume", "Resume"], ["activity", "Activity"]];

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center p-6">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <div className="relative bg-white rounded-2xl shadow-2xl w-full max-w-5xl flex flex-col overflow-hidden" style={{ height: "88vh" }}>
        {/* header */}
        <div className="p-6 border-b border-slate-200 flex items-start gap-4">
          <Avatar name={c.name} size={60} />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap"><div className="text-xl font-semibold">{c.name}</div><StatusPill c={c} /></div>
            <div className="text-sm text-slate-600 mt-0.5">{p.currentTitle} at {p.currentCompany} · {p.experienceYears} yrs experience</div>
            <div className="flex items-center gap-3 mt-2 text-xs text-slate-500 flex-wrap">
              <span className="flex items-center gap-1"><Briefcase size={12} />Applied for <b className="text-slate-700">{c.role}</b>{client ? ` · ${client.name}` : ""}</span>
              <span className="flex items-center gap-1"><Mail size={12} />{c.email}</span>
              <span className="flex items-center gap-1"><Smartphone size={12} />{c.phone}</span>
              <span className="flex items-center gap-1"><MapPin size={12} />{p.location}</span>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Btn variant="ghost" onClick={download}><Download size={14} />Download resume</Btn>
            <Btn onClick={onManage}><Settings size={14} />Manage application</Btn>
            <button data-plain onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100" title="Close"><X size={18} /></button>
          </div>
        </div>

        <div className="px-6 border-b border-slate-200 flex gap-1">
          {TABS.map(([k, l]) => (
            <button data-plain key={k} onClick={() => setTab(k)} className={`px-3 py-2.5 text-sm border-b-2 -mb-px ${tab === k ? "border-violet-600 text-violet-700 font-medium" : "border-transparent text-slate-500 hover:text-slate-800"}`}>{l}</button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-6 bg-slate-50">
          {tab === "overview" && (
            <div className="grid grid-cols-3 gap-4">
              <div className="col-span-2 space-y-4">
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-3 flex items-center gap-2"><Activity size={14} />Application status</div>
                  <div className="grid grid-cols-4 gap-3 mb-4">
                    {[["Current stage", c.status === "hired" ? "Hired" : R(c.stageId).label], ["Step", `${stepNo} of ${pipe.length}`], ["Applied", c.applied], ["Avg. score", avg ?? "–"]].map(([l, v]) => (
                      <div key={l} className="bg-slate-50 rounded-xl p-3"><div className="text-xs text-slate-500">{l}</div><div className="text-sm font-semibold mt-0.5 truncate">{v}</div></div>
                    ))}
                  </div>
                  <RoundStepper c={c} p={pipe} selected={viewRound} onSelect={setViewRound} />
                  <MeetingCard c={c} round={R(c.stageId).label} />
                  {c.assignment?.sent && <div className="mt-3 text-sm bg-sky-50 text-sky-800 rounded-xl px-3 py-2 flex items-center gap-2"><ClipboardList size={14} />{R(c.stageId).label} due {c.assignment.due}</div>}
                  <div className="text-xs text-slate-500 mt-3">Last update: {c.history[0]?.text} · {c.history[0]?.t}</div>
                </Card>
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-2">Summary</div>
                  <p className="text-sm text-slate-600 leading-relaxed">{p.summary}</p>
                  <div className="font-semibold text-sm mt-4 mb-2">Skills</div>
                  <div className="flex flex-wrap gap-1.5">{p.skills.map((s) => <span key={s} className="text-xs bg-violet-50 text-violet-700 rounded-full px-2.5 py-1">{s}</span>)}</div>
                </Card>
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-3 flex items-center gap-2"><Sparkles size={14} className="text-violet-600" />Scorecard</div>
                  <div className="grid grid-cols-2 gap-x-6 gap-y-3">
                    {pipe.filter((r) => !isLocked(r)).map((r) => <ScoreBar key={r} label={R(r).label} value={c.scores[r]} />)}
                  </div>
                </Card>
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-3 flex items-center gap-2"><ClipboardList size={14} className="text-violet-600" />Round feedback</div>
                  <RoundFeedback c={c} clients={clients} round={viewRound} readOnly />
                </Card>
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-3 flex items-center gap-2"><Sparkles size={14} className="text-violet-600" />AI candidate feedback</div>
                  <AIFeedbackCard c={c} clients={clients} round={viewRound} readOnly />
                </Card>
                <Card className="p-5 !pt-2">
                  <CommHistory c={c} clients={clients} notifs={notifs} round={viewRound} />
                </Card>
              </div>
              <div className="space-y-4">
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-1">Personal details</div>
                  <InfoRow label="Full name" value={c.name} />
                  <InfoRow label="Email" value={c.email} />
                  <InfoRow label="Phone" value={c.phone} />
                  <InfoRow label="Location" value={p.location} />
                  <InfoRow label="LinkedIn" value={p.linkedin} />
                  <InfoRow label="Languages" value={p.languages.join(", ")} />
                </Card>
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-1">Application</div>
                  <InfoRow label="Applied role" value={c.role} />
                  <InfoRow label="Client" value={client?.name} />
                  <InfoRow label="Source" value={p.source} />
                  <InfoRow label="Experience" value={`${p.experienceYears} years`} />
                  <InfoRow label="Notice period" value={p.noticePeriod} />
                  <InfoRow label="Work mode" value={p.workMode} />
                </Card>
                <Card className="p-4">
                  <button data-plain onClick={() => setTab("resume")} className="w-full flex items-center gap-3 text-left">
                    <div className="w-10 h-10 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center"><FileText size={18} /></div>
                    <div className="flex-1 min-w-0"><div className="text-sm font-medium truncate">{p.resumeName || p.resumeFile}</div><div className="text-xs text-slate-500">Parsed by IntakeBot · click to view</div></div>
                    <ChevronRight size={16} className="text-slate-400" />
                  </button>
                </Card>
              </div>
            </div>
          )}

          {tab === "experience" && (
            <div className="grid grid-cols-3 gap-4">
              <Card className="col-span-2 p-5">
                <div className="font-semibold text-sm mb-4 flex items-center gap-2"><Briefcase size={14} />Work experience · {p.experienceYears} years</div>
                <div className="relative pl-6">
                  <div className="absolute left-2.5 top-1 bottom-1 w-px bg-slate-200" />
                  {p.work.map((w, i) => (
                    <div key={i} className="relative mb-5 last:mb-0">
                      <div className={`absolute -left-6 top-0.5 w-5 h-5 rounded-full flex items-center justify-center ${i === 0 ? "bg-violet-600 text-white" : "bg-slate-200 text-slate-500"}`}><Briefcase size={10} /></div>
                      <div className="text-sm font-semibold">{w.title}</div>
                      <div className="text-sm text-slate-600">{w.company} · <span className="text-slate-400">{w.from} – {w.to}</span></div>
                      <ul className="mt-1.5 space-y-1">{w.points.map((pt, k) => <li key={k} className="text-sm text-slate-600 flex gap-2"><span className="text-slate-300">•</span>{pt}</li>)}</ul>
                    </div>
                  ))}
                </div>
              </Card>
              <div className="space-y-4">
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-3 flex items-center gap-2"><GraduationCap size={14} />Education</div>
                  {p.education.map((e, i) => <div key={i}><div className="text-sm font-medium">{e.degree}</div><div className="text-sm text-slate-500">{e.school} · {e.year}</div></div>)}
                </Card>
                <Card className="p-5">
                  <div className="font-semibold text-sm mb-3">Skills</div>
                  <div className="flex flex-wrap gap-1.5">{p.skills.map((s) => <span key={s} className="text-xs bg-violet-50 text-violet-700 rounded-full px-2.5 py-1">{s}</span>)}</div>
                </Card>
              </div>
            </div>
          )}

          {tab === "resume" && (
            <div>
              <div className="flex items-center gap-2 mb-3">
                <FileText size={16} className="text-rose-600" /><span className="text-sm font-medium">{p.resumeName || p.resumeFile}</span>
                <span className="text-xs text-slate-500">· parsed by IntakeBot</span>
                <div className="flex-1" />
                <Btn variant="ghost" onClick={download}><Download size={14} />Download</Btn>
              </div>
              <div className="bg-white mx-auto max-w-3xl shadow-sm border border-slate-200 rounded-lg p-10">
                <div className="text-2xl font-semibold">{c.name}</div>
                <div className="text-sm text-slate-500 mt-1">{p.currentTitle} · {p.location} · {c.email} · {c.phone} · {p.linkedin}</div>
                {[
                  ["Summary", <p className="text-sm text-slate-700">{p.summary}</p>],
                  ["Experience", p.work.map((w, i) => (
                    <div key={i} className="mb-3"><div className="text-sm"><b>{w.title}</b>, {w.company} <span className="text-slate-400">({w.from} – {w.to})</span></div>
                      <ul className="list-disc ml-5 text-sm text-slate-700">{w.points.map((pt, k) => <li key={k}>{pt}</li>)}</ul></div>
                  ))],
                  ["Education", p.education.map((e, i) => <div key={i} className="text-sm"><b>{e.degree}</b>, {e.school} <span className="text-slate-400">({e.year})</span></div>)],
                  ["Skills", <p className="text-sm text-slate-700">{p.skills.join(" · ")}</p>],
                  ["Languages", <p className="text-sm text-slate-700">{p.languages.join(", ")}</p>],
                ].map(([h, body]) => (
                  <div key={h} className="mt-6">
                    <div className="text-xs font-semibold tracking-wider uppercase text-violet-700 border-b border-slate-200 pb-1 mb-2">{h}</div>
                    {body}
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === "activity" && (
            <Card className="p-5">
              <div className="relative pl-6">
                <div className="absolute left-2.5 top-1 bottom-1 w-px bg-slate-200" />
                {c.history.map((h, i) => (
                  <div key={i} className="relative mb-4">
                    <div className={`absolute -left-6 top-0.5 w-5 h-5 rounded-full flex items-center justify-center ${h.by === "ai" ? "bg-violet-100 text-violet-600" : "bg-amber-100 text-amber-600"}`}>{h.by === "ai" ? <Bot size={11} /> : <UserCheck size={11} />}</div>
                    <div className="text-sm">{h.text}</div>
                    <div className="text-xs text-slate-400">{h.t} · {h.by === "ai" ? "AI agent" : "Recruiter"}</div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  ROUND FEEDBACK (shows only the selected round)                      */
/* ------------------------------------------------------------------ */

const RECOMMENDATIONS = {
  strongHire: { label: "Strong hire", chip: "bg-emerald-100 text-emerald-800" },
  hire: { label: "Hire", chip: "bg-emerald-50 text-emerald-700" },
  hold: { label: "On hold", chip: "bg-amber-50 text-amber-700" },
  noHire: { label: "No hire", chip: "bg-rose-50 text-rose-700" },
  strongNoHire: { label: "Strong no hire", chip: "bg-rose-100 text-rose-800" },
};
const MAX_FEEDBACK = 2000;
const validateFeedback = (f) => {
  if (!f.author?.trim()) return "Add the interviewer's name.";
  if (!(Number.isInteger(f.rating) && f.rating >= 1 && f.rating <= 5)) return "Give a rating from 1 to 5.";
  if (!RECOMMENDATIONS[f.recommendation]) return "Choose a recommendation.";
  if (!f.comment?.trim()) return "Write your feedback.";
  if (f.comment.length > MAX_FEEDBACK) return `Feedback can be up to ${MAX_FEEDBACK} characters.`;
  return null;
};

const Stars = ({ value, onChange, size = 16 }) => (
  <div className="flex items-center gap-0.5">
    {[1, 2, 3, 4, 5].map((n) => {
      const icon = <Star size={size} className={n <= value ? "text-amber-400" : "text-slate-300"} fill={n <= value ? "currentColor" : "none"} />;
      return onChange
        ? <button data-plain key={n} type="button" onClick={() => onChange(n)} title={`${n} / 5`}>{icon}</button>
        : <span key={n}>{icon}</span>;
    })}
  </div>
);

const EMPTY_FB = { author: "Riya Recruiter", rating: 0, recommendation: "", comment: "" };

function RoundFeedback({ c, clients, round, onSave, onDelete, readOnly = false }) {
  const p = pipelineFor(c, clients);
  const idx = c.status === "hired" ? p.length - 1 : p.indexOf(c.stageId);
  const r = round || c.stageId;
  const reached = p.indexOf(r) <= idx;
  const list = (c.feedback || {})[r] || [];
  const avg = list.length ? list.reduce((a, f) => a + f.rating, 0) / list.length : 0;
  const [form, setForm] = useState(null); // { id?, ...fields }
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setForm(null); setErr(""); }, [c.id, r]);

  const save = async () => {
    const f = { author: form.author.trim(), rating: form.rating, recommendation: form.recommendation, comment: form.comment.trim() };
    const e = validateFeedback(f);
    if (e) return setErr(e);
    setBusy(true); setErr("");
    try { await onSave(c.id, r, { ...f, id: form.id }); setForm(null); } catch (x) { setErr(x.message); }
    setBusy(false);
  };

  return (
    <div className="border border-slate-200 rounded-xl bg-white">
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-slate-100">
        <span className="text-sm font-medium flex-1 truncate">Round {p.indexOf(r) + 1}: {R(r).label}</span>
        {r === c.stageId && c.status === "active" && <span className="text-xs px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-700">Current</span>}
        {list.length > 0 ? <><Stars value={Math.round(avg)} size={12} /><span className="text-xs text-slate-500">{list.length}</span></> : <span className="text-xs text-slate-400">No feedback</span>}
      </div>
      <div className="p-3 space-y-3">
        {list.length === 0 && !form && <div className="text-xs text-slate-400">{reached ? "No feedback recorded for this round yet." : "This round hasn't started yet."}</div>}
        {list.map((f) => form && form.id === f.id ? null : (
          <div key={f.id} className="bg-slate-50 rounded-lg p-3">
            <div className="flex items-center gap-2 flex-wrap">
              <Avatar name={f.author} size={22} />
              <span className="text-sm font-medium">{f.author}</span>
              <Stars value={f.rating} size={12} />
              <span className={`text-xs px-1.5 py-0.5 rounded-md ${RECOMMENDATIONS[f.recommendation]?.chip}`}>{RECOMMENDATIONS[f.recommendation]?.label}</span>
              <div className="flex-1" />
              {!readOnly && (
                <>
                  <button data-plain onClick={() => { setForm({ id: f.id, author: f.author, rating: f.rating, recommendation: f.recommendation, comment: f.comment }); setErr(""); }} title="Edit feedback" className="p-1 rounded hover:bg-white text-slate-500"><Pencil size={13} /></button>
                  <button data-plain onClick={() => onDelete(c.id, r, f.id)} title="Delete feedback" className="p-1 rounded hover:bg-white text-rose-500"><Trash2 size={13} /></button>
                </>
              )}
            </div>
            <div className="text-sm text-slate-700 mt-2 whitespace-pre-wrap">{f.comment}</div>
            <div className="text-xs text-slate-400 mt-1.5">{fmtSent(f)}{f.edited ? " · edited" : ""}</div>
          </div>
        ))}
        {!readOnly && reached && (form ? (
          <div className="border border-violet-200 bg-violet-50/40 rounded-lg p-3 space-y-2">
            <div className="text-xs font-medium text-slate-600">{form.id ? "Edit feedback" : `Feedback for ${R(r).label}`}</div>
            <div className="flex items-center gap-3 flex-wrap">
              <input value={form.author} onChange={(e) => setForm({ ...form, author: e.target.value })} placeholder="Interviewer name" className="flex-1 min-w-32 border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white outline-none focus:border-violet-400" />
              <div className="flex items-center gap-1.5"><span className="text-xs text-slate-500">Rating</span><Stars value={form.rating} onChange={(n) => { setForm({ ...form, rating: n }); setErr(""); }} /></div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(RECOMMENDATIONS).map(([k, v]) => (
                <button data-plain key={k} onClick={() => { setForm({ ...form, recommendation: k }); setErr(""); }}
                  className={`text-xs px-2.5 py-1 rounded-lg border ${form.recommendation === k ? `${v.chip} border-transparent font-medium` : "border-slate-200 text-slate-500 bg-white"}`}>{v.label}</button>
              ))}
            </div>
            <textarea value={form.comment} maxLength={MAX_FEEDBACK} rows={4} onChange={(e) => { setForm({ ...form, comment: e.target.value }); setErr(""); }}
              placeholder="Strengths, concerns, examples from the interview…" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-violet-400" />
            {err && <div className="text-xs text-rose-600">{err}</div>}
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 flex-1">{form.comment.length}/{MAX_FEEDBACK}</span>
              <Btn variant="ghost" onClick={() => { setForm(null); setErr(""); }}>Cancel</Btn>
              <Btn disabled={busy} onClick={save}><Save size={14} />{busy ? "Saving…" : form.id ? "Save changes" : "Save feedback"}</Btn>
            </div>
          </div>
        ) : (
          <Btn variant="ghost" onClick={() => { setForm({ ...EMPTY_FB }); setErr(""); }}><Plus size={14} />Add feedback</Btn>
        ))}
      </div>
    </div>
  );
}

/* Clickable round numbers: pick a round to see only that round's communication and feedback. */
function RoundStepper({ c, p, selected, onSelect, className = "" }) {
  const sel = p.indexOf(selected);
  const selState = stepState(c, p, Math.max(sel, 0));
  const stateLabel = { done: "Completed", current: "Current round", rejected: "Closed in this round", skipped: "Not taken", upcoming: "Not reached yet" }[selState];
  return (
    <div className={className}>
      <div className="flex items-center">
        {p.map((s, i) => {
          const state = stepState(c, p, i);
          const isSel = s === selected;
          return (
            <React.Fragment key={s}>
              <button data-plain onClick={() => onSelect(s)} title={`Round ${i + 1}: ${R(s).label}${state === "skipped" ? " (not taken)" : ""}. Click to view this round.`}
                className={`w-6 h-6 rounded-full flex items-center justify-center text-xs shrink-0 transition hover:scale-110
                ${state === "rejected" ? "bg-rose-500 text-white" : state === "done" ? "bg-emerald-500 text-white" : state === "current" ? "bg-violet-600 text-white" : state === "skipped" ? "bg-slate-300 text-white" : "bg-slate-200 text-slate-500"}
                ${isSel ? "ring-2 ring-offset-2 ring-slate-900" : state === "current" ? "ring-4 ring-violet-100" : ""}`}>
                {state === "rejected" ? <X size={12} /> : state === "done" ? <CheckCircle2 size={12} /> : state === "skipped" ? <Minus size={12} /> : i + 1}
              </button>
              {i < p.length - 1 && <div className={`flex-1 h-0.5 ${state === "done" || state === "skipped" ? "bg-emerald-400" : "bg-slate-200"}`} />}
            </React.Fragment>
          );
        })}
      </div>
      <div className="mt-2 text-xs text-slate-500 flex items-center gap-1.5">
        <Eye size={12} />Viewing <b className="text-slate-800">Round {sel + 1}: {R(selected).label}</b> · {stateLabel}
        {selected !== c.stageId && <button data-plain onClick={() => onSelect(c.stageId)} className="ml-1 text-violet-700 hover:underline">Back to current round</button>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  COMMUNICATION (shows only the selected round)                      */
/*  Every message records the round the candidate was in when it was  */
/*  sent, so each round shows only its own messages.                   */
/* ------------------------------------------------------------------ */

const fmtSent = (n) => (n.at
  ? new Date(n.at).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })
  : n.time);

/* ------------------------------------------------------------------ */

/* Status of one round for a candidate, worked out from their saved record (stage, scores, schedule). */
const roundStatus = (c, p, r) => {
  const i = p.indexOf(r);
  const idx = c.status === "hired" ? p.length : p.indexOf(c.stageId);
  const rr = R(r);
  const score = c.scores?.[r];
  const pm = rr.passMark;
  if (i > idx) return { key: "pending", label: "Pending", detail: "The candidate hasn't reached this round yet." };
  if (i === idx) {
    if (c.status === "rejected") return { key: "failed", label: "Failed", detail: `${score != null ? `Scored ${score}/100${pm != null ? ` (pass mark ${pm})` : ""}. ` : ""}Application closed in this round.` };
    const P = c.meeting ? MEETING_PLATFORMS[c.meeting.platform] : null;
    const detail = r === "applied" ? "Application received. IntakeBot is reviewing the resume."
      : r === "offer" ? "Offer sent. Waiting for the candidate to accept and e-sign."
      : r === "onboarding" ? "Onboarding in progress: documents, welcome kit and day-1 plan."
      : rr.kind === "ai" ? `Waiting for the candidate to complete the ${rr.label}${pm != null ? ` (pass mark ${pm})` : ""}.`
      : rr.kind === "aiVideo" ? `Waiting for the candidate to complete the ${rr.label} in the AI Interview Room.`
      : rr.kind === "assignment" ? (c.assignment?.sent ? `Brief sent. Waiting for the candidate to submit (due ${c.assignment.due}).` : "Assignment brief not sent yet.")
      : c.scheduled ? `Interview scheduled for ${c.scheduled}${P ? ` on ${P.label}` : ""}. Result not recorded yet.` : "Interview not scheduled yet.";
    return { key: "progress", label: "In progress", detail };
  }
  if (isLocked(r)) return { key: "completed", label: "Completed", detail: r === "applied" ? "Application received and resume parsed." : r === "offer" ? "Offer accepted." : "Onboarding complete." };
  if (score == null) return { key: "skipped", label: "Not taken", detail: "The candidate moved past this point without taking this round." };
  if (rr.kind === "human") return { key: "passed", label: "Passed", detail: `Interview result recorded: ${score}/100.` };
  return { key: "passed", label: "Passed", detail: `Completed. Scored ${score}/100${pm != null ? ` (pass mark ${pm})` : ""}.` };
};
const STATUS_STYLE = {
  pending: "bg-slate-100 text-slate-600", progress: "bg-violet-100 text-violet-700", passed: "bg-emerald-100 text-emerald-700",
  completed: "bg-emerald-100 text-emerald-700", failed: "bg-rose-100 text-rose-700", skipped: "bg-slate-100 text-slate-500",
};
const fmtEvt = (e) => (e.at ? new Date(e.at).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }) : e.t);

/* ------------------------------------------------------------------ */
/*  ROUND ACTIVITY: data for the round-wise Communication section      */
/*   - sent messages: database (backend connected) or this session's   */
/*     sent-message log                                                */
/*   - status + stage updates: the candidate's saved record            */
/* ------------------------------------------------------------------ */

function useRoundActivity(c, clients, round, notifs) {
  const p = pipelineFor(c, clients);
  const r = round || c.stageId;
  const key = `${c.id}|${r}`;

  const [remote, setRemote] = useState(null); // { key, list } so one round's records never show under another
  const [loadErr, setLoadErr] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!API_BASE) return;
    let alive = true;
    setLoading(true); setLoadErr("");
    api.getCommunications(c.id, r)
      .then((data) => { if (alive) setRemote({ key, list: data.messages.map((m) => ({
        id: m.id, at: m.sentAt, manual: m.type !== "automatic", resent: m.type === "resent",
        title: m.email?.subject || m.subject || "", body: m.email?.body || m.whatsapp?.body || m.sms?.body || m.inapp?.body || "",
        channels: [m.email && "email", m.whatsapp && "whatsapp", m.sms && "sms", m.inapp && "inapp"].filter(Boolean),
        emailTo: m.email?.to, waTo: m.whatsapp?.to, fromDb: true, aiFeedback: !!m.aiFeedback,
      })) }); })
      .catch((e) => { if (alive) setLoadErr(e.message); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [c.id, r, notifs.length]);

  const fresh = remote && remote.key === key;
  // AI feedback emails are shown (with their sent status) in the round's AI feedback section, so not repeated here.
  const notFeedbackEmail = (n) => n.kind !== "aiFeedback" && !n.aiFeedback;
  const localMsgs = notifs.filter((n) => n.status !== "failed" && n.channels.length > 0 && (n.round || c.stageId) === r && notFeedbackEmail(n));
  const msgs = (API_BASE ? (fresh ? remote.list : []) : localMsgs).filter(notFeedbackEmail);
  const showLoading = API_BASE && loading && !fresh;

  const updates = (c.history || []).filter((e) => e.round === r || e.to === r)
    .map((e) => ({ ...e, entered: e.to === r && e.round !== r }));
  const st = roundStatus(c, p, r);
  const started = updates.find((e) => e.entered) || (r === "applied" ? [...(c.history || [])].reverse().find((e) => e.round === "applied") : null);
  const finished = (c.history || []).find((e) => e.round === r && e.to);
  const feed = [
    ...msgs.map((m) => ({ type: "msg", at: m.at, item: m })),
    ...updates.map((e, k) => ({ type: "update", at: e.at, order: k, item: e })),
  ].sort((x, y) => (x.at && y.at ? new Date(y.at) - new Date(x.at) : (x.order ?? -1) - (y.order ?? -1)));
  const count = (ch) => msgs.filter((n) => n.channels.includes(ch)).length;
  return { p, r, msgs, updates, st, started, finished, feed, count, showLoading, loadErr };
}

function CommHistory({ c, clients, notifs, round }) {
  const { p, r, msgs, updates, st, started, finished, feed, count, showLoading, loadErr } = useRoundActivity(c, clients, round, notifs);

  return (
    <div className="mt-4 bg-slate-50 rounded-xl p-3" data-comm-section={c.id}>
      <div className="flex items-center gap-2 mb-2">
        <MessageSquare size={14} className="text-slate-600" />
        <div className="text-xs font-medium text-slate-600 flex-1">Communication</div>
        <span className="text-xs text-slate-500 flex items-center gap-1" title="Emails"><Mail size={11} />{count("email")}</span>
        <span className="text-xs text-slate-500 flex items-center gap-1" title="WhatsApp messages"><MessageCircle size={11} />{count("whatsapp")}</span>
        <span className="text-xs text-slate-500 flex items-center gap-1" title="Stage updates"><Activity size={11} />{updates.length}</span>
      </div>
      <div className="bg-white border border-slate-200 rounded-xl">
        <div className="flex items-center gap-2 px-3 py-2.5 border-b border-slate-100">
          <span className="text-sm font-medium flex-1 truncate">Round {p.indexOf(r) + 1}: {R(r).label}</span>
          {r === c.stageId && c.status === "active" && <span className="text-xs px-1.5 py-0.5 rounded-md bg-violet-100 text-violet-700">Current</span>}
        </div>
        <div className="p-3 space-y-3">
          {/* Round status */}
          <div className="rounded-lg border border-slate-200 px-3 py-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-slate-500">Round status</span>
              <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${STATUS_STYLE[st.key]}`}>{st.label}</span>
            </div>
            <div className="text-sm text-slate-700 mt-1">{st.detail}</div>
            {(started || finished) && (
              <div className="text-xs text-slate-500 mt-1">
                {started && <>Started {fmtEvt(started)}</>}{started && finished && " · "}{finished && <>Finished {fmtEvt(finished)}</>}
              </div>
            )}
          </div>

          {showLoading && <div className="text-xs text-slate-400 flex items-center gap-1.5"><Clock size={11} />Loading sent messages…</div>}
          {loadErr && <div className="text-xs text-rose-600">Couldn't load messages from the server: {loadErr}</div>}
          {!showLoading && !loadErr && msgs.length === 0 && updates.length === 0 && <div className="text-xs text-slate-400">No communication sent for this round.</div>}

          {feed.map(({ type, item: n }) => type === "update" ? (
            <div key={`u-${n.at || n.t}-${n.text}`} className="border-l-2 border-violet-300 bg-violet-50/40 rounded-r-lg px-3 py-2">
              <div className="text-xs text-violet-700 flex items-center gap-1.5 mb-0.5">
                <Activity size={11} />Stage update{n.entered ? " · entered this round" : ""}
                <span className="text-slate-300">·</span><span className="text-slate-500">{fmtEvt(n)}</span>
                <span className="text-slate-300">·</span><span className="text-slate-500">{n.by === "ai" ? "AI agent" : "Recruiter"}</span>
              </div>
              <div className="text-sm text-slate-800">{n.text}</div>
            </div>
          ) : (
            <div key={n.id} className="space-y-2">
              <div className="text-xs text-slate-500 flex items-center gap-1.5">
                <Clock size={11} />Sent {fmtSent(n)}
                <span className="text-slate-300">·</span>{n.manual ? (n.resent ? "Resent by recruiter" : "Sent by recruiter") : "Automatic notification"}
              </div>
              {n.channels.includes("email") && (
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <div className="bg-slate-50 px-3 py-1.5 text-xs text-slate-500 flex items-center gap-1.5 border-b border-slate-200"><Mail size={11} /><b className="text-slate-700">Email</b> to {n.emailTo || c.email}</div>
                  <div className="px-3 py-2">
                    <div className="text-xs text-slate-500">Subject</div>
                    <div className="text-sm font-medium">{n.title}</div>
                    <div className="text-sm text-slate-700 mt-1.5 whitespace-pre-wrap">{n.body}</div>
                  </div>
                </div>
              )}
              {n.channels.includes("whatsapp") && (
                <div className="rounded-lg bg-emerald-50 border border-emerald-100 px-3 py-2">
                  <div className="text-xs text-emerald-700 flex items-center gap-1.5 mb-1"><MessageCircle size={11} /><b>WhatsApp</b> to {n.waTo || c.phone}</div>
                  <div className="text-sm text-slate-800 whitespace-pre-wrap">{n.manual || n.fromDb ? n.body : `${n.title}\n${n.body}`}</div>
                </div>
              )}
              {n.channels.includes("sms") && (
                <div className="rounded-lg bg-sky-50 border border-sky-100 px-3 py-2">
                  <div className="text-xs text-sky-700 flex items-center gap-1.5 mb-1"><Smartphone size={11} /><b>SMS</b> to {c.phone}</div>
                  <div className="text-sm text-slate-800 whitespace-pre-wrap">{n.body}</div>
                </div>
              )}
              {n.channels.includes("inapp") && (
                <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2">
                  <div className="text-xs text-slate-600 flex items-center gap-1.5 mb-1"><Bell size={11} /><b>In-app notification</b> in the candidate portal</div>
                  <div className="text-sm font-medium text-slate-800">{n.title}</div>
                  <div className="text-sm text-slate-700 whitespace-pre-wrap">{n.body}</div>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  CANDIDATE COMMUNICATION (resend a previous message / draft new)    */
/* ------------------------------------------------------------------ */

const MAX_MSG = 1000;
const MSG_TEMPLATES = (c) => {
  const f = firstName(c.name); const st = R(c.stageId).label;
  return [
    { key: "status", label: "Status update", title: `Update on your ${c.role} application`, body: `Hi ${f}, a quick update: your application is currently at the ${st} stage. We'll be in touch with next steps soon.` },
    { key: "reminder", label: "Interview reminder", title: `Reminder: your ${st}`, body: `Hi ${f}, this is a friendly reminder about your ${st}${c.scheduled ? ` on ${c.scheduled}` : ""}.${c.meeting ? ` Join here: ${c.meeting.link}` : ""} Let us know if you need anything.` },
    { key: "docs", label: "Document request", title: "Documents needed", body: `Hi ${f}, could you please share your latest resume, ID proof and last 3 months' payslips? You can reply to this message with the files.` },
    { key: "thanks", label: "Thank you", title: "Thank you for your time", body: `Hi ${f}, thank you for taking the time to speak with us. We appreciate your interest in the ${c.role} role.` },
  ];
};
const MAX_FEEDBACK_EMAIL = 10000;
const validateMessage = (m) => {
  if (!m.channels?.length) return "Choose at least one channel.";
  if (m.channels.some((ch) => !CHANNELS[ch])) return "Unknown channel.";
  if (m.kind === "feedback" && (m.channels.length !== 1 || m.channels[0] !== "email")) return "Feedback is sent by email only.";
  if (!m.body?.trim()) return "Write a message.";
  const max = m.kind === "feedback" ? MAX_FEEDBACK_EMAIL : MAX_MSG;
  if (m.body.length > max) return `Messages can be up to ${max} characters.`;
  if (m.title && m.title.length > 200) return "The subject must be 200 characters or fewer.";
  if (m.channels.includes("email") && !m.title?.trim()) return "Add an email subject.";
  return null;
};

const ChannelPicker = ({ value, onChange }) => (
  <div className="flex flex-wrap gap-1.5">
    {Object.entries(CHANNELS).map(([k, { label, icon: I }]) => {
      const on = value.includes(k);
      return (
        <button data-plain key={k} onClick={() => onChange(on ? value.filter((x) => x !== k) : [...value, k])}
          className={`text-xs px-2.5 py-1.5 rounded-lg border flex items-center gap-1.5 ${on ? "border-violet-400 bg-violet-50 text-violet-700" : "border-slate-200 text-slate-500 hover:border-slate-300"}`}>
          {on ? <Check size={12} /> : <I size={12} />}{label}
        </button>
      );
    })}
  </div>
);

function Communication({ c, notifs, onSend }) {
  const [mode, setMode] = useState("previous");
  const [selId, setSelId] = useState(notifs[0]?.id || null);
  const sel = notifs.find((n) => n.id === selId);
  const [resend, setResend] = useState({ title: "", body: "", channels: [] });
  const [draft, setDraft] = useState({ title: "", body: "", channels: ["whatsapp", "email"] });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => { setSelId(notifs[0]?.id || null); setDraft({ title: "", body: "", channels: ["whatsapp", "email"] }); setErr(""); }, [c.id]);
  useEffect(() => { if (sel) setResend({ title: sel.title, body: sel.body, channels: sel.channels.filter((ch) => CHANNELS[ch]) }); setErr(""); }, [selId]);

  const send = async (m, done) => {
    const e = validateMessage(m);
    if (e) return setErr(e);
    setBusy(true); setErr("");
    try { await onSend(c.id, m); done && done(); } catch (x) { setErr(x.message); }
    setBusy(false);
  };
  const to = (chs) => [chs.includes("email") && c.email, (chs.includes("whatsapp") || chs.includes("sms")) && c.phone].filter(Boolean).join(" · ");

  return (
    <div>
      <div className="grid grid-cols-2 gap-2 mb-4">
        {[["previous", "Send previous message", RotateCcw, `${notifs.length} sent so far`], ["new", "Draft new message", Pencil, `Write to ${firstName(c.name)}`]].map(([k, l, I, sub]) => (
          <button data-plain key={k} onClick={() => { setMode(k); setErr(""); }}
            className={`flex items-center gap-2.5 p-3 rounded-xl border text-left transition ${mode === k ? "border-violet-400 bg-violet-50" : "border-slate-200 hover:border-slate-300"}`}>
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${mode === k ? "bg-violet-600 text-white" : "bg-slate-100 text-slate-600"}`}><I size={15} /></div>
            <div className="min-w-0"><div className="text-sm font-medium">{l}</div><div className="text-xs text-slate-500">{sub}</div></div>
          </button>
        ))}
      </div>

      {mode === "previous" && (
        notifs.length === 0 ? <div className="text-sm text-slate-500 text-center py-6 border border-dashed border-slate-200 rounded-xl">No messages have been sent to {firstName(c.name)} yet. Use <b>Draft new message</b> to write one.</div> : (
          <div className="space-y-3">
            <div className="text-xs text-slate-500">Pick a message to view it, edit if needed, and send it again.</div>
            <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
              {notifs.map((n) => (
                <button data-plain key={n.id} onClick={() => setSelId(n.id)} className={`w-full text-left border rounded-xl p-3 transition ${selId === n.id ? "border-violet-400 bg-violet-50/60" : "border-slate-200 hover:border-slate-300"}`}>
                  <div className="flex items-center gap-2">
                    <div className="text-sm font-medium flex-1 truncate">{n.title}</div>
                    {n.manual && <span className="text-xs px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-700">{n.resent ? "Resent" : "Recruiter"}</span>}
                    <div className="text-xs text-slate-400 shrink-0">{n.time}</div>
                  </div>
                  <div className="text-xs text-slate-600 mt-1 line-clamp-2">{n.body}</div>
                  <div className="flex gap-1.5 mt-2">{n.channels.filter((ch) => CHANNELS[ch]).map((ch) => { const I = CHANNELS[ch].icon; return <span key={ch} className="text-xs bg-slate-100 rounded-md px-1.5 py-0.5 flex items-center gap-1 text-slate-600"><I size={10} />{CHANNELS[ch].label}</span>; })}</div>
                </button>
              ))}
            </div>
            {sel && (
              <div className="bg-slate-50 rounded-xl p-3 space-y-2">
                <div className="text-xs font-medium text-slate-600">Send again</div>
                <input value={resend.title} onChange={(e) => setResend({ ...resend, title: e.target.value })} placeholder="Subject (used for email)" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-violet-400" />
                <textarea value={resend.body} maxLength={MAX_MSG} rows={4} onChange={(e) => setResend({ ...resend, body: e.target.value })} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white outline-none focus:border-violet-400" />
                <ChannelPicker value={resend.channels} onChange={(v) => setResend({ ...resend, channels: v })} />
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-500 truncate flex-1">{to(resend.channels) && `To: ${to(resend.channels)}`}</span>
                  <Btn disabled={busy} onClick={() => send({ ...resend, resentFrom: sel.id })}><Send size={14} />{busy ? "Sending…" : "Resend message"}</Btn>
                </div>
              </div>
            )}
          </div>
        )
      )}

      {mode === "new" && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500">Start from:</span>
            <select value="" onChange={(e) => { const t = MSG_TEMPLATES(c).find((x) => x.key === e.target.value); if (t) setDraft({ ...draft, title: t.title, body: t.body }); setErr(""); }}
              className="border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white">
              <option value="">Blank message</option>
              {MSG_TEMPLATES(c).map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
          </div>
          <input value={draft.title} onChange={(e) => { setDraft({ ...draft, title: e.target.value }); setErr(""); }} placeholder="Subject (used for email)" className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-violet-400" />
          <textarea value={draft.body} maxLength={MAX_MSG} rows={5} onChange={(e) => { setDraft({ ...draft, body: e.target.value }); setErr(""); }} placeholder={`Write a message to ${firstName(c.name)}…`} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-violet-400" />
          <div className="flex items-center justify-between">
            <ChannelPicker value={draft.channels} onChange={(v) => { setDraft({ ...draft, channels: v }); setErr(""); }} />
            <span className="text-xs text-slate-400">{draft.body.length}/{MAX_MSG}</span>
          </div>
          <div className="flex items-center gap-2 pt-1">
            <span className="text-xs text-slate-500 truncate flex-1">{to(draft.channels) && `To: ${to(draft.channels)}`}</span>
            <Btn disabled={busy || !draft.body.trim()} onClick={() => send(draft, () => setDraft({ title: "", body: "", channels: draft.channels }))}><Send size={14} />{busy ? "Sending…" : "Send message"}</Btn>
          </div>
        </div>
      )}
      {err && <div className="mt-2 text-sm bg-rose-50 text-rose-700 rounded-xl px-3 py-2">{err}</div>}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  AI FEEDBACK (demo engine, runs in the app, no API key needed)       */
/*  - AI rounds: generated automatically when the round is finished,    */
/*    from the round's real data (transcript, results, resume). If no   */
/*    answers were recorded, a clearly labelled demo question set is    */
/*    used instead. Answers are scored on concept correctness,          */
/*    relevance and clarity. Answer length is never scored.             */
/*  - Human rounds: the interviewer's short hints are expanded.         */
/*  Every statement comes from a hint, comment, answer, result or the   */
/*  resume; topic guidance (why it matters, what to study) is general.  */
/* ------------------------------------------------------------------ */

const MAX_HINTS = 8;
const validateHints = (hints) => {
  if (!hints.length) return "Add at least one hint about the candidate's performance.";
  if (hints.length > MAX_HINTS) return `Use at most ${MAX_HINTS} hints.`;
  if (hints.some((h) => h.trim().length < 3)) return "Each hint needs at least 3 characters.";
  if (hints.some((h) => h.length > 160)) return "Keep each hint short (160 characters or fewer).";
  if (new Set(hints.map((h) => h.trim().toLowerCase())).size !== hints.length) return "Each hint should be different.";
  return null;
};
/* Finished = has a result, interviewer feedback, a saved transcript or results, or its meeting has ended. */
const roundFinished = (c, p, r) => {
  if (isLocked(r)) return false;
  const i = p.indexOf(r), idx = c.status === "hired" ? p.length : p.indexOf(c.stageId);
  if (i < 0 || i > idx) return false;
  const meetingEnded = i === idx && c.meeting && Date.now() > meetingStart(c.meeting) + (c.meeting.duration || 45) * 60000;
  return c.scores?.[r] != null || ((c.feedback || {})[r] || []).length > 0 || !!(c.interviews || {})[r] || !!(c.assessments || {})[r] || !!meetingEnded;
};
const isAIRound = (r) => ["ai", "aiVideo", "assignment"].includes(R(r).kind);
const isScreening = (r) => R(r).kind === "ai" && (R(r).remind === false || /resume|cv|screen/i.test(R(r).label));

/* General guidance per topic (not about the candidate). */
const KB = [
  { re: /react hooks?|use(effect|state|memo|callback|ref)\b|\bhooks?\b/i, name: "React hooks", why: "Hooks control when components re-render and when side effects run; mistakes cause extra API calls, stale data and hard-to-find bugs.", study: ["useEffect dependencies and cleanup", "useState updates and batching", "When to use useMemo and useCallback"], practice: "Build a search box that fetches as you type, with a debounce and request cancellation in the effect cleanup.", tip: "Before writing an effect, say out loud when it should run and what it cleans up." },
  { re: /javascript|\bjs\b|closures?|event loop|promises?|async|hoisting|\bscope\b/i, name: "JavaScript fundamentals", why: "Closures, scope and async behaviour sit underneath every framework, so gaps here show up everywhere.", study: ["Closures and lexical scope", "The event loop: microtasks and macrotasks", "Promises and async/await error handling"], practice: "Solve daily 'predict the output' snippets: write your answer first, then run the code and explain any difference.", tip: "When unsure about async code, walk through the order of execution step by step." },
  { re: /typescript|generics/i, name: "TypeScript", why: "Types catch bugs early and make code easier to change safely.", study: ["Union and intersection types", "Generics", "Type narrowing"], practice: "Convert a small JavaScript module to strict TypeScript without using 'any'.", tip: "Explain the shape of your data before writing functions around it." },
  { re: /html|css|flexbox|\bgrid\b|layout|responsive|semantic/i, name: "HTML and CSS", why: "Clean semantic markup and solid layout skills make interfaces accessible, maintainable and fast to build.", study: ["Flexbox vs Grid", "Semantic HTML elements", "Responsive design with media queries"], practice: "Rebuild a real page layout from a screenshot using Grid for structure and Flexbox for components.", tip: "Describe your layout plan (structure first, then styling) before coding." },
  { re: /accessib|a11y|aria|contrast|screen reader/i, name: "Accessibility", why: "Accessible products work for everyone and are often a legal requirement.", study: ["WCAG contrast and text-size guidelines", "Keyboard navigation and focus states", "ARIA roles and labels"], practice: "Use a page with only the keyboard and a screen reader, then fix every issue you find.", tip: "Mention keyboard and screen-reader users when you describe a UI decision." },
  { re: /performance|optimi[sz]|lazy load|bundle|re-?render/i, name: "Performance", why: "Slow apps lose users; knowing how to measure and fix performance is a core skill.", study: ["Measuring with browser DevTools and Lighthouse", "Code splitting and lazy loading", "Avoiding unnecessary re-renders"], practice: "Profile an app, find its slowest interaction, fix it and measure the improvement.", tip: "Always say how you would measure a performance problem before fixing it." },
  { re: /testing|\btests?\b|jest|unit test|tdd/i, name: "Testing", why: "Tests let teams change code confidently and catch regressions early.", study: ["Unit vs integration tests", "Testing behaviour, not implementation", "Mocking external calls"], practice: "Add tests for one existing feature, including an edge case and an error case.", tip: "Mention how you would test your solution, even if not asked." },
  { re: /\bapis?\b|\brest\b|\bhttp\b|endpoints?|idempoten/i, name: "APIs and HTTP", why: "Well-designed APIs are predictable, safe to retry and easy for other teams to use.", study: ["HTTP methods and status codes", "Idempotency", "Pagination and error formats"], practice: "Design and document a small REST API for a to-do app, including error responses.", tip: "State the request, response and error cases when describing an API." },
  { re: /\bsql\b|joins?|database|index(es|ing)?|quer(y|ies)|window functions?|transactions?/i, name: "SQL and databases", why: "Correct, efficient queries are central to reliable applications and analysis.", study: ["INNER vs LEFT JOIN", "Window functions (ROW_NUMBER, running totals)", "Indexes and transactions"], practice: "Answer five business questions on a sample dataset using joins and at least one window function.", tip: "Talk through the result you expect before writing the query." },
  { re: /system design|scalab|architecture|cach(e|ing)|microservices?/i, name: "System design", why: "Design choices decide whether a system stays fast and reliable as it grows.", study: ["Caching strategies and invalidation", "Load balancing and horizontal scaling", "Trade-offs between consistency and availability"], practice: "Design a URL shortener end to end, then explain what breaks at 100× traffic.", tip: "Start with requirements and scale, then propose the simplest design that meets them." },
  { re: /data structures?|algorithms?|\bdsa\b|complexity|big o|recursion/i, name: "Data structures and algorithms", why: "They decide how fast and memory-efficient your solutions are.", study: ["Arrays, hash maps, stacks and queues", "Time and space complexity", "Recursion and common patterns (two pointers, sliding window)"], practice: "Solve two problems a day, and state the complexity of each solution before coding.", tip: "Explain a brute-force approach first, then improve it." },
  { re: /statistic|p-?value|hypothesis|regression|\bmean\b|median|a\/b/i, name: "Statistics", why: "Sound statistics stop teams from making decisions on noise.", study: ["Mean vs median and outliers", "Hypothesis testing and p-values", "A/B test design"], practice: "Analyse a public A/B test dataset and write a one-paragraph conclusion with caveats.", tip: "Always mention the assumptions behind a statistical conclusion." },
  { re: /excel|power bi|tableau|dashboards?|visuali[sz]/i, name: "Data visualisation and BI tools", why: "Clear dashboards turn analysis into decisions.", study: ["Choosing the right chart", "Pivot tables and calculated fields", "Dashboard layout for decision makers"], practice: "Build a one-page dashboard that answers three specific business questions.", tip: "Start from the question the dashboard must answer." },
  { re: /figma|wireframe|prototyp|visual hierarchy|design system|usability|user research/i, name: "Product design practice", why: "Strong design practice makes products easier to use and faster to build.", study: ["Usability testing methods", "Visual hierarchy", "Working with design systems"], practice: "Run a 5-person usability test on an existing flow and redesign the biggest problem you find.", tip: "Explain the user problem before showing the solution." },
  { re: /communicat|explain|articulat|clarity/i, name: "Communication", why: "Interviewers and teammates need to follow your reasoning, not just your answer.", study: ["The STAR method for examples", "Structuring an answer: point, reason, example", "Summarising technical ideas for non-experts"], practice: "Record yourself answering three common questions in under two minutes each, then tighten each answer.", tip: "Give the short answer first, then the detail." },
  { re: /problem.solving|debug|logic|reasoning|analytical/i, name: "Problem solving", why: "Employers hire people who can break unclear problems into solvable steps.", study: ["Clarifying requirements and constraints", "Breaking problems into smaller steps", "Systematic debugging"], practice: "For each practice problem, write the steps in plain language before solving it.", tip: "Ask one clarifying question before you start solving." },
  { re: /\bteam|collaborat|leadership|stakeholder|conflict/i, name: "Teamwork and collaboration", why: "Most work happens in teams; how you handle disagreement and ownership matters.", study: ["Giving and receiving feedback", "Handling disagreements with data", "Stakeholder communication"], practice: "Prepare two STAR stories: one about a disagreement, one about leading without authority.", tip: "Make your own role and the outcome explicit in team stories." },
  { re: /culture|motivation|attitude|values|ownership/i, name: "Motivation and culture fit", why: "Teams look for people whose goals and ways of working match theirs.", study: ["The company's product and values", "Your career goals for the next 2–3 years", "Examples of ownership from your work"], practice: "Write three sentences on why this role and company fit your goals, and practise saying them naturally.", tip: "Connect your answers to the company's product and the role's responsibilities." },
  { re: /\bnode|express|backend|server/i, name: "Backend development", why: "Reliable services need good structure, error handling and observability.", study: ["Request handling and middleware", "Error handling and logging", "Authentication basics"], practice: "Build a small API with validation, error handling and logging, then add tests.", tip: "Mention error cases and monitoring when describing a service." },
  { re: /python|pandas/i, name: "Python", why: "Python is widely used for scripting, data work and services.", study: ["Data structures and comprehensions", "pandas for data cleaning", "Writing readable, tested functions"], practice: "Clean a messy CSV with pandas and document each transformation.", tip: "Explain why you chose each data structure." },
  { re: /\bjava\b|spring/i, name: "Java", why: "Java powers many large production systems.", study: ["Collections and generics", "Concurrency basics", "Spring dependency injection"], practice: "Build a small Spring Boot service with one entity, validation and tests.", tip: "Discuss thread safety when shared state is involved." },
];
const findTopic = (text) => KB.find((k) => k.re.test(text || ""));
const NEG = /\b(weak|poor|lacks?|lacking|needs?|improve(ment)?|struggl\w*|slow|unclear|missed|confus\w*|limited|basic|gaps?|nervous|incorrect|wrong|not (good|clear|able|sure|confident))\b/i;
const POS = /\b(good|great|strong|excellent|solid|clear|confident|well|quick|fast|impressive|deep|thorough|structured)\b/i;
const hintSubject = (h) => h.replace(/^\s*(very |really )?(weak|poor|good|great|strong|excellent|solid|lacks?|lacking|needs?( some)?( improvement)?|improve|struggled|limited|basic)\s*((in|at|with|on|of)\s+)?((understanding|knowledge|grasp|skills?) (of|in)\s+)?/i, "").replace(/[.]+$/, "").trim() || h;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const vary = (arr, v) => arr[(v || 0) % arr.length];

/* ---------- answer evaluation: concept correctness, relevance, clarity (never length) ---------- */
const STOP = new Set("the a an and or of to in on for with what how why when is are do does you your would could should it this that be as at by from about tell me describe explain can which".split(" "));
const toWords = (s) => (s || "").toLowerCase().match(/[a-z0-9%]+/g) || [];
const contentWords = (s) => toWords(s).filter((w) => w.length > 2 && !STOP.has(w));
const BEHAVIOURAL = [
  { re: /proud|walk me through/i, topic: "Communication", concepts: [{ name: "your own role", syn: ["i led", "i built", "i owned", "i designed", "i was responsible", "led", "built"] }, { name: "a measurable result", syn: ["%", "percent", "reduced", "increased", "improved", "cut", "faster"] }, { name: "who it helped", syn: ["users", "customers", "team", "conversion", "business"] }] },
  { re: /trade-?off|hardest|decision/i, topic: "Problem solving", concepts: [{ name: "the options considered", syn: ["chose", "choosing", "between", "versus", " vs", "option", "hybrid"] }, { name: "the reason for the choice", syn: ["because", "so that", "reason", "paid off"] }, { name: "the cost or downside", syn: ["cost", "complexity", "complex", "risk", "downside", "trade"] }] },
  { re: /disagree|conflict/i, topic: "Teamwork and collaboration", concepts: [{ name: "understanding the other view", syn: ["listened", "discussed", "understood", "disagreed on"] }, { name: "using evidence", syn: ["data", "experiment", "evidence", "tested"] }, { name: "the resolution", syn: ["agreed", "compromise", "middle ground", "resolved"] }] },
  { re: /skills current|learn|keep up/i, topic: "Motivation and culture fit", concepts: [{ name: "a learning habit", syn: ["every", "quarter", "weekly", "daily", "regularly"] }, { name: "specific sources or projects", syn: ["project", "course", "blog", "read", "book"] }, { name: "something recent", syn: ["lately", "recently", "currently", "exploring"] }] },
  { re: /why .*(role|company)|interested/i, topic: "Motivation and culture fit", concepts: [{ name: "the product or company", syn: ["product", "company", "mission", "scale"] }, { name: "the team or way of working", syn: ["team", "craft", "quality", "culture"] }, { name: "your goals", syn: ["want", "grow", "learn", "career", "valued"] }] },
];
const rubricFor = (question) => BEHAVIOURAL.find((b) => b.re.test(question)) || null;
const evalAnswer = (item) => {
  const a = item.answer || "", al = ` ${a.toLowerCase()} `;
  const rubric = item.rubric || rubricFor(item.question);
  if (!a.trim()) return { ...item, rubric, concept: 0, relevance: 0, clarity: 0, overall: 0, covered: [], missed: (rubric?.concepts || []).map((c) => c.name), issues: ["no answer"] };
  let concept = null; const covered = [], missed = [];
  if (rubric?.concepts?.length) {
    rubric.concepts.forEach((g) => (g.syn.some((w) => al.includes(w)) ? covered : missed).push(g.name));
    concept = Math.round((100 * covered.length) / rubric.concepts.length);
  }
  // relevance: does the answer address what was asked (question words + expected ideas)?
  const qw = [...new Set(contentWords(item.question))];
  const aw = new Set(contentWords(a));
  const hit = qw.filter((w) => aw.has(w) || [...aw].some((x) => x.slice(0, 5) === w.slice(0, 5))).length;
  let relevance = Math.min(100, Math.round(45 + (55 * hit) / Math.max(1, Math.min(qw.length, 3))));
  if (concept != null) relevance = Math.round(0.5 * relevance + 0.5 * Math.max(concept, 20));
  // clarity: structure and precision only. Longer answers get no credit for length.
  const sentences = a.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean);
  const avgLen = toWords(a).length / Math.max(1, sentences.length);
  const fillers = (al.match(/\b(um+|uh+|basically|kind of|sort of|you know|stuff|things like that)\b/g) || []).length;
  const hedges = (al.match(/\b(maybe|i think|not sure|i guess|probably|i don't know)\b/g) || []).length;
  const specific = /\d|for example|e\.g\.|such as|because|so that|which meant/i.test(a);
  let clarity = 70;
  const issues = [];
  if (avgLen > 30) { clarity -= 20; issues.push("long, run-on sentences"); } else if (avgLen >= 5) clarity += 10;
  const rate = (fillers + hedges) / Math.max(1, sentences.length);
  if (rate > 0) { clarity -= Math.min(35, Math.round(rate * 30)); issues.push(hedges ? "hedging (\"I think\", \"not sure\")" : "filler words"); }
  if (specific) clarity += 15; else issues.push("no concrete example or detail");
  clarity = Math.max(0, Math.min(100, clarity));
  if (relevance < 55) issues.push("didn't directly address the question");
  const parts = [concept, relevance, clarity].filter((x) => x != null);
  return { ...item, rubric, concept, relevance, clarity, overall: Math.round(parts.reduce((s, x) => s + x, 0) / parts.length), covered, missed, issues, specific, hedges, fillers };
};

/* ---------- demo question sets (used only when no real answers were recorded) ---------- */
const Q = (question, topic, concepts, answers) => ({ question, topic, concepts: concepts.map(([name, ...syn]) => ({ name, syn })), answers });
const DEMO_TESTS = {
  "Frontend Engineer": [
    Q("What does the dependency array in useEffect do?", "React hooks", [["runs after render", "after render", "after every render"], ["re-runs when dependencies change", "change", "dependencies"], ["empty array runs once", "empty array", "once", "on mount"], ["cleanup", "cleanup", "clean up", "cleans up", "return a function"]],
      ["useEffect runs after render. The dependency array makes React re-run the effect only when one of those values changes. An empty array runs it once on mount, and returning a function cleans up, for example cancelling a fetch.", "It controls when the effect runs. If a dependency changes, the effect runs again.", "I think it's basically a list of variables for the component, kind of to store state, not sure."]),
    Q("Explain closures in JavaScript.", "JavaScript fundamentals", [["a function remembers its outer scope", "remembers", "outer", "access"], ["lexical scope", "lexical", "scope"], ["a practical use", "private", "counter", "callback", "handler"]],
      ["A closure is a function that remembers variables from its outer lexical scope even after that scope has finished. For example, a counter function can keep a private count that only it can access.", "A closure is when a function is inside another function.", "It's when you close a function, like ending it, I guess."]),
    Q("How do Flexbox and CSS Grid differ?", "HTML and CSS", [["Flexbox is one-dimensional", "one-dimensional", "one dimension", "single axis", "row or column"], ["Grid is two-dimensional", "two-dimensional", "two dimensions", "rows and columns"], ["when to use each", "page layout", "components", "layout"]],
      ["Flexbox is one-dimensional, so it lays items out along a single axis, which suits components like nav bars. Grid is two-dimensional, rows and columns, so it suits overall page layout.", "Grid is for grids and Flexbox is for flexible things, both are for layout.", "They are basically the same, you can use either, it doesn't really matter."]),
    Q("How would you make a custom button accessible?", "Accessibility", [["use a native button element", "<button data-plain>", "button element", "native button", "semantic"], ["keyboard support", "keyboard", "focus", "enter", "tab"], ["an accessible name", "aria-label", "label", "screen reader"]],
      ["Use a native button element so it gets keyboard focus and Enter/Space for free, give it a visible label or aria-label for screen readers, and keep a clear focus style.", "Add an aria-label so screen readers can read it.", "Make it big and colourful so people can see it."]),
  ],
  "Backend Engineer": [
    Q("What makes an API endpoint idempotent?", "APIs and HTTP", [["same effect when repeated", "same result", "same effect", "multiple times", "repeated"], ["which methods are idempotent", "put", "delete", "get"], ["POST usually isn't", "post"], ["idempotency keys", "idempotency key", "request id"]],
      ["An idempotent endpoint has the same effect whether it's called once or multiple times. GET, PUT and DELETE should be idempotent, POST usually isn't, so for payments you add an idempotency key.", "It returns the same result if you call it again, like GET.", "Idempotent means it is fast and secure, I think."]),
    Q("When would you add a database index?", "SQL and databases", [["to speed up reads", "faster", "speed", "lookup", "read"], ["on columns used to filter or join", "where", "join", "filter", "sort"], ["the write cost", "write", "insert", "slower", "storage"]],
      ["Add an index on columns used in WHERE, JOIN or ORDER BY to make lookups faster. The cost is slower inserts and updates and extra storage, so index for real query patterns.", "When queries are slow, an index makes reads faster.", "Always add indexes to every column, it's best practice."]),
    Q("How does caching improve performance, and what are the risks?", "System design", [["avoids repeated work", "avoid", "repeat", "faster", "latency"], ["stale data and invalidation", "invalidat", "stale", "ttl", "expire"], ["where to cache", "redis", "cdn", "memory"]],
      ["Caching stores results in memory, for example in Redis or a CDN, so repeated requests are faster. The main risk is stale data, so you need a TTL or invalidation when the source changes.", "Caching makes things faster by storing data in Redis.", "Caching is like a backup of the database, basically."]),
    Q("What is a database transaction?", "SQL and databases", [["all-or-nothing", "atomic", "all or nothing"], ["rollback on failure", "rollback", "roll back"], ["consistency and isolation", "consisten", "isolation", "acid"]],
      ["A transaction groups operations so they're atomic, all or nothing. If one step fails it rolls back, and ACID properties keep data consistent and isolated from other transactions.", "It's a group of queries that run together.", "A transaction is when you pay for something in the app."]),
  ],
  "Data Analyst": [
    Q("What's the difference between INNER JOIN and LEFT JOIN?", "SQL and databases", [["INNER keeps matching rows only", "matching", "both tables", "only rows"], ["LEFT keeps all left rows", "all rows from the left", "all left", "keeps all"], ["NULLs for no match", "null"]],
      ["INNER JOIN returns only matching rows from both tables. LEFT JOIN keeps all rows from the left table and fills NULL where there's no match, for example customers with no orders.", "INNER JOIN gives matching rows; LEFT JOIN gives more rows.", "They're both joins, LEFT is just on the left side, kind of."]),
    Q("When would you use the median instead of the mean?", "Statistics", [["outliers or skewed data", "outlier", "skew"], ["the median is robust", "robust", "not affected", "middle"], ["an example", "salary", "income", "price"]],
      ["Use the median when data is skewed or has outliers, because it's the middle value and isn't affected by extremes. Salaries are a typical example.", "When there are outliers.", "The median is more accurate, so I'd always use it."]),
    Q("What does a p-value tell you?", "Statistics", [["probability under the null", "null hypothesis", "if the null", "by chance"], ["a significance threshold", "0.05", "significance", "threshold"], ["what it doesn't show", "effect size", "doesn't prove", "not the probability"]],
      ["A p-value is the probability of seeing results at least this extreme if the null hypothesis is true. Below a threshold like 0.05 we call it significant, but it doesn't show effect size or prove the hypothesis.", "If it's below 0.05 the result is significant.", "It's the percentage chance that you're right, I think."]),
    Q("How would you use a window function?", "SQL and databases", [["OVER and PARTITION BY", "over", "partition by"], ["ranking or running totals", "rank", "row_number", "running total", "moving average"], ["keeps every row", "without grouping", "keeps rows", "each row"]],
      ["A window function uses OVER with PARTITION BY to calculate across related rows while keeping each row, for example ROW_NUMBER to rank orders per customer or a running total.", "You can use RANK to rank rows.", "It's like GROUP BY but faster, basically."]),
  ],
  "Product Designer": [
    Q("How do you run a usability test?", "Product design practice", [["realistic tasks", "task", "scenario"], ["real users", "users", "participants"], ["observing behaviour", "observe", "think aloud", "watch"], ["acting on findings", "iterate", "findings", "fix"]],
      ["I write realistic tasks, recruit about five participants from the target users, ask them to think aloud while I observe, then group the findings and iterate on the biggest problems.", "I ask users to try the design and give feedback.", "I show the design to my team and see if they like it."]),
    Q("What is visual hierarchy?", "Product design practice", [["showing what matters most", "important", "priority", "first"], ["the tools used", "size", "colour", "color", "contrast", "spacing", "weight"], ["guiding attention", "attention", "eye", "scan"]],
      ["Visual hierarchy shows users what's most important first, using size, contrast, colour and spacing to guide their attention through the page.", "It's making important things bigger.", "It's about making the design look nice and modern."]),
    Q("How do you design for accessibility?", "Accessibility", [["colour contrast", "contrast", "4.5"], ["keyboard and focus", "keyboard", "focus"], ["not relying on colour alone", "colour alone", "color alone", "icons"], ["readable text", "text size", "font size", "readable"]],
      ["I check contrast against WCAG, at least 4.5:1 for body text, design visible focus states for keyboard users, never rely on colour alone, and keep text readable at larger sizes.", "I make sure the contrast is good.", "I use a nice colour palette that everyone likes."]),
    Q("How do you work with a design system?", "Product design practice", [["reusing components", "reuse", "components"], ["consistency", "consisten"], ["tokens", "tokens", "variables"], ["contributing back", "contribute", "propose", "document"]],
      ["I reuse existing components and tokens for consistency, and when something's missing I propose a new component and document it so the system grows.", "I use the components from the library.", "I prefer designing everything from scratch to be creative."]),
  ],
  default: [
    Q("Describe how you approach a new problem.", "Problem solving", [["clarifying the problem", "understand", "clarify", "requirements"], ["breaking it down", "break", "steps", "smaller"], ["checking the result", "test", "verify", "check"]],
      ["First I clarify the requirements, then break the problem into smaller steps, solve them one by one, and verify the result against the original goal.", "I try to understand it and then solve it.", "I just start working on it and see what happens."]),
    Q("Tell me about working in a team.", "Teamwork and collaboration", [["your role", "my role", "i was responsible", "i led"], ["working together", "together", "collaborat", "shared"], ["the outcome", "result", "delivered", "outcome"]],
      ["I was responsible for the reporting module; we collaborated through daily check-ins and shared reviews, and delivered the release a week early.", "We worked together on a project.", "Teams are good, I like people."]),
  ],
};
const DEMO_VIDEO = SCRIPT.map((s, i) => ({ question: s.q.replace(/^Hi \{first\}, I'm Aria, your AI interviewer\. /, ""),
  answers: [s.a, ["I worked on the checkout page.", "I picked one approach because it seemed easier.", "We talked about it and it was fine.", "I read some blogs sometimes.", "It seems like a good company."][i],
    ["Um, I did some stuff on a website, kind of.", "Not sure, I think everything was hard.", "I don't really remember, maybe it worked out.", "I guess I just do my job.", "I need a job, basically."][i]] }));
/* Pick demo answer quality from the round score when there is one (good / partial / weak). */
const pickVariant = (score, seed) => {
  const h = strHash(seed) % 10;
  if (score == null) return h < 4 ? 0 : h < 8 ? 1 : 2;
  if (score >= 80) return h < 7 ? 0 : 1;
  if (score >= 60) return h < 3 ? 0 : h < 8 ? 1 : 2;
  return h < 2 ? 1 : 2;
};
const makeDemoData = (c, r) => {
  const kind = R(r).kind, score = c.scores?.[r];
  if (kind === "assignment") {
    const base = score ?? 70;
    return { demo: true, sections: ["Correctness", "Code quality", "Edge cases", "Documentation"].map((name, i) => ({ name, score: Math.max(20, Math.min(98, base + ((strHash(c.id + r + name) % 25) - 12))), max: 100, demo: true })) };
  }
  const bank = kind === "aiVideo" ? DEMO_VIDEO.map((q) => ({ ...q, rubric: rubricFor(q.question) })) : (DEMO_TESTS[c.role] || DEMO_TESTS.default).map((q) => ({ question: q.question, answers: q.answers, rubric: { topic: q.topic, concepts: q.concepts } }));
  return { demo: true, items: bank.map((q, i) => ({ question: q.question, answer: q.answers[pickVariant(score, `${c.id}|${r}|${i}`)], rubric: q.rubric })) };
};
const shortQ = (q) => (q.length > 60 ? q.slice(0, 57) + "…" : q);

/* ---------- build one round's feedback ---------- */
const buildRoundFeedback = (c, r, version = 0) => {
  const out = { strengths: [], weaknesses: [], improvements: [], studyTopics: [], nextRoundTips: [], answerEvals: [], basis: [], demo: false };
  const addTopicGuidance = (topic, label, reason) => {
    if (topic) {
      if (!out.improvements.some((x) => x.area === topic.name)) out.improvements.push({ area: topic.name, whyItMatters: topic.why, practice: topic.practice });
      topic.study.forEach((s) => { if (!out.studyTopics.some((x) => x.topic === s)) out.studyTopics.push({ topic: s, reason }); });
      if (!out.nextRoundTips.some((x) => x.tip === topic.tip)) out.nextRoundTips.push({ tip: topic.tip });
    } else {
      if (!out.improvements.some((x) => x.area === cap(label))) out.improvements.push({ area: cap(label), whyItMatters: `It was called out in this round, so expect it to come up again.`, practice: `Review the fundamentals of ${label} and practise explaining them with a short example.` });
      if (!out.studyTopics.some((x) => x.topic === cap(label))) out.studyTopics.push({ topic: cap(label), reason });
    }
  };
  const score = c.scores?.[r];
  if (score != null) out.basis.push(`Round score ${score}/100`);

  if (!isAIRound(r)) {
    /* Human round: expand the interviewer's hints */
    const hints = (c.aiFeedback || {})[r]?.hints || [];
    if (!hints.length) return { error: "Add at least one hint to generate feedback for this round." };
    const comments = (c.feedback || {})[r] || [];
    out.basis.push(`${hints.length} interviewer hint${hints.length > 1 ? "s" : ""}`);
    if (comments.length) out.basis.push(`${comments.length} interviewer comment${comments.length > 1 ? "s" : ""}`);
    hints.forEach((h) => {
      const subject = hintSubject(h), topic = findTopic(h) || findTopic(subject);
      const name = topic?.name || cap(subject);
      if (NEG.test(h)) {
        out.weaknesses.push({ point: name, detail: `${vary(["Your interviewer noted", "The interviewer pointed out", "Feedback from this round:"], version)} "${h.trim()}". ${topic ? topic.why : ""}`.trim() });
        addTopicGuidance(topic, subject, `Flagged in your ${R(r).label}.`);
      } else if (POS.test(h)) {
        out.strengths.push({ point: name, detail: `${vary(["Your interviewer highlighted", "A clear positive from this round:", "The interviewer noted"], version)} "${h.trim()}". ${topic ? "This is a valuable foundation for the role, so keep building on it." : "Keep using this strength in the next rounds."}` });
      } else {
        out.weaknesses.push({ point: name, detail: `Your interviewer noted: "${h.trim()}".` });
        addTopicGuidance(topic, subject, `Mentioned in your ${R(r).label}.`);
      }
    });
    if (out.strengths.length) out.nextRoundTips.push({ tip: `Lead with your strength in ${out.strengths.map((s) => s.point).join(" and ")} when you give examples.` });
    return { feedback: out };
  }

  /* AI round */
  const data = { ...(c.interviews || {})[r], ...(c.assessments || {})[r] };
  let items = [], sections = [], demo = false, demoData = null;
  if (data.transcript?.length) {
    for (let i = 0; i < data.transcript.length; i++) {
      const l = data.transcript[i];
      if (l.who === "ai") { const ans = data.transcript[i + 1]?.who === "cand" ? data.transcript[i + 1].text : ""; items.push({ question: l.text.replace(/^Hi [^,]+, I'm Aria, your AI interviewer\. /, ""), answer: ans }); }
    }
    out.basis.push(`Interview transcript (${items.length} answers)`);
  }
  (data.answers || []).forEach((a) => items.push({ question: a.question, answer: a.answer, correct: a.correct }));
  if (data.answers?.length) out.basis.push(`${data.answers.length} assessment answers`);
  sections = data.sections || [];
  if (sections.length) out.basis.push(`${sections.length} assessment section results`);
  if (isScreening(r)) {
    /* Resume screening: compare the resume with the role */
    // Use the candidate's resume; if none was saved, a clearly labelled demo resume.
    const pr = c.profile || makeProfile(c.name, c.role);
    if (pr) {
      if (c.profile) out.basis.push("Candidate resume");
      else { out.basis.push("Demo resume"); out.demo = true; }
      const expected = (ROLE_PROFILE[c.role] || DEFAULT_PROFILE).skills;
      const listed = (pr.skills || []).map((s) => s.toLowerCase());
      const matched = expected.filter((s) => listed.includes(s.toLowerCase())), missing = expected.filter((s) => !listed.includes(s.toLowerCase())).slice(0, 3);
      if (matched.length) out.strengths.push({ point: "Relevant skills on your resume", detail: `Your resume shows ${matched.join(", ")}, which match what the ${c.role} role needs.` });
      if (pr.experienceYears != null) out.strengths.push({ point: "Experience", detail: `${pr.experienceYears} years of experience, currently ${pr.currentTitle} at ${pr.currentCompany}.` });
      const quantified = (pr.work || []).flatMap((w) => w.points || []).filter((p) => /\d/.test(p));
      if (quantified.length) out.strengths.push({ point: "Quantified impact", detail: `Your resume backs claims with numbers, for example: "${quantified[0]}".` });
      else out.weaknesses.push({ point: "Achievements aren't quantified", detail: "Your resume describes responsibilities but few measurable results, which makes impact harder to judge." });
      if (missing.length) {
        out.weaknesses.push({ point: "Skills not shown on your resume", detail: `${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} commonly needed for ${c.role} roles but ${missing.length > 1 ? "aren't" : "isn't"} on your resume.` });
        missing.forEach((m) => addTopicGuidance(findTopic(m), m, `Not shown on your resume, and commonly needed for ${c.role}.`));
      }
      out.nextRoundTips.push({ tip: matched.length ? `Prepare a concrete project story that shows ${matched[0]} in action.` : "Prepare a concrete project story that shows your most relevant skill." });
      if (!quantified.length) out.nextRoundTips.push({ tip: "Add measurable outcomes to your resume (time saved, % improvement, users reached)." });
      return { feedback: out };
    }
  }
  if (!items.length && !sections.length) {
    /* No real answers recorded for this AI round: use the clearly labelled demo set */
    demoData = (c.demoData || {})[r] || makeDemoData(c, r);
    demo = true;
    items = demoData.items || [];
    sections = demoData.sections || [];
    out.basis.push(demoData.items ? `Demo question set (${items.length} answers)` : `Demo assessment results (${sections.length} sections)`);
  }
  out.demo = demo;

  sections.forEach((s) => {
    const pct = Math.round((100 * s.score) / (s.max || 100)), topic = findTopic(s.name);
    if (pct >= 75) out.strengths.push({ point: s.name, detail: `${pct}% in ${s.name}${s.notes ? `: ${s.notes}` : "."}` });
    else if (pct < 60) { out.weaknesses.push({ point: s.name, detail: `${pct}% in ${s.name}${s.notes ? `: ${s.notes}` : ", the weakest part of this round."}` }); addTopicGuidance(topic, s.name, `Low result in ${s.name}.`); }
  });

  const evals = items.map(evalAnswer);
  out.answerEvals = evals.map((e) => ({ question: e.question, concept: e.concept, relevance: e.relevance, clarity: e.clarity, overall: e.overall, missed: e.missed, issues: e.issues }));
  evals.forEach((e) => {
    const topic = findTopic(e.rubric?.topic || "") || findTopic(e.question);
    const label = topic?.name || shortQ(e.question);
    if (e.overall >= 75) {
      out.strengths.push({ point: label, detail: `${vary(["On", "In your answer to", "For"], version)} "${shortQ(e.question)}" you ${e.covered.length ? `covered ${e.covered.join(", ")}` : "answered the question directly"}${e.specific ? " and backed it with a concrete detail" : ""}.` });
    } else {
      const why = [];
      if (e.missed.length && (e.concept ?? 100) < 70) why.push(`missed ${e.missed.join(", ")}`);
      if (e.relevance < 55) why.push("didn't directly address what was asked");
      if (e.clarity < 60) why.push(`was hard to follow (${e.issues.filter((x) => !/address/.test(x)).join(", ")})`);
      if (why.length) {
        out.weaknesses.push({ point: label, detail: `Your answer to "${shortQ(e.question)}" ${why.join("; ")}.` });
        if (topic) addTopicGuidance(topic, label, `Gap in your answer to "${shortQ(e.question)}".`);
        e.missed.forEach((m) => { if ((e.concept ?? 100) < 70 && !out.studyTopics.some((x) => x.topic === cap(m))) out.studyTopics.push({ topic: cap(m), reason: `Missing from your answer to "${shortQ(e.question)}".` }); });
      }
    }
  });
  const any = (f) => evals.some(f);
  if (any((e) => e.hedges)) out.nextRoundTips.push({ tip: "State your answer first, then explain it. Avoid hedging phrases like \"I think\" or \"not sure\"." });
  if (any((e) => e.fillers)) out.nextRoundTips.push({ tip: "Pause briefly instead of using filler words; it sounds more confident." });
  if (any((e) => !e.specific && e.answer)) out.nextRoundTips.push({ tip: "Back each answer with one concrete example or number (the STAR method helps)." });
  if (any((e) => e.relevance < 55)) out.nextRoundTips.push({ tip: "Restate the question in one line before answering, to make sure you address it directly." });
  if (data.metrics) out.basis.push("AI interview evaluation scores");
  return { feedback: out, demoData: demo ? demoData : null };
};

/* ---------- display ---------- */
const FB_SECTIONS = [
  ["strengths", "Strengths", CheckCircle2, "text-emerald-700", (x) => [x.point, x.detail]],
  ["weaknesses", "Weaknesses", AlertTriangle, "text-rose-700", (x) => [x.point, x.detail]],
  ["improvements", "Areas for improvement", TrendingUp, "text-amber-700", (x) => [x.area, [x.whyItMatters, x.practice && `How to practise: ${x.practice}`].filter(Boolean).join(" ")]],
  ["studyTopics", "Study topics", GraduationCap, "text-violet-700", (x) => [x.topic, x.reason]],
  ["nextRoundTips", "Next round tips", ArrowRight, "text-sky-700", (x) => [null, x.tip]],
];
const scoreColor = (v) => (v == null ? "text-slate-400" : v >= 75 ? "text-emerald-700" : v >= 55 ? "text-amber-700" : "text-rose-700");
function FeedbackSections({ fb }) {
  return (
    <div className="space-y-2.5">
      {FB_SECTIONS.map(([k, title, I, color, fmt]) => {
        const items = fb[k] || [];
        return (
          <div key={k}>
            <div className={`text-xs font-semibold flex items-center gap-1.5 ${color}`}><I size={12} />{title}</div>
            {items.length === 0 ? <div className="text-xs text-slate-400 pl-4">Nothing specific in this round's data.</div> : (
              <ul className="pl-4 mt-0.5 space-y-1">
                {items.map((x, i) => { const [head, text] = fmt(x); return <li key={i} className="text-xs text-slate-700">{head && <b className="text-slate-800">{head}: </b>}{text}</li>; })}
              </ul>
            )}
          </div>
        );
      })}
      {fb.answerEvals?.length > 0 && (
        <div>
          <div className="text-xs font-semibold text-slate-700 flex items-center gap-1.5"><Activity size={12} />How each answer was evaluated</div>
          <table className="w-full text-xs mt-1">
            <thead className="text-slate-500 text-left"><tr><th className="font-medium py-1 pr-2">Question</th><th className="font-medium py-1 px-1">Concepts</th><th className="font-medium py-1 px-1">Relevance</th><th className="font-medium py-1 px-1">Clarity</th></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {fb.answerEvals.map((e, i) => (
                <tr key={i}><td className="py-1 pr-2 text-slate-700" title={e.question}>{shortQ(e.question)}</td>
                  <td className={`py-1 px-1 font-medium ${scoreColor(e.concept)}`}>{e.concept ?? "–"}</td>
                  <td className={`py-1 px-1 font-medium ${scoreColor(e.relevance)}`}>{e.relevance}</td>
                  <td className={`py-1 px-1 font-medium ${scoreColor(e.clarity)}`}>{e.clarity}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="text-[11px] text-slate-400 mt-1">Scored on concept correctness, relevance and clarity (0–100). Answer length isn't scored.</div>
        </div>
      )}
    </div>
  );
}

/* Candidate-facing email for one round's feedback. */
const feedbackEmail = (c, r, fb, client) => {
  const L = [`Hi ${firstName(c.name)},`, "", `Thank you for taking part in the ${R(r).label} for the ${c.role} role${client ? ` at ${client.name}` : ""}. Here is your feedback from this round, so you know what went well and where to focus next.`];
  const sec = (title, items, fmt) => { if (items?.length) { L.push("", title); items.forEach((x, i) => L.push(...fmt(x, i))); } };
  sec("WHAT WENT WELL", fb.strengths, (x) => [`• ${x.point}: ${x.detail}`]);
  sec("WHERE YOU STRUGGLED", fb.weaknesses, (x) => [`• ${x.point}: ${x.detail}`]);
  sec("AREAS FOR IMPROVEMENT", fb.improvements, (x, i) => ["", `${i + 1}. ${x.area}`, ...(x.whyItMatters ? [`   Why it matters: ${x.whyItMatters}`] : []), ...(x.practice ? [`   How to practise: ${x.practice}`] : [])]);
  sec("TOPICS TO STUDY", fb.studyTopics, (x) => [`• ${x.topic}${x.reason ? `: ${x.reason}` : ""}`]);
  sec("TIPS FOR YOUR NEXT ROUND", fb.nextRoundTips, (x) => [`• ${x.tip}`]);
  L.push("", "Thank you again for your time and effort. We hope this feedback helps you prepare.", "", "Best regards,", client?.recruiter?.name || "Talent team", `Talent team${client ? `, ${client.name}` : ""}`);
  return { subject: `Your ${R(r).label} feedback: ${c.role}${client ? `, ${client.name}` : ""}`, body: L.join("\n") };
};

function FeedbackEmailBox({ c, r, entry, client, onSend }) {
  const fb = entry.feedback;
  const draft = () => feedbackEmail(c, r, fb, client);
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState(() => draft().subject);
  const [body, setBody] = useState(() => draft().body);
  const [demoOk, setDemoOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { const d = draft(); setSubject(d.subject); setBody(d.body); setDemoOk(false); setErr(""); }, [c.id, r, entry.version]);
  const emails = entry.emails || [];
  const last = emails[0];
  const send = async () => {
    const e = validateMessage({ channels: ["email"], title: subject, body, kind: "feedback" }) || (!subject.trim() ? "Add an email subject." : null);
    if (e) return setErr(e);
    if (fb.demo && !demoOk) return setErr("Confirm that you want to send feedback based on demo data.");
    setBusy(true); setErr("");
    try { await onSend(c.id, r, { subject, body, version: entry.version }); setOpen(false); } catch (x) { setErr(x.message); }
    setBusy(false);
  };
  return (
    <div className="border border-slate-200 rounded-lg bg-white">
      <button data-plain onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-slate-50 rounded-lg">
        <ChevronRight size={13} className={`text-slate-400 transition-transform ${open ? "rotate-90" : ""}`} />
        <Mail size={13} className="text-violet-600" />
        <span className="text-xs font-semibold text-slate-700 flex-1">Send to candidate by email</span>
        {last && <span className="text-xs px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-700">Emailed {fmtWhen(Date.parse(last.sentAt))}</span>}
      </button>
      {last && last.version !== entry.version && <div className="px-3 pb-2 text-[11px] text-amber-700">Feedback was regenerated after the last email.</div>}
      {open && (
        <div className="px-3 pb-3 space-y-2">
          <div className="text-xs text-slate-500">To: <b className="text-slate-700">{c.email}</b>. Answer scores aren't included. You can edit the email before sending.</div>
          <input value={subject} maxLength={200} onChange={(e) => { setSubject(e.target.value); setErr(""); }} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm font-medium outline-none focus:border-violet-400" />
          <textarea value={body} onChange={(e) => { setBody(e.target.value); setErr(""); }} rows={12} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-xs font-mono leading-relaxed outline-none focus:border-violet-400" />
          {fb.demo && (
            <label className="text-xs text-amber-800 bg-amber-50 rounded-lg px-3 py-2 flex items-start gap-2 cursor-pointer">
              <input type="checkbox" checked={demoOk} onChange={(e) => { setDemoOk(e.target.checked); setErr(""); }} className="mt-0.5 accent-violet-600" />
              This feedback is based on demo data, not the candidate's real performance. I still want to send it (for example, to a test candidate).
            </label>
          )}
          {!notifyChannels(client).email && <div className="text-[11px] text-slate-500">Automatic email updates are off for {client?.name}; this email is still sent because you're sending it yourself.</div>}
          {err && <div className="text-xs bg-rose-50 text-rose-700 rounded-lg px-3 py-2">{err}</div>}
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-slate-400 flex-1">{body.length}/{MAX_FEEDBACK_EMAIL}</span>
            <Btn variant="ghost" onClick={() => { const d = draft(); setSubject(d.subject); setBody(d.body); setErr(""); }}><RotateCcw size={13} />Reset text</Btn>
            <Btn disabled={busy} onClick={send}><Send size={14} />{busy ? "Sending…" : last ? "Send again" : "Send email"}</Btn>
          </div>
        </div>
      )}
      {emails.length > 0 && open && (
        <div className="px-3 pb-3 text-[11px] text-slate-500 space-y-0.5">
          {emails.map((m, i) => <div key={i}>Sent {fmtWhen(Date.parse(m.sentAt))} to {m.to}: "{m.subject}"</div>)}
        </div>
      )}
    </div>
  );
}

function AIFeedbackCard({ c, clients, round, onGenerate, onSaveHints, onSendEmail, readOnly = false }) {
  const p = pipelineFor(c, clients);
  const r = round || c.stageId;
  const entry = (c.aiFeedback || {})[r] || {};
  const fb = entry.feedback;
  const aiRound = !isLocked(r) && isAIRound(r);
  const [hints, setHints] = useState(entry.hints || []);
  const [newHint, setNewHint] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => { setHints(entry.hints || []); setNewHint(""); setErr(""); }, [c.id, r]);

  if (isLocked(r)) return <div className="text-sm text-slate-500">Feedback is written for interview and assessment rounds. Select one of those rounds above.</div>;
  const finished = roundFinished(c, p, r);
  const addHint = () => {
    const h = newHint.trim();
    if (!h) return;
    const next = [...hints, h];
    const e = validateHints(next);
    if (e) return setErr(e);
    setHints(next); setNewHint(""); setErr(""); onSaveHints(c.id, r, next);
  };
  const removeHint = (i) => { const next = hints.filter((_, k) => k !== i); setHints(next); onSaveHints(c.id, r, next); };
  const generate = () => {
    if (!aiRound) { const e = validateHints(hints); if (e) return setErr(e); }
    const res = onGenerate(c.id, r);
    setErr(res?.error || "");
  };

  return (
    <div className="border border-slate-200 rounded-xl bg-white">
      <div className="flex items-center gap-2 px-3 py-2.5 border-b border-slate-100">
        <span className="text-sm font-medium flex-1 truncate">Round {p.indexOf(r) + 1}: {R(r).label}</span>
        <OwnerBadge owner={aiRound ? "AI" : "Human"} />
        {fb?.demo && <span className="text-xs px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-800" title="No real data was recorded for this round, so demo data was used.">Demo data</span>}
        {fb && <span className="text-xs text-slate-500">Generated {fmtWhen(Date.parse(entry.generatedAt))}</span>}
        {readOnly && entry.emails?.length > 0 && <span className="text-xs px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-700">Emailed {fmtWhen(Date.parse(entry.emails[0].sentAt))}</span>}
      </div>
      <div className="p-3 space-y-3">
        <div className="text-xs text-slate-500">
          {aiRound ? "AI-conducted round: feedback is generated automatically when the round is finished."
            : "Human-conducted round: add a few short hints and AI expands them into detailed feedback."}
        </div>
        {!finished ? (
          <div className="text-xs text-slate-500 bg-slate-50 rounded-lg px-3 py-2">Feedback appears here once this round is finished.</div>
        ) : (
          <>
            {!aiRound && !readOnly && (
              <div>
                <div className="text-xs font-medium text-slate-600 mb-1">Short hints about performance</div>
                <div className="flex flex-wrap gap-1.5 mb-1.5">
                  {hints.map((h, i) => (
                    <span key={i} className="text-xs bg-amber-50 text-amber-800 border border-amber-100 rounded-lg pl-2 pr-1 py-1 flex items-center gap-1">{h}
                      <button data-plain onClick={() => removeHint(i)} title="Remove hint" className="p-0.5 rounded hover:bg-amber-100"><X size={11} /></button>
                    </span>
                  ))}
                </div>
                <div className="flex gap-2">
                  <input value={newHint} maxLength={160} onChange={(e) => { setNewHint(e.target.value); setErr(""); }} onKeyDown={(e) => e.key === "Enter" && addHint()}
                    placeholder="e.g. Weak in React hooks" className="flex-1 border border-slate-200 rounded-lg px-2 py-1.5 text-sm outline-none focus:border-violet-400" />
                  <Btn variant="ghost" disabled={!newHint.trim() || hints.length >= MAX_HINTS} onClick={addHint}><Plus size={14} />Add</Btn>
                </div>
              </div>
            )}
            {!readOnly && (
              <Btn disabled={!aiRound && !hints.length} onClick={generate}><Sparkles size={14} />{fb ? "Regenerate feedback" : "Generate feedback"}</Btn>
            )}
            {err && <div className="text-xs bg-rose-50 text-rose-700 rounded-lg px-3 py-2">{err}</div>}
            {fb ? (
              <div className="bg-slate-50 rounded-lg p-3 space-y-2">
                <div className="flex flex-wrap gap-1.5 text-xs"><span className="text-slate-500">Based on:</span>{fb.basis.map((b) => <span key={b} className={`px-1.5 py-0.5 rounded-md ${/^Demo/.test(b) ? "bg-amber-100 text-amber-800" : "bg-white border border-slate-200 text-slate-600"}`}>{b}</span>)}</div>
                {fb.demo && <div className="text-[11px] text-amber-800">No real {isScreening(r) ? "resume was saved" : "answers were recorded"} for this round, so this feedback uses demo data. It doesn't describe the candidate's actual {isScreening(r) ? "resume" : "performance"}.</div>}
                <FeedbackSections fb={fb} />
              </div>
            ) : null}
            {fb && !readOnly && onSendEmail ? (
              <FeedbackEmailBox c={c} r={r} entry={entry} client={clients.find((x) => x.id === c.clientId)} onSend={onSendEmail} />
            ) : null}
            {fb ? null : (
              aiRound ? <div className="text-xs text-slate-500">Generating feedback…</div> : <div className="text-xs text-slate-400">No feedback yet. Add hints, then click Generate feedback.</div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  INTERVIEW PREPARATION KIT                                           */
/*  Built from data the app already has: the candidate (role, round,    */
/*  schedule, assignment), the client's rounds and its preparation      */
/*  settings (Client Settings), the job and the AI tool settings.       */
/*  Anything not provided is shown as "not provided", never made up.    */
/* ------------------------------------------------------------------ */

const validatePrep = (p) => {
  if (!p || typeof p !== "object") return "Preparation settings are missing.";
  if (typeof (p.about ?? "") !== "string" || (p.about || "").length > 2000) return "The company overview must be 2000 characters or fewer.";
  if (typeof p.shareInterviewers !== "boolean") return "Choose whether interviewer details can be shared.";
  if (!Array.isArray(p.interviewers) || p.interviewers.length > 30) return "Add up to 30 interviewers.";
  const emails = new Set();
  for (const iv of p.interviewers) {
    if (!(iv.name || "").trim()) return "Each interviewer needs a name.";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(iv.email || "")) return `Enter a valid email for ${iv.name}.`;
    if (emails.has(iv.email.toLowerCase())) return `${iv.email} is listed twice.`;
    emails.add(iv.email.toLowerCase());
    if ((iv.name || "").length > 80 || (iv.designation || "").length > 80) return "Interviewer names and designations must be 80 characters or fewer.";
    if ((iv.profile || "").length > 300) return "Interviewer profiles must be 300 characters or fewer.";
  }
  if (!p.roles || typeof p.roles !== "object") return "Role details are missing.";
  for (const [role, d] of Object.entries(p.roles)) {
    for (const k of ["responsibilities", "skills", "qualifications"]) {
      if (!Array.isArray(d[k] || []) || (d[k] || []).length > 15) return `${role}: up to 15 ${k}.`;
      if ((d[k] || []).some((x) => typeof x !== "string" || x.length > 160)) return `${role}: each item must be 160 characters or fewer.`;
    }
    if ((d.info || "").length > 600) return `${role}: important information must be 600 characters or fewer.`;
  }
  return null;
};

/* Kind of preparation a round needs, from its type and name. */
const prepStyle = (r) => {
  const rr = R(r);
  if (rr.kind === "aiVideo") return "behavioural";
  if (rr.kind === "assignment") return "technical";
  if (rr.kind === "ai") return isScreening(r) ? "screening" : "technical";
  if (/\bhr\b|culture|people|manag|fit|leadership|founder/i.test(rr.label)) return "behavioural";
  if (/tech|cod|pair|system|design|engineer|case|assess|skill/i.test(rr.label)) return "technical";
  return "general";
};

const buildPrepKit = (c, clients, r, tools = {}) => {
  const p = pipelineFor(c, clients);
  const client = clients.find((x) => x.id === c.clientId);
  const rr = R(r);
  const ai = isAIRound(r);
  const idx = c.status === "hired" ? p.length : p.indexOf(c.stageId), i = p.indexOf(r);
  const status = c.status === "rejected" && i === idx ? "closed" : i < idx ? "completed" : i === idx ? "current" : "upcoming";
  const isCurrent = status === "current";
  const meeting = isCurrent && !ai ? c.meeting : null;
  const P = meeting ? MEETING_PLATFORMS[meeting.platform] : null;
  const prep = client?.prep || {};
  const roleCfg = (prep.roles || {})[c.role] || {};
  const job = JOBS.find((j) => j.role === c.role);
  const style = prepStyle(r);

  /* 1. Format & duration */
  const format = {
    type: rr.label,
    category: ai ? "AI-conducted" : "With the hiring team",
    kindLabel: KINDS[rr.kind]?.label || rr.label,
    mode: style === "screening" ? "Online · done automatically"
      : rr.kind === "aiVideo" ? "Online · AI Interview Room"
      : rr.kind === "ai" ? "Online · online test"
      : rr.kind === "assignment" ? "Online · take-home assignment"
      : P ? `Online · ${P.label}` : null,
    duration: style === "screening" ? "No time needed from you"
      : rr.kind === "aiVideo" ? `${SCRIPT.length} spoken questions, answered one at a time`
      : rr.kind === "assignment" ? (isCurrent && c.assignment?.sent ? `Take-home, due ${c.assignment.due}` : "Take-home; the due date comes with the brief")
      : meeting ? `${meeting.duration} minutes` : null,
    when: status === "completed" ? "Completed" : status === "closed" ? "Closed"
      : style === "screening" ? "Happens automatically after you apply"
      : meeting ? (meetingStart(meeting) + (meeting.duration || 45) * 60000 < Date.now() ? `${c.scheduled} (this time has passed; the recruiter will confirm next steps)` : c.scheduled)
      : !isCurrent ? null
      : rr.kind === "aiVideo" ? "Any time in the next 3 days, from your interview link"
      : rr.kind === "assignment" ? (c.assignment?.sent ? `Due ${c.assignment.due}` : null)
      : rr.kind === "ai" ? "Use the test link sent to you"
      : null,
    link: meeting?.link && meetingStart(meeting) + (meeting.duration || 45) * 60000 >= Date.now() ? meeting.link : null,
  };

  /* 2. Round-specific topics */
  const listed = roleCfg.skills || [];
  const fallback = listed.length ? [] : ((ROLE_PROFILE[c.role] || {}).skills || []).slice(0, 5);
  const skills = (listed.length ? listed : fallback).map((s) => ({ name: s, study: findTopic(s)?.study || [] }));
  const resp = roleCfg.responsibilities || [];
  const kbTopic = (name) => KB.find((k) => k.name === name);
  const topics = { style, skills: [], skillsSource: listed.length ? "company" : fallback.length ? "general" : null, focus: [], general: [] };
  if (style === "screening") topics.focus.push("No preparation needed: your resume is reviewed automatically. Make sure it shows your most relevant skills and results.");
  if (style === "technical" || style === "general") {
    topics.skills = style === "general" ? skills.slice(0, 3) : skills;
    resp.slice(0, 4).forEach((x) => topics.focus.push(`Be ready to discuss how you would: ${x.charAt(0).toLowerCase() + x.slice(1)}`));
    if (rr.kind === "assignment") topics.focus.push("Read the brief twice, keep the solution focused, and include a short note explaining your choices.");
    if (rr.kind === "ai") topics.focus.push("Read each question fully before answering; answers are scored on correct concepts, relevance and clarity, not length.");
  }
  if (style === "behavioural" || style === "general") {
    ["Communication", "Teamwork and collaboration", "Motivation and culture fit"].forEach((n) => { const k = kbTopic(n); if (k) topics.general.push({ name: k.name, study: k.study }); });
    topics.focus.push(`Prepare 2–3 short stories from your own work using the STAR method (situation, task, action, result).`);
    topics.focus.push(`Be ready to explain why you want the ${c.role} role${client ? ` at ${client.name}` : ""}.`);
    if (resp[0]) topics.focus.push(`Think of an example that matches this responsibility: ${resp[0].charAt(0).toLowerCase() + resp[0].slice(1)}.`);
    if (rr.kind === "aiVideo") topics.focus.push("Answer the question directly first, then give one concrete example. Answers are scored on correct concepts, relevance and clarity, not length.");
  }

  /* 3. Interviewer details (only when the company allows it) */
  let interviewers = { shared: !!prep.shareInterviewers, people: [], note: null };
  if (rr.kind === "aiVideo") interviewers = { shared: true, people: [{ name: "Aria", designation: "AI interviewer", profile: "Asks the questions and scores your answers." }], note: null };
  else if (ai) interviewers = { shared: true, people: [], note: style === "screening" ? "Reviewed automatically; no interviewer." : "Automated assessment; no interviewer." };
  else if (!prep.shareInterviewers) interviewers.note = `${client?.name || "The company"} doesn't share interviewer details before the interview.`;
  else if (!meeting) interviewers.note = "Shared once your interview is scheduled.";
  else {
    const dir = prep.interviewers || [];
    interviewers.people = (meeting.interviewers || []).map((e) => dir.find((d) => d.email.toLowerCase() === e.toLowerCase())).filter(Boolean);
    const unknown = (meeting.interviewers || []).length - interviewers.people.length;
    if (!(meeting.interviewers || []).length) interviewers.note = "Interviewers haven't been confirmed yet.";
    else if (unknown > 0) interviewers.note = `${unknown} more interviewer${unknown > 1 ? "s" : ""}; details not provided.`;
  }

  /* 4. Technical setup checklist */
  const checklist = [];
  const add = (id, label, detail) => checklist.push({ id, label, detail });
  if (style === "screening" || status === "completed" || status === "closed") { /* nothing to set up */ }
  else if (rr.kind === "assignment") {
    add("device", "Laptop or desktop with your usual tools", "Set up the language, editor and tools you'll use before you start.");
    add("brief", "Read the assignment brief fully", "Note the requirements, the format and how to submit.");
    add("time", "Block time before the due date", "Plan to finish a day early so you can review your work.");
    add("internet", "Stable internet connection", "Needed to download the brief and submit your work.");
  } else {
    add("internet", "Stable internet connection", "Use a wired connection or sit close to your router, and pause downloads and streaming.");
    add("device", "Laptop or desktop ready", "Charged or plugged in. Phones aren't recommended.");
    if (rr.kind !== "ai") add("av", "Working webcam and microphone", "Test them beforehand and allow camera and microphone access in your browser.");
    add("browser", "Browser compatibility",
      P?.label === "Google Meet" ? "Google Meet runs in the browser: use the latest Chrome, Edge, Firefox or Safari. No install needed."
        : P?.label === "Microsoft Teams" ? "Use the Microsoft Teams app, or the latest Edge or Chrome."
        : ai ? "Use the latest Chrome or Edge, and allow pop-ups for the test page."
        : "Use an up-to-date browser. The meeting app is confirmed when the interview is scheduled.");
    add("room", "Quiet, well-lit environment", "Face a light source, and avoid background noise and interruptions.");
    if (ai && tools.proctoring) add("proctor", "Proctoring rules", "Proctoring is on: keep your face visible, stay on the interview tab, and make sure no one else is in the room.");
    if (meeting?.link) add("link", "Join link saved", meeting.link);
    if (meeting) add("early", "Join 5 minutes early", "So you can fix any audio or video issues before the start.");
    if (meeting?.notes) add("note", "From the recruiter", meeting.notes);
  }

  /* 5. Company & role */
  const company = {
    name: client?.name || null, industry: client?.industry || null, about: (prep.about || "").trim() || null,
    role: c.role, team: job?.team || null, location: job?.loc || null, experience: job?.exp || null,
    responsibilities: resp, skills: listed, qualifications: roleCfg.qualifications || [], info: (roleCfg.info || "").trim() || null,
  };
  return { round: r, label: rr.label, ai, status, format, topics, interviewers, checklist, company };
};

const PREP_STATUS = {
  current: ["Current round", "bg-violet-100 text-violet-700"], upcoming: ["Upcoming", "bg-slate-100 text-slate-600"],
  completed: ["Completed", "bg-emerald-100 text-emerald-700"], closed: ["Closed", "bg-rose-100 text-rose-700"],
};
const NotProvided = ({ children = "Not provided yet." }) => <span className="text-slate-400">{children}</span>;

function PrepKit({ c, clients, tools, onToggle }) {
  const p = pipelineFor(c, clients);
  const rounds = p.filter((r) => !isLocked(r));
  const idx = c.status === "hired" ? p.length : p.indexOf(c.stageId);
  const defaultRound = !isLocked(c.stageId) ? c.stageId : (rounds.find((r) => p.indexOf(r) > idx) || rounds[rounds.length - 1]);
  const [sel, setSel] = useState(defaultRound);
  useEffect(() => { setSel(defaultRound); }, [c.id, c.stageId]);
  if (!rounds.length) return <Card className="p-6 text-sm text-slate-500">This application has no interview rounds.</Card>;
  const r = rounds.includes(sel) ? sel : defaultRound;
  const kit = buildPrepKit(c, clients, r, tools);
  const done = (c.prepChecklist || {})[r] || {};
  const nDone = kit.checklist.filter((x) => done[x.id]).length;
  const Row = ({ label, children }) => <div className="flex gap-4 py-2 border-b border-slate-100 last:border-0 text-sm"><span className="w-28 shrink-0 text-slate-500">{label}</span><span className="text-slate-800">{children}</span></div>;
  const List = ({ items }) => <ul className="space-y-1">{items.map((x, i) => <li key={i} className="text-sm text-slate-700 flex gap-2"><span className="text-slate-300">•</span>{x}</li>)}</ul>;
  const [statusLabel, statusCls] = PREP_STATUS[kit.status];

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex items-center gap-3 mb-3">
          <Avatar name={c.name} size={40} />
          <div className="flex-1"><div className="font-semibold">Interview Preparation Kit</div><div className="text-sm text-slate-500">{c.role}{kit.company.name ? ` · ${kit.company.name}` : ""}</div></div>
          {c.status !== "active" && <StatusPill c={c} />}
        </div>
        <div className="flex flex-wrap gap-2">
          {rounds.map((x) => {
            const st = buildPrepKit(c, clients, x, tools).status;
            return (
              <button data-plain key={x} onClick={() => setSel(x)} className={`text-sm px-3 py-1.5 rounded-xl border flex items-center gap-2 ${x === r ? "border-violet-400 bg-violet-50 text-violet-800" : "border-slate-200 text-slate-600 hover:border-slate-300"}`}>
                <span className="text-xs text-slate-400">{p.indexOf(x) + 1}</span>{R(x).label}
                {st === "current" && <span className="w-1.5 h-1.5 rounded-full bg-violet-600" />}
                {st === "completed" && <CheckCircle2 size={12} className="text-emerald-600" />}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2 mt-3">
          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${statusCls}`}>{statusLabel}</span>
          <OwnerBadge owner={kit.ai ? "AI" : "Human"} />
          {kit.status === "upcoming" && <span className="text-xs text-slate-500">You'll get the date and details when you reach this round.</span>}
        </div>
      </Card>

      <div className="grid grid-cols-5 gap-4">
        <div className="col-span-3 space-y-4">
          <Card className="p-5">
            <div className="font-semibold text-sm mb-2 flex items-center gap-2"><Calendar size={14} className="text-violet-600" />Interview format &amp; duration</div>
            <Row label="Interview type">{kit.format.type} <span className="text-slate-500">{kit.format.kindLabel.toLowerCase() !== kit.format.type.toLowerCase() ? `· ${kit.format.kindLabel} ` : ""}· {kit.format.category}</span></Row>
            <Row label="Mode">{kit.format.mode || <NotProvided>Confirmed when the interview is scheduled.</NotProvided>}</Row>
            <Row label="Duration">{kit.format.duration || <NotProvided>{kit.ai ? "Shown when you open the test." : "Confirmed when the interview is scheduled."}</NotProvided>}</Row>
            <Row label="Date & time">{kit.format.when || <NotProvided>Not scheduled yet. You'll be notified.</NotProvided>}</Row>
            {kit.format.link && <div className="pt-2"><a href={kit.format.link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm font-medium text-white bg-violet-600 hover:bg-violet-700 rounded-xl px-3 py-2"><Video size={14} />Join interview</a></div>}
          </Card>

          <Card className="p-5">
            <div className="font-semibold text-sm mb-2 flex items-center gap-2"><GraduationCap size={14} className="text-violet-600" />Round-specific topics</div>
            {kit.topics.skills.length > 0 && (
              <div className="mb-3">
                <div className="text-xs font-medium text-slate-500 mb-1.5">Technical skills and concepts to prepare{kit.topics.skillsSource === "general" ? " (commonly needed for this role; the company hasn't listed its own yet)" : ""}</div>
                <div className="space-y-2">
                  {kit.topics.skills.map((s) => (
                    <div key={s.name} className="bg-slate-50 rounded-lg px-3 py-2">
                      <div className="text-sm font-medium">{s.name}</div>
                      {s.study.length > 0 && <div className="text-xs text-slate-600 mt-0.5">Review: {s.study.join(" · ")}</div>}
                    </div>
                  ))}
                </div>
              </div>
            )}
            {(kit.topics.style === "technical" || kit.topics.style === "general") && !kit.topics.skills.length && <div className="text-sm mb-3"><NotProvided>The company hasn't listed required skills for this role yet.</NotProvided></div>}
            {kit.topics.general.length > 0 && (
              <div className="mb-3">
                <div className="text-xs font-medium text-slate-500 mb-1.5">Topics for this round</div>
                <div className="space-y-2">{kit.topics.general.map((g) => <div key={g.name} className="bg-slate-50 rounded-lg px-3 py-2"><div className="text-sm font-medium">{g.name}</div><div className="text-xs text-slate-600 mt-0.5">{g.study.join(" · ")}</div></div>)}</div>
              </div>
            )}
            {kit.topics.focus.length > 0 && <div><div className="text-xs font-medium text-slate-500 mb-1.5">Important areas to focus on</div><List items={kit.topics.focus} /></div>}
          </Card>

          <Card className="p-5">
            <div className="font-semibold text-sm mb-2 flex items-center gap-2"><Building2 size={14} className="text-violet-600" />Company &amp; role</div>
            <Row label="Company">{kit.company.name || <NotProvided />}{kit.company.industry ? <span className="text-slate-500"> · {kit.company.industry}</span> : null}</Row>
            <Row label="Overview">{kit.company.about || <NotProvided>The company hasn't added an overview yet.</NotProvided>}</Row>
            <Row label="Role">{kit.company.role}{[kit.company.team, kit.company.location, kit.company.experience].filter(Boolean).length ? <span className="text-slate-500"> · {[kit.company.team, kit.company.location, kit.company.experience].filter(Boolean).join(" · ")}</span> : null}</Row>
            <Row label="Responsibilities">{kit.company.responsibilities.length ? <List items={kit.company.responsibilities} /> : <NotProvided />}</Row>
            <Row label="Required skills">{kit.company.skills.length ? kit.company.skills.join(", ") : <NotProvided />}</Row>
            <Row label="Qualifications">{kit.company.qualifications.length ? <List items={kit.company.qualifications} /> : <NotProvided />}</Row>
            {kit.company.info && <Row label="Good to know">{kit.company.info}</Row>}
          </Card>
        </div>

        <div className="col-span-2 space-y-4">
          <Card className="p-5">
            <div className="flex items-center gap-2 mb-2">
              <ClipboardList size={14} className="text-violet-600" />
              <div className="font-semibold text-sm flex-1">Technical setup checklist</div>
              {kit.checklist.length > 0 && <span className="text-xs text-slate-500">{nDone}/{kit.checklist.length} done</span>}
            </div>
            {kit.checklist.length > 0 && <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden mb-3"><div className="h-full bg-emerald-500 rounded-full" style={{ width: `${(100 * nDone) / kit.checklist.length}%`, transition: "width .3s" }} /></div>}
            {kit.checklist.length === 0 ? <div className="text-sm text-slate-500">{kit.status === "completed" ? "This round is complete." : kit.status === "closed" ? "This application is closed." : "Nothing to set up for this round."}</div> : (
              <div className="space-y-1">
                {kit.checklist.map((x) => (
                  <label key={x.id} className={`flex items-start gap-2.5 p-2 rounded-lg cursor-pointer hover:bg-slate-50 ${done[x.id] ? "opacity-70" : ""}`}>
                    <input type="checkbox" checked={!!done[x.id]} onChange={() => onToggle(c.id, r, x.id)} className="mt-0.5 accent-violet-600" />
                    <div className="min-w-0"><div className={`text-sm ${done[x.id] ? "line-through text-slate-500" : "text-slate-800"}`}>{x.label}</div><div className="text-xs text-slate-500 break-all">{x.detail}</div></div>
                  </label>
                ))}
              </div>
            )}
            {kit.checklist.length > 0 && nDone === kit.checklist.length && <div className="text-xs text-emerald-700 mt-2 flex items-center gap-1"><CheckCircle2 size={12} />You're all set for this round.</div>}
          </Card>

          <Card className="p-5">
            <div className="font-semibold text-sm mb-2 flex items-center gap-2"><UserCheck size={14} className="text-violet-600" />Interviewer details</div>
            {kit.interviewers.people.map((iv) => (
              <div key={iv.name + (iv.email || "")} className="flex items-start gap-2.5 py-2">
                <Avatar name={iv.name} size={32} />
                <div className="min-w-0"><div className="text-sm font-medium">{iv.name}</div><div className="text-xs text-slate-500">{iv.designation || <NotProvided>Designation not provided</NotProvided>}</div>{iv.profile && <div className="text-xs text-slate-600 mt-0.5">{iv.profile}</div>}</div>
              </div>
            ))}
            {kit.interviewers.note && <div className="text-sm text-slate-500">{kit.interviewers.note}</div>}
          </Card>
        </div>
      </div>
    </div>
  );
}

/* Client Settings: what the preparation kit may show candidates */
function PrepSettingsCard({ client, onSave }) {
  const init = () => JSON.parse(JSON.stringify(client.prep || { about: "", shareInterviewers: false, interviewers: [], roles: {} }));
  const [f, setF] = useState(init);
  const roles = Object.keys(f.roles || {});
  const [role, setRole] = useState(Object.keys(client.prep?.roles || {})[0] || "");
  const [newRole, setNewRole] = useState("");
  const addRole = () => {
    const name = newRole.trim();
    if (!name) return;
    setF((x) => ({ ...x, roles: { ...x.roles, [name]: x.roles?.[name] || {} } }));
    setRole(name); setNewRole("");
  };
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setF(init()); setErr(""); setRole(Object.keys(client.prep?.roles || {})[0] || ""); }, [client.id, client.prep]);
  const dirty = JSON.stringify(f) !== JSON.stringify(init());
  const rc = (f.roles || {})[role] || {};
  const setRole2 = (k, v) => setF({ ...f, roles: { ...(f.roles || {}), [role]: { ...rc, [k]: v } } });
  const lines = (v) => v.split("\n").map((x) => x.trim()).filter(Boolean);
  const setIv = (i, k, v) => setF({ ...f, interviewers: f.interviewers.map((x, j) => (j === i ? { ...x, [k]: v } : x)) });
  const save = async () => {
    const clean = { ...f, about: (f.about || "").trim(), interviewers: f.interviewers.map((x) => ({ name: (x.name || "").trim(), email: (x.email || "").trim(), designation: (x.designation || "").trim(), profile: (x.profile || "").trim() })) };
    const e = validatePrep(clean);
    if (e) return setErr(e);
    setBusy(true); setErr("");
    try { await onSave(client.id, clean); } catch (x) { setErr(x.message); }
    setBusy(false);
  };
  const ta = "w-full mt-1 border border-slate-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-violet-400";
  return (
    <Card className="p-5">
      <div className="flex items-start gap-3 mb-3">
        <div className="w-9 h-9 rounded-xl bg-violet-100 text-violet-600 flex items-center justify-center shrink-0"><GraduationCap size={17} /></div>
        <div className="flex-1">
          <div className="font-semibold text-sm">Candidate preparation kit</div>
          <div className="text-sm text-slate-500 mt-0.5">What {client.name}'s candidates see in their Interview Preparation Kit. Anything left empty is shown as "not provided".</div>
        </div>
      </div>
      <label className="text-xs text-slate-600 block">Company overview
        <textarea rows={3} value={f.about || ""} maxLength={2000} onChange={(e) => { setF({ ...f, about: e.target.value }); setErr(""); }} placeholder="What the company does, its products and customers" className={ta} />
      </label>

      <div className="mt-4 flex items-center gap-3">
        <div className="flex-1"><div className="text-sm font-medium">Share interviewer details with candidates</div><div className="text-xs text-slate-500">Shows the name, designation and profile of the interviewers on a scheduled interview.</div></div>
        <Toggle on={!!f.shareInterviewers} onChange={(v) => setF({ ...f, shareInterviewers: v })} />
      </div>
      <div className="mt-2 space-y-2">
        {f.interviewers.map((iv, i) => (
          <div key={i} className="grid grid-cols-12 gap-2 items-start">
            <input value={iv.name} onChange={(e) => setIv(i, "name", e.target.value)} placeholder="Name" className="col-span-3 border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
            <input value={iv.email} onChange={(e) => setIv(i, "email", e.target.value)} placeholder="Email (as used in scheduling)" className="col-span-3 border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
            <input value={iv.designation} onChange={(e) => setIv(i, "designation", e.target.value)} placeholder="Designation" className="col-span-2 border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
            <input value={iv.profile} onChange={(e) => setIv(i, "profile", e.target.value)} placeholder="Short profile (optional)" className="col-span-3 border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
            <button data-plain onClick={() => setF({ ...f, interviewers: f.interviewers.filter((_, j) => j !== i) })} title="Remove interviewer" className="col-span-1 p-1.5 rounded hover:bg-rose-50 text-rose-500 justify-self-center"><Trash2 size={15} /></button>
          </div>
        ))}
        <button data-plain onClick={() => setF({ ...f, interviewers: [...f.interviewers, { name: "", email: "", designation: "", profile: "" }] })} className="text-xs text-violet-700 flex items-center gap-1"><Plus size={12} />Add interviewer</button>
      </div>

      {(
        <div className="mt-4 pt-4 border-t border-slate-100">
          <div className="flex items-center gap-2 mb-2">
            <div className="text-sm font-medium flex-1">Role details</div>
            {roles.length > 0 && <select value={role} onChange={(e) => setRole(e.target.value)} className="border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white">{roles.map((x) => <option key={x}>{x}</option>)}</select>}
            <input value={newRole} onChange={(e) => setNewRole(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addRole()} placeholder="New job role" maxLength={120} className="border border-slate-200 rounded-lg px-2 py-1.5 text-sm" />
            <button data-plain type="button" onClick={addRole} className="text-sm text-violet-700 font-medium">Add role</button>
          </div>
          {role && (
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs text-slate-600">Responsibilities (one per line)<textarea rows={4} value={(rc.responsibilities || []).join("\n")} onChange={(e) => setRole2("responsibilities", lines(e.target.value))} className={ta} /></label>
            <label className="text-xs text-slate-600">Qualifications (one per line)<textarea rows={4} value={(rc.qualifications || []).join("\n")} onChange={(e) => setRole2("qualifications", lines(e.target.value))} className={ta} /></label>
            <label className="text-xs text-slate-600">Required skills (comma separated)<input value={(rc.skills || []).join(", ")} onChange={(e) => setRole2("skills", e.target.value.split(",").map((x) => x.trim()).filter(Boolean))} className={ta} /></label>
            <label className="text-xs text-slate-600">Important information<input value={rc.info || ""} maxLength={600} onChange={(e) => setRole2("info", e.target.value)} placeholder="e.g. Hybrid, 3 days in office" className={ta} /></label>
          </div>
          )}
        </div>
      )}
      {err && <div className="mt-3 text-sm bg-rose-50 text-rose-700 rounded-xl px-3 py-2">{err}</div>}
      <div className="flex justify-end gap-2 mt-3">
        <Btn variant="ghost" disabled={!dirty || busy} onClick={() => { setF(init()); setErr(""); }}><RotateCcw size={14} />Reset</Btn>
        <Btn disabled={!dirty || busy} onClick={save}><Save size={14} />{busy ? "Saving…" : "Save kit settings"}</Btn>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/*  CANDIDATE DRAWER                                                   */
/* ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ */
/*  OFFER + ONBOARDING (OfferGen / OnboardBot), real backend only      */
/* ------------------------------------------------------------------ */
function OfferOnboardingPanel({ c, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [form, setForm] = useState({ ctc: "", joiningDate: "" });
  const [signer, setSigner] = useState(c.name);
  const run = async (fn) => { setBusy(true); setErr(""); try { await fn(); await onChanged(); } catch (e) { setErr(e.message); } finally { setBusy(false); } };
  const offer = c.offer, ob = c.onboarding;
  const inputCls = "w-full border border-slate-200 rounded-lg px-3 py-2 text-sm";

  return (
    <div className="px-6 pt-6">
      <div className="rounded-2xl border border-slate-200 p-4">
        {c.stageId === "offer" ? (
          <>
            <div className="font-semibold text-sm mb-1 flex items-center gap-2"><FileText size={14} /> Offer (OfferGen)</div>
            {c.status !== "active" ? <div className="text-sm text-slate-500">This application is {c.status}.</div>
              : !offer || offer.status === "draft" ? (
                <>
                  {!offer && <div className="grid grid-cols-2 gap-2 my-2">
                    <input className={inputCls} placeholder="Annual pay, e.g. 18 LPA" value={form.ctc} onChange={(e) => setForm({ ...form, ctc: e.target.value })} />
                    <input className={inputCls} type="date" value={form.joiningDate} onChange={(e) => setForm({ ...form, joiningDate: e.target.value })} />
                  </div>}
                  {offer && <pre className="whitespace-pre-wrap text-xs bg-slate-50 rounded-lg p-3 my-2 max-h-48 overflow-auto">{offer.letter}</pre>}
                  <div className="flex gap-2">
                    {!offer
                      ? <Btn disabled={busy || !form.ctc.trim() || !form.joiningDate} onClick={() => run(() => api.draftOffer(c.id, form))}>Draft offer</Btn>
                      : <><Btn variant="ghost" disabled={busy} onClick={() => run(() => api.draftOffer(c.id, { ctc: offer.ctc, joiningDate: offer.joiningDate }))}>Redraft</Btn><Btn disabled={busy} onClick={() => run(() => api.sendOffer(c.id))}>Send for e-signing</Btn></>}
                  </div>
                </>
              ) : offer.status === "sent" ? (
                <>
                  <div className="text-sm text-slate-600 my-2">Offer sent. Record the candidate's response when it arrives (or they can sign in their portal).</div>
                  <input className={`${inputCls} mb-2`} value={signer} onChange={(e) => setSigner(e.target.value)} placeholder="Full name as signed" />
                  <div className="flex gap-2">
                    <Btn disabled={busy || signer.trim().length < 2} onClick={() => run(() => api.signOffer(c.id, { name: signer, accept: true }))}>Record e-signature</Btn>
                    <Btn variant="ghost" disabled={busy} onClick={() => run(() => api.signOffer(c.id, { name: signer, accept: false }))}>Candidate declined</Btn>
                  </div>
                </>
              ) : <div className="text-sm text-emerald-700 flex items-center gap-1 mt-1"><CheckCircle2 size={14} /> Signed by {offer.signedName}</div>}
          </>
        ) : (
          <>
            <div className="font-semibold text-sm mb-2 flex items-center gap-2"><ClipboardList size={14} /> Onboarding (OnboardBot)</div>
            {!ob ? <div className="text-sm text-slate-500">Onboarding record not created yet.</div> : (
              <>
                {ob.checklist.map((i) => (
                  <div key={i.id} className="flex items-center justify-between text-sm py-1.5 border-b border-slate-100 last:border-0">
                    <span>{i.label}</span>
                    <span className="flex gap-3 text-xs">
                      <label className="flex items-center gap-1"><input type="checkbox" checked={i.received} disabled={busy || c.status === "hired"} onChange={(e) => run(() => api.updateDoc(c.id, i.id, { received: e.target.checked }))} /> Received</label>
                      <label className="flex items-center gap-1"><input type="checkbox" checked={i.verified} disabled={busy || !i.received || c.status === "hired"} onChange={(e) => run(() => api.updateDoc(c.id, i.id, { verified: e.target.checked }))} /> Verified</label>
                    </span>
                  </div>
                ))}
                <div className="text-xs text-slate-500 mt-3">Welcome kit: {ob.welcomeKit.items.join(", ")}. Day 1{ob.dayOnePlan.date ? ` (${ob.dayOnePlan.date})` : ""}: {ob.dayOnePlan.agenda.join(" → ")}.</div>
                <div className="flex gap-2 mt-3">
                  <Btn variant="ghost" disabled={busy || ob.welcomeKit.prepared || c.status === "hired"} onClick={() => run(() => api.welcomeKit(c.id))}>{ob.welcomeKit.prepared ? "Welcome kit ready" : "Prepare welcome kit"}</Btn>
                  <Btn disabled={busy || ob.complete || c.status === "hired"} onClick={() => run(() => api.completeOnboarding(c.id))}>{c.status === "hired" ? "Hired" : "Complete onboarding"}</Btn>
                </div>
              </>
            )}
          </>
        )}
        {err && <div className="text-xs text-rose-600 mt-2">{err}</div>}
      </div>
    </div>
  );
}

function Drawer({ onReload, c, clients, notifs, actions, onClose, goInterview, openProfile, onSendMessage, onSaveFeedback, onDeleteFeedback, onGenerateAIFeedback, onSendFeedbackEmail, onSaveHints }) {
  const [tab, setTab] = useState("timeline");
  const p = pipelineFor(c, clients);
  const [moveTarget, setMoveTarget] = useState(c.stageId);
  const [extra, setExtra] = useState({ label: "", kind: "human", passMark: 60 });
  const [extraErr, setExtraErr] = useState("");
  useEffect(() => { setMoveTarget(c.stageId); }, [c.stageId]);
  const [viewRound, setViewRound] = useState(c.stageId);
  useEffect(() => { setViewRound(c.stageId); }, [c.id, c.stageId]);

  const st = R(c.stageId);
  const active = c.status === "active";
  const client = clients.find((x) => x.id === c.clientId);
  const scoreRounds = p.filter((r) => !isLocked(r));
  const canAdd = active && !END.includes(c.stageId);

  const addExtra = () => {
    const round = { id: `${c.clientId}-${uid()}`, label: extra.label.trim(), kind: extra.kind, ...(KINDS[extra.kind].scored ? { passMark: Number(extra.passMark) } : {}) };
    const err = actions.addRoundToCandidate(c.id, round);
    setExtraErr(err || "");
    if (!err) setExtra({ label: "", kind: "human", passMark: 60 });
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-slate-900/30" onClick={onClose} />
      <div className="relative w-[540px] max-w-full bg-white h-full overflow-y-auto shadow-2xl">
        <div className="p-6 border-b border-slate-200">
          <div className="flex items-start gap-3">
            <Avatar name={c.name} size={52} />
            <div className="flex-1">
              <div className="text-lg font-semibold">{c.name}</div>
              <div className="text-sm text-slate-500">{c.role} · {client?.name} · applied {c.applied}</div>
              <div className="text-xs text-slate-400 mt-1">{c.email} · {c.phone}</div>
              <button data-plain onClick={openProfile} className="text-xs text-violet-700 font-medium mt-1.5 flex items-center gap-1 hover:underline"><UserCircle size={12} />View full profile</button>
            </div>
            <button data-plain onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100"><X size={18} /></button>
          </div>

          <RoundStepper c={c} p={p} selected={viewRound} onSelect={setViewRound} className="mt-5" />
          <div className="mt-3 flex items-center gap-2 flex-wrap"><StatusPill c={c} />{active && <OwnerBadge owner={st.owner} />}<span className="text-xs text-slate-500">{active ? st.desc : ""}</span></div>

          <MeetingCard c={c} round={st.label} onReschedule={active ? () => actions.openSchedule(c.id) : null} onCancel={active ? () => actions.cancelInterview(c.id) : null} />
          {c.assignment?.sent && <div className="mt-3 text-sm bg-sky-50 text-sky-800 rounded-xl px-3 py-2 flex items-center gap-2"><ClipboardList size={14} />{st.label} sent · due {c.assignment.due}</div>}

          {API_BASE && hasResume(c.profile?.resumeFile) && <ScreenBox c={c} onDone={onReload} />}
          {API_BASE && active && ["ai", "aiVideo", "assignment"].includes(st.kind) && <ScoreBox key={c.stageId} id={c.id} onDone={onReload} />}
          {API_BASE && hasResume(c.profile?.resumeFile) && <Btn variant="ghost" className="mt-3" onClick={() => downloadResume(c)}><Download size={14} />Download resume</Btn>}
          {active && (
            <div className="flex flex-wrap gap-2 mt-4">
              {(isLocked(c.stageId) || st.kind === "ai") && <Btn onClick={() => actions.runAI(c.id)}><Bot size={14} />{isLocked(c.stageId) ? `Run ${st.tool}` : `Run AI evaluation`}</Btn>}
              {st.kind === "assignment" && !c.assignment?.sent && <Btn onClick={() => actions.sendAssignment(c.id)}><ClipboardList size={14} />Send assignment</Btn>}
              {st.kind === "assignment" && c.assignment?.sent && <Btn onClick={() => actions.scoreRound(c.id, c.stageId)}><Bot size={14} />Mark submitted &amp; AI review</Btn>}
              {st.kind === "aiVideo" && <Btn onClick={goInterview}><Video size={14} />Open AI Interview Room</Btn>}
              {st.kind === "human" && !c.scheduled && <Btn onClick={() => actions.openSchedule(c.id)}><Video size={14} />Schedule on Meet / Teams</Btn>}
              {st.kind === "human" && <Btn variant="success" onClick={() => actions.passHuman(c.id)}><CheckCircle2 size={14} />Record pass</Btn>}
              {END.includes(c.stageId) && !c.documents?.received && <Btn variant="ghost" onClick={() => actions.markDocuments(c.id)}><FileText size={14} />Mark documents received</Btn>}
              {END.includes(c.stageId) && c.documents?.received && <span className="text-xs px-2 py-1 rounded-lg bg-emerald-50 text-emerald-700 self-center flex items-center gap-1"><CheckCircle2 size={12} />Documents received</span>}
              <Btn variant="ghost" onClick={() => actions.nudge(c.id)}><Send size={14} />Send reminder</Btn>
              <Btn variant="danger" onClick={() => actions.reject(c.id, { by: "human", note: "Rejected by recruiter" })}><XCircle size={14} />Reject</Btn>
            </div>
          )}

          {active && (
            <div className="mt-4 space-y-3">
              <div className="bg-slate-50 rounded-xl p-3">
                <div className="text-xs font-medium text-slate-600 mb-1.5">Interview stage</div>
                <div className="flex gap-2">
                  <select value={moveTarget} onChange={(e) => setMoveTarget(e.target.value)} className="flex-1 border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white">
                    {p.map((s, i) => <option key={s} value={s}>{i + 1}. {R(s).label}</option>)}
                  </select>
                  <Btn variant="ghost" disabled={moveTarget === c.stageId} onClick={() => actions.moveTo(c.id, moveTarget)}><ArrowRight size={14} />Move</Btn>
                </div>
              </div>
              {canAdd && (
                <div className="bg-slate-50 rounded-xl p-3">
                  <div className="text-xs font-medium text-slate-600 mb-1.5">Add a round for this candidate only (after the current stage)</div>
                  <div className="flex gap-2">
                    <input value={extra.label} onChange={(e) => setExtra({ ...extra, label: e.target.value })} onKeyDown={(e) => e.key === "Enter" && extra.label.trim() && addExtra()}
                      placeholder="Type a round name, e.g. Manager round" maxLength={MAX_LABEL} className="flex-1 border border-slate-200 rounded-lg px-2 py-1.5 text-sm bg-white outline-none focus:border-violet-400" />
                    <KindSelect value={extra.kind} onChange={(k) => setExtra({ ...extra, kind: k })} className="!rounded-lg !py-1.5 w-40" />
                  </div>
                  <div className="flex items-center gap-2 mt-2">
                    {KINDS[extra.kind].scored && (
                      <label className="text-xs text-slate-600 flex items-center gap-1">Pass mark
                        <input type="number" min={0} max={100} value={extra.passMark} onChange={(e) => setExtra({ ...extra, passMark: e.target.value })} className="w-16 border border-slate-200 rounded-lg px-2 py-1 text-sm bg-white" />
                      </label>
                    )}
                    <div className="flex-1" />
                    <Btn variant="ghost" disabled={!extra.label.trim()} onClick={addExtra}><Plus size={14} />Add round</Btn>
                  </div>
                  {extraErr && <div className="text-xs text-rose-600 mt-1.5">{extraErr}</div>}
                </div>
              )}
            </div>
          )}

          <CommHistory c={c} clients={clients} notifs={notifs} round={viewRound} />
        </div>

        <div className="p-6 border-b border-slate-200">
          <div className="font-semibold text-sm mb-3 flex items-center gap-2"><Sparkles size={14} className="text-violet-600" />Scorecard</div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3">
            {scoreRounds.map((r) => <ScoreBar key={r} label={R(r).label} value={c.scores[r]} />)}
          </div>
        </div>

        <div className="p-6 border-b border-slate-200">
          <div className="font-semibold text-sm mb-1 flex items-center gap-2"><ClipboardList size={14} className="text-violet-600" />Round feedback</div>
          <div className="text-xs text-slate-500 mb-3">Showing feedback for the round selected above. Click a round number to see another round.</div>
          <RoundFeedback c={c} clients={clients} round={viewRound} onSave={onSaveFeedback} onDelete={onDeleteFeedback} />
        </div>

        <div className="p-6 border-b border-slate-200">
          <div className="font-semibold text-sm mb-1 flex items-center gap-2"><Sparkles size={14} className="text-violet-600" />AI feedback</div>
          <div className="text-xs text-slate-500 mb-3">Detailed feedback for the round selected above: automatic for AI-conducted rounds, from short hints for human-conducted rounds. You can email it to the candidate.</div>
          <AIFeedbackCard c={c} clients={clients} round={viewRound} onGenerate={onGenerateAIFeedback} onSendEmail={onSendFeedbackEmail} onSaveHints={onSaveHints} />
        </div>

        {API_BASE && (c.stageId === "offer" || c.stageId === "onboarding") && <OfferOnboardingPanel c={c} onChanged={actions.reload} />}

        <div className="p-6">
          <div className="flex gap-1 bg-slate-100 p-1 rounded-xl w-fit mb-4">
            {[["timeline", "Timeline"], ["notifs", `Communication (${notifs.length})`]].map(([k, l]) => (
              <button data-plain key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 text-sm rounded-lg ${tab === k ? "bg-white shadow-sm font-medium" : "text-slate-600"}`}>{l}</button>
            ))}
          </div>
          {tab === "timeline" ? (
            <div className="relative pl-6">
              <div className="absolute left-2.5 top-1 bottom-1 w-px bg-slate-200" />
              {c.history.map((h, i) => (
                <div key={i} className="relative mb-4">
                  <div className={`absolute -left-6 top-0.5 w-5 h-5 rounded-full flex items-center justify-center ${h.by === "ai" ? "bg-violet-100 text-violet-600" : "bg-amber-100 text-amber-600"}`}>{h.by === "ai" ? <Bot size={11} /> : <UserCheck size={11} />}</div>
                  <div className="text-sm">{h.text}</div>
                  <div className="text-xs text-slate-400">{h.t} · {h.by === "ai" ? "AI agent" : "Recruiter"}</div>
                </div>
              ))}
            </div>
          ) : (
            <Communication c={c} notifs={notifs} onSend={onSendMessage} />
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  CLIENT SETTINGS: per-company interview process                     */
/* ------------------------------------------------------------------ */

const EMPTY_ROUND = { label: "", kind: "human", passMark: 60, remind: true };
const RemindCheck = ({ value, onChange }) => (
  <label className="text-xs text-slate-600 flex items-center gap-1.5 cursor-pointer">
    <input type="checkbox" checked={value !== false} onChange={(e) => onChange(e.target.checked)} className="accent-violet-600" />Send candidate reminders
  </label>
);

/* Recruiter contact per client: where recruiter reminders are sent. */
function RecruiterCard({ client, onSave }) {
  const init = () => ({ name: client.recruiter?.name || "", email: client.recruiter?.email || "", phone: client.recruiter?.phone || "" });
  const [f, setF] = useState(init);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setF(init()); setErr(""); }, [client.id, client.recruiter]);
  const dirty = JSON.stringify(f) !== JSON.stringify(init());
  const save = async () => {
    const e = validateRecruiter(f);
    if (e) return setErr(e);
    setBusy(true); setErr("");
    try { await onSave(client.id, f); } catch (x) { setErr(x.message); }
    setBusy(false);
  };
  return (
    <Card className="p-5">
      <div className="flex items-start gap-3 mb-3">
        <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0"><AlarmClock size={17} /></div>
        <div className="flex-1">
          <div className="font-semibold text-sm">Recruiter contact for reminders</div>
          <div className="text-sm text-slate-500 mt-0.5">Recruiter reminders for {client.name} (reviews, scheduling, feedback, status updates) go here on the channels switched on above.{!f.email && !f.phone ? " Add an email or phone number to start receiving them." : ""}</div>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {[["name", "Name", "e.g. Riya Sharma"], ["email", "Email", "e.g. riya@company.com"], ["phone", "WhatsApp number", "e.g. +91 98765 43210"]].map(([k, l, ph]) => (
          <label key={k} className="text-xs text-slate-600">{l}
            <input value={f[k]} onChange={(e) => { setF({ ...f, [k]: e.target.value }); setErr(""); }} placeholder={ph} className="w-full mt-1 border border-slate-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-violet-400" />
          </label>
        ))}
      </div>
      {err && <div className="mt-2 text-sm bg-rose-50 text-rose-700 rounded-xl px-3 py-2">{err}</div>}
      <div className="flex justify-end mt-3"><Btn disabled={!dirty || busy} onClick={save}><Save size={14} />{busy ? "Saving…" : "Save contact"}</Btn></div>
    </Card>
  );
}

/* A new account has no companies yet: ask for the first one before showing the settings. */
function ClientSettings(props) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  if (props.clients.length) return <CompanySettings {...props} />;
  const add = async () => {
    if (!name.trim() || busy) return;
    setBusy(true); setError("");
    try { await props.onCreate(name.trim()); } catch (e) { setError(e.message); setBusy(false); }
  };
  return (
    <Card className="max-w-md mx-auto p-6">
      <div className="font-semibold">Add your first company</div>
      <div className="text-sm text-slate-500 mt-1 mb-3">Then create its interview rounds and job roles.</div>
      <input value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="Company name" maxLength={120} className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm mb-3" />
      {error && <div className="text-sm text-rose-700 mb-2">{error}</div>}
      <Btn disabled={!name.trim() || busy} onClick={add}><Plus size={14} />{busy ? "Adding…" : "Add company"}</Btn>
    </Card>
  );
}

function CompanySettings({ clients, candidates, onSave, onCreate, onToggleNotify, onSaveRecruiter, onSavePrep }) {
  const [sel, setSel] = useState(clients[0]?.id);
  const client = clients.find((c) => c.id === sel) || clients[0];
  const rounds = client.rounds;
  const [newRound, setNewRound] = useState(EMPTY_ROUND);
  const [editing, setEditing] = useState(null); // { id, label, kind, passMark }
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const [undo, setUndo] = useState({}); // clientId -> stack of previous round lists
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [notifySaving, setNotifySaving] = useState(false);
  const [drag, setDrag] = useState(null);               // index of the round being dragged
  const [over, setOver] = useState(null);               // { i, pos: "before" | "after" } drop target
  const [pendingMove, setPendingMove] = useState(null); // { from, to, id } waiting for Yes / No

  useEffect(() => { setErr(""); setEditing(null); setConfirmRemove(null); setNewRound(EMPTY_ROUND); setDrag(null); setOver(null); setPendingMove(null); }, [client.id]);

  const clientCands = candidates.filter((c) => c.clientId === client.id);
  const activeIn = (id) => clientCands.filter((c) => c.status === "active" && c.stageId === id && !(c.addedRounds || []).some((a) => a.id === id)).length;
  const undoStack = undo[client.id] || [];

  /* Every change is saved immediately, so the pipeline updates right away. */
  const persist = async (next, { record = true } = {}) => {
    setSaving(true); setErr("");
    try {
      await onSave(client.id, next);
      if (record) setUndo((u) => ({ ...u, [client.id]: [...(u[client.id] || []), rounds] }));
      return true;
    } catch (e) { setErr(e.message); return false; }
    finally { setSaving(false); }
  };

  const toRound = (f, id) => ({ id, label: f.label.trim(), kind: f.kind, ...(KINDS[f.kind].scored ? { passMark: Number(f.passMark) } : {}), ...(CANDIDATE_ACTION_KINDS.includes(f.kind) && f.remind === false ? { remind: false } : {}) });
  const check = (round, others) => validateRound(round) || (others.some((o) => o.id !== round.id && norm(o.label) === norm(round.label)) ? `"${round.label}" is already in this process.` : null);

  const add = async () => {
    const round = toRound(newRound, `${client.id}-${uid()}`);
    const e = check(round, rounds);
    if (e) return setErr(e);
    if (await persist([...rounds, round])) setNewRound({ ...EMPTY_ROUND, kind: newRound.kind });
  };
  const startEdit = (r) => { setEditing({ id: r.id, label: r.label, kind: r.kind, passMark: r.passMark ?? 60, remind: r.remind !== false }); setErr(""); setConfirmRemove(null); };
  const commitEdit = async () => {
    const round = toRound(editing, editing.id);
    const e = check(round, rounds);
    if (e) return setErr(e);
    if (await persist(rounds.map((d) => (d.id === round.id ? round : d)))) setEditing(null);
  };
  /* ---------- reordering (drag-and-drop or arrows), only after the user confirms ---------- */
  const reorder = (list, from, to) => { const n = [...list]; const [m] = n.splice(from, 1); n.splice(to, 0, m); return n; };
  const requestMove = (from, to) => {
    if (saving || editing || from == null || to < 0 || to >= rounds.length || from === to) return;
    setConfirmRemove(null); setErr("");
    setPendingMove({ from, to, id: rounds[from].id });
  };
  const cancelMove = () => { if (!saving) setPendingMove(null); };     // No: nothing changes, nothing is saved
  const confirmMove = async () => {                                     // Yes: move, then save
    const { from, to, id } = pendingMove;
    if (rounds[from]?.id !== id) { setPendingMove(null); setErr("The interview process changed while you were moving a round. Please try again."); return; }
    const next = reorder(rounds, from, to);
    // safety: same rounds, same settings, no duplicates, nothing lost
    if (next.length !== rounds.length || new Set(next.map((x) => x.id)).size !== next.length || next.some((x) => !rounds.includes(x))) {
      setPendingMove(null); setErr("Couldn't move the round safely. Nothing was changed."); return;
    }
    if (await persist(next)) setPendingMove(null);
    else setPendingMove(null); // the error is shown under the list; the saved order is unchanged
  };
  const move = (i, d) => requestMove(i, i + d);
  useEffect(() => {
    if (!pendingMove) return;
    const onKey = (e) => { if (e.key === "Escape") cancelMove(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pendingMove, saving]);
  const dropPos = (e) => { const rect = e.currentTarget.getBoundingClientRect(); return e.clientY < rect.top + rect.height / 2 ? "before" : "after"; };
  const targetIndex = (from, i, pos) => { const ins = pos === "after" ? i + 1 : i; return ins > from ? ins - 1 : ins; };
  const showLine = (i, pos) => drag != null && over?.i === i && over.pos === pos && targetIndex(drag, i, pos) !== drag;
  const remove = async (i) => {
    const r = rounds[i];
    if (activeIn(r.id) > 0 && confirmRemove !== r.id) return setConfirmRemove(r.id);
    if (editing?.id === r.id) setEditing(null);
    if (await persist(rounds.filter((_, k) => k !== i))) setConfirmRemove(null);
  };
  const undoLast = async () => {
    const prev = undoStack[undoStack.length - 1];
    if (!prev) return;
    if (await persist(prev, { record: false })) setUndo((u) => ({ ...u, [client.id]: undoStack.slice(0, -1) }));
  };
  const toggleNotify = async (channel, v) => {
    setNotifySaving(channel); setErr("");
    try { await onToggleNotify(client.id, channel, v); } catch (e) { setErr(e.message); }
    setNotifySaving(false);
  };
  const nc = notifyChannels(client);
  const create = async () => {
    if (!newName.trim()) return;
    const id = await onCreate(newName.trim());
    setSel(id); setNewName(""); setCreating(false);
  };

  const LockedRow = ({ id }) => (
    <div className="flex items-center gap-3 px-3 py-2.5 rounded-xl bg-slate-50 border border-dashed border-slate-200">
      <Lock size={14} className="text-slate-400" />
      <span className="flex-1 text-sm text-slate-600">{R(id).label}</span>
      <span className="text-xs text-slate-400">Always included</span>
    </div>
  );

  return (
    <div className="grid grid-cols-12 gap-4">
      <Card className="col-span-4 p-4 h-fit">
        <div className="flex items-center justify-between mb-3">
          <div className="font-semibold text-sm">Client companies</div>
          <button data-plain onClick={() => setCreating(!creating)} className="text-xs text-violet-600 flex items-center gap-1"><Plus size={12} />Add client</button>
        </div>
        {creating && (
          <div className="flex gap-2 mb-3">
            <input autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && create()} placeholder="Company name" className="flex-1 border border-slate-200 rounded-lg px-2 py-1.5 text-sm outline-none focus:border-violet-400" />
            <Btn onClick={create} disabled={!newName.trim()}>Add</Btn>
          </div>
        )}
        <div className="space-y-1">
          {clients.map((cl) => {
            const n = candidates.filter((c) => c.clientId === cl.id && c.status === "active").length;
            return (
              <button data-plain key={cl.id} onClick={() => setSel(cl.id)} className={`w-full flex items-center gap-3 p-2.5 rounded-xl text-left ${cl.id === client.id ? "bg-violet-50 ring-1 ring-violet-200" : "hover:bg-slate-50"}`}>
                <div className="w-9 h-9 rounded-xl bg-slate-900 text-white flex items-center justify-center text-sm font-semibold">{cl.name[0]}</div>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium truncate">{cl.name}</div>
                  <div className="text-xs text-slate-500">{cl.rounds.length} interview rounds · {n} active</div>
                </div>
                {!notifyChannels(cl).whatsapp && !notifyChannels(cl).email && <BellOff size={14} className="text-slate-400" title="Candidate notifications off" />}
              </button>
            );
          })}
        </div>
      </Card>

      <div className="col-span-8 space-y-4">
        <Card className="p-5">
          <div className="font-semibold">{client.name}: interview process</div>
          <div className="text-sm text-slate-500">Create any rounds this company needs, name them however you like, and put them in order. Changes save automatically and appear in the pipeline straight away. They apply only to {client.name}'s candidates.</div>

          <div className="mt-4 space-y-2">
            <LockedRow id="applied" />
            {rounds.map((raw, i) => {
              const r = decorate(raw);
              const n = activeIn(r.id);
              if (editing?.id === r.id) {
                return (
                  <div key={r.id} className="px-3 py-3 rounded-xl bg-violet-50/50 border border-violet-200 space-y-2">
                    <div className="flex items-center gap-2">
                      <span className="w-6 h-6 rounded-full bg-violet-100 text-violet-700 text-xs font-semibold flex items-center justify-center shrink-0">{i + 1}</span>
                      <input autoFocus value={editing.label} maxLength={MAX_LABEL} onChange={(e) => setEditing({ ...editing, label: e.target.value })}
                        onKeyDown={(e) => { if (e.key === "Enter") commitEdit(); if (e.key === "Escape") setEditing(null); }}
                        className="flex-1 border border-slate-200 rounded-xl px-3 py-2 text-sm bg-white outline-none focus:border-violet-400" />
                      <KindSelect value={editing.kind} onChange={(k) => setEditing({ ...editing, kind: k })} className="w-48" />
                    </div>
                    <div className="flex items-center gap-2 pl-8">
                      {KINDS[editing.kind].scored && (
                        <label className="text-xs text-slate-600 flex items-center gap-1">Pass mark
                          <input type="number" min={0} max={100} value={editing.passMark} onChange={(e) => setEditing({ ...editing, passMark: e.target.value })} className="w-16 border border-slate-200 rounded-lg px-2 py-1 text-sm bg-white" />
                        </label>
                      )}
                      {CANDIDATE_ACTION_KINDS.includes(editing.kind) && <RemindCheck value={editing.remind} onChange={(v) => setEditing({ ...editing, remind: v })} />}
                      <span className="text-xs text-slate-500">{KINDS[editing.kind].desc}</span>
                      <div className="flex-1" />
                      <Btn variant="ghost" onClick={() => { setEditing(null); setErr(""); }}><X size={14} />Cancel</Btn>
                      <Btn onClick={commitEdit} disabled={!editing.label.trim() || saving}><Check size={14} />Done</Btn>
                    </div>
                  </div>
                );
              }
              const canDrag = !saving && !editing && !pendingMove && rounds.length > 1;
              return (
                <div key={r.id}
                  onDragOver={(e) => { if (drag == null) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = "move"; const pos = dropPos(e); if (over?.i !== i || over?.pos !== pos) setOver({ i, pos }); }}
                  onDrop={(e) => { if (drag == null) return; e.preventDefault(); const to = targetIndex(drag, i, dropPos(e)); const from = drag; setDrag(null); setOver(null); requestMove(from, to); }}>
                  {showLine(i, "before") && <div className="h-1 -mt-1 mb-1 rounded-full bg-violet-500" data-drop-line="before" />}
                  <div draggable={canDrag}
                    onDragStart={(e) => { setDrag(i); if (e.dataTransfer) { e.dataTransfer.effectAllowed = "move"; try { e.dataTransfer.setData("text/plain", r.id); } catch (x) { /* some browsers need data set */ } } }}
                    onDragEnd={() => { setDrag(null); setOver(null); }}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl bg-white border transition ${drag === i ? "opacity-40 border-violet-300" : "border-slate-200"} ${canDrag ? "" : ""}`}>
                    <span title={canDrag ? "Drag to reorder" : ""} className={`shrink-0 text-slate-300 ${canDrag ? "cursor-grab hover:text-slate-500" : "opacity-40"}`}><GripVertical size={16} /></span>
                    <span className="w-6 h-6 rounded-full bg-violet-100 text-violet-700 text-xs font-semibold flex items-center justify-center shrink-0">{i + 1}</span>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium truncate">{r.label}</div>
                      <div className="text-xs text-slate-500 truncate">{KINDS[r.kind].label}{r.scored ? ` · pass mark ${r.passMark}` : ""}{CANDIDATE_ACTION_KINDS.includes(r.kind) && r.remind === false ? " · no candidate reminders" : ""} · {r.desc}</div>
                    </div>
                    {n > 0 && <span className="text-xs text-slate-500 shrink-0">{n} active</span>}
                    <OwnerBadge owner={r.owner} />
                    <div className="flex items-center shrink-0">
                      <button data-plain disabled={saving} onClick={() => startEdit(raw)} title="Edit round" className="p-1 rounded hover:bg-slate-100 text-slate-600 disabled:opacity-30"><Pencil size={15} /></button>
                      <button data-plain disabled={i === 0 || saving} onClick={() => move(i, -1)} title="Move up" className="p-1 rounded hover:bg-slate-100 disabled:opacity-30"><ChevronUp size={16} /></button>
                      <button data-plain disabled={i === rounds.length - 1 || saving} onClick={() => move(i, 1)} title="Move down" className="p-1 rounded hover:bg-slate-100 disabled:opacity-30"><ChevronDown size={16} /></button>
                      <button data-plain disabled={saving} onClick={() => remove(i)} title="Remove round" className="p-1 rounded hover:bg-rose-50 text-rose-500 disabled:opacity-30"><Trash2 size={15} /></button>
                    </div>
                  </div>
                  {showLine(i, "after") && <div className="h-1 mt-1 rounded-full bg-violet-500" data-drop-line="after" />}
                  {confirmRemove === r.id && (
                    <div className="mt-1 text-sm bg-amber-50 text-amber-800 rounded-xl px-3 py-2.5 flex items-center gap-2">
                      <AlertTriangle size={16} className="shrink-0" />
                      <span className="flex-1">{n} active candidate(s) are in {r.label}. They'll move to the next round and get notified.</span>
                      <Btn variant="ghost" onClick={() => setConfirmRemove(null)}>Cancel</Btn>
                      <Btn variant="danger" onClick={() => remove(i)}><Trash2 size={14} />Remove round</Btn>
                    </div>
                  )}
                </div>
              );
            })}
            {rounds.length === 0 && <div className="text-sm text-slate-500 px-3 py-3 text-center border border-dashed border-slate-200 rounded-xl">No interview rounds yet. Type your first round below.</div>}
            {rounds.length > 1 && <div className="text-xs text-slate-400 px-1 flex items-center gap-1"><GripVertical size={12} />Drag a round by its handle (or use the arrows) to change the order. You'll be asked to confirm.</div>}
            {pendingMove && (() => {
              const next = reorder(rounds, pendingMove.from, pendingMove.to);
              const moved = rounds[pendingMove.from];
              const before = next[pendingMove.to - 1], after = next[pendingMove.to + 1];
              const inRound = activeIn(moved.id);
              return (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
                  <div className="absolute inset-0 bg-slate-900/40" onClick={cancelMove} />
                  <div role="dialog" aria-modal="true" aria-labelledby="move-round-title" className="relative bg-white rounded-2xl shadow-2xl w-full max-w-md p-6">
                    <div className="flex items-start gap-3">
                      <div className="w-10 h-10 rounded-xl bg-violet-100 text-violet-600 flex items-center justify-center shrink-0"><GripVertical size={18} /></div>
                      <div>
                        <div id="move-round-title" className="font-semibold">Move interview round</div>
                        <div className="text-sm text-slate-600 mt-1">Are you sure you want to move this interview round to the selected position?</div>
                      </div>
                    </div>
                    <div className="mt-4 bg-slate-50 rounded-xl p-3 text-sm">
                      <div><b>{moved.label}</b>: position {pendingMove.from + 1} → {pendingMove.to + 1}</div>
                      <div className="text-xs text-slate-500 mt-0.5">{before ? `After ${before.label}` : "First, right after Applied"}{after ? `, before ${after.label}` : ", just before Offer"}</div>
                      <ol className="mt-2 space-y-0.5">
                        {next.map((x, k) => <li key={x.id} className={`text-xs flex gap-2 ${x.id === moved.id ? "text-violet-700 font-semibold" : "text-slate-600"}`}><span className="w-4 text-right text-slate-400">{k + 1}</span>{x.label}</li>)}
                      </ol>
                    </div>
                    {inRound > 0 && <div className="text-xs text-slate-500 mt-2">{inRound} candidate(s) currently in {moved.label} stay in that round.</div>}
                    <div className="flex justify-end gap-2 mt-5">
                      <Btn variant="ghost" disabled={saving} onClick={cancelMove}>No</Btn>
                      <Btn disabled={saving} onClick={confirmMove}>{saving ? "Saving…" : "Yes"}</Btn>
                    </div>
                  </div>
                </div>
              );
            })()}
            <LockedRow id="offer" />
            <LockedRow id="onboarding" />
          </div>

          <div className="mt-4 space-y-2">
            <div className="flex items-center gap-2">
              <input value={newRound.label} maxLength={MAX_LABEL} onChange={(e) => { setNewRound({ ...newRound, label: e.target.value }); setErr(""); }}
                onKeyDown={(e) => e.key === "Enter" && newRound.label.trim() && !saving && add()}
                placeholder="Type a round name, e.g. Group discussion, Code pairing, Home assignment"
                className="flex-1 border border-slate-200 rounded-xl px-3 py-2 text-sm bg-white outline-none focus:border-violet-400" />
              <KindSelect value={newRound.kind} onChange={(k) => setNewRound({ ...newRound, kind: k })} className="w-48" />
              {KINDS[newRound.kind].scored && (
                <input type="number" min={0} max={100} value={newRound.passMark} title="Pass mark" onChange={(e) => setNewRound({ ...newRound, passMark: e.target.value })}
                  className="w-20 border border-slate-200 rounded-xl px-3 py-2 text-sm bg-white" />
              )}
              <Btn variant="ghost" onClick={add} disabled={!newRound.label.trim() || saving}><Plus size={14} />Add round</Btn>
            </div>
            <div className="text-xs text-slate-500 pl-1 flex items-center gap-3"><span className="flex-1">{KINDS[newRound.kind].desc}{KINDS[newRound.kind].scored ? ". The number is the pass mark (0–100)." : "."}</span>
              {CANDIDATE_ACTION_KINDS.includes(newRound.kind) && <RemindCheck value={newRound.remind} onChange={(v) => setNewRound({ ...newRound, remind: v })} />}</div>
          </div>

          {err && <div className="mt-3 text-sm bg-rose-50 text-rose-700 rounded-xl px-3 py-2">{err}</div>}

          <div className="mt-5 flex items-center gap-2 pt-4 border-t border-slate-100">
            <span className="text-xs text-slate-500 flex items-center gap-1.5">
              {saving ? <><Clock size={12} />Saving…</> : <><CheckCircle2 size={12} className="text-emerald-500" />All changes saved · pipeline updated</>}
            </span>
            <div className="flex-1" />
            <Btn variant="ghost" disabled={!undoStack.length || saving} onClick={undoLast}><Undo2 size={14} />Undo last change</Btn>
          </div>
        </Card>

        <Card className="p-5">
          <div className="flex items-start gap-3 mb-3">
            <div className="w-9 h-9 rounded-xl bg-violet-100 text-violet-600 flex items-center justify-center shrink-0">{!nc.whatsapp && !nc.email ? <BellOff size={17} /> : <Bell size={17} />}</div>
            <div className="flex-1">
              <div className="font-semibold text-sm">Notify candidates on each round update</div>
              <div className="text-sm text-slate-500 mt-0.5">
                {!nc.whatsapp && !nc.email
                  ? `Off: ${client.name}'s candidates won't get automatic messages when their round or status changes.`
                  : `${client.name}'s candidates get ${[nc.whatsapp && "a WhatsApp message", nc.email && "an email"].filter(Boolean).join(" and ")} whenever their interview round or status changes.`}
              </div>
              <div className="text-xs text-slate-400 mt-1">Round moves, scheduling, assignments, offers, rejections. Each channel works on its own.</div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            {[["whatsapp", "WhatsApp", MessageCircle, "Sent to the candidate's phone number"], ["email", "Email", Mail, "Sent to the candidate's email address"]].map(([k, l, I, d]) => (
              <div key={k} className={`flex items-center gap-3 p-3 rounded-xl border ${nc[k] ? "border-violet-200 bg-violet-50/50" : "border-slate-200"}`}>
                <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${nc[k] ? "bg-violet-600 text-white" : "bg-slate-100 text-slate-500"}`}><I size={16} /></div>
                <div className="flex-1 min-w-0"><div className="text-sm font-medium">{l} notifications</div><div className="text-xs text-slate-500">{nc[k] ? d : "Off"}</div></div>
                <div className={notifySaving === k ? "opacity-50 pointer-events-none" : ""}><Toggle on={nc[k]} onChange={(v) => toggleNotify(k, v)} /></div>
              </div>
            ))}
          </div>
        </Card>

        <RecruiterCard client={client} onSave={onSaveRecruiter} />

        <PrepSettingsCard client={client} onSave={onSavePrep} />

        <Card className="p-5">
          <div className="font-semibold text-sm mb-3">Candidate journey preview</div>
          <div className="flex items-center flex-wrap gap-1.5">
            {[LOCKED.applied, ...rounds.map(decorate), LOCKED.offer, LOCKED.onboarding].map((r, i, arr) => (
              <React.Fragment key={r.id}>
                <span className={`text-xs px-2.5 py-1 rounded-full ${r.kind === "locked" ? "bg-slate-100 text-slate-600" : r.owner === "AI" ? "bg-violet-100 text-violet-700" : "bg-amber-100 text-amber-700"}`}>{r.label}</span>
                {i < arr.length - 1 && <ChevronRight size={12} className="text-slate-300" />}
              </React.Fragment>
            ))}
          </div>
          <div className="text-xs text-slate-500 mt-3">Open roles: {JOBS.filter((j) => j.clientId === client.id).map((j) => j.role).join(", ") || "none yet"}</div>
        </Card>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  AI INTERVIEW ROOM                                                  */
/* ------------------------------------------------------------------ */

function InterviewRoom({ candidates, initialId, onSubmit, settings }) {
  const queue = candidates.filter((c) => c.status === "active" && R(c.stageId).kind === "aiVideo");
  const others = candidates.filter((c) => c.status === "active" && R(c.stageId).kind !== "aiVideo");
  const [cid, setCid] = useState(initialId || queue[0]?.id || null);
  const [phase, setPhase] = useState("idle");
  const [lines, setLines] = useState([]);
  const [step, setStep] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [m, setM] = useState({ communication: 0, technical: 0, confidence: 0, relevance: 0 });
  const [submitted, setSubmitted] = useState(false);
  const base = useRef({});
  const endRef = useRef(null);
  const c = candidates.find((x) => x.id === cid);

  const reset = () => { setPhase("idle"); setLines([]); setStep(0); setElapsed(0); setM({ communication: 0, technical: 0, confidence: 0, relevance: 0 }); setSubmitted(false); };
  const pick = (id) => { setCid(id); reset(); };
  const start = () => {
    reset();
    base.current = { communication: rand(62, 92), technical: rand(55, 94), confidence: rand(60, 90), relevance: rand(65, 95) };
    setPhase("live");
  };

  useEffect(() => {
    if (phase !== "live") return;
    const t = setInterval(() => {
      setElapsed((e) => e + 2);
      setStep((s) => {
        const total = SCRIPT.length * 2;
        if (s >= total) { setPhase("done"); return s; }
        const item = SCRIPT[Math.floor(s / 2)];
        const isQ = s % 2 === 0;
        setLines((l) => [...l, { who: isQ ? "ai" : "cand", text: isQ ? item.q.replace("{first}", firstName(c?.name || "there")) : item.a }]);
        if (!isQ) setM(() => Object.fromEntries(Object.entries(base.current).map(([k, v]) => [k, Math.min(99, Math.max(30, v + rand(-6, 6)))])));
        return s + 1;
      });
    }, 1600);
    return () => clearInterval(t);
  }, [phase, c]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }); }, [lines]);

  const overall = Math.round((m.communication + m.technical + m.confidence + m.relevance) / 4);
  const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  const sentiment = m.confidence > 78 ? "Confident" : m.confidence > 62 ? "Calm" : m.confidence ? "Nervous" : "–";
  const passMark = c && R(c.stageId).kind === "aiVideo" ? R(c.stageId).passMark ?? 65 : 65;
  const pass = overall >= passMark;

  return (
    <div className="grid grid-cols-12 gap-4">
      <Card className="col-span-3 p-4 h-fit">
        <div className="font-semibold text-sm mb-3">Interview queue</div>
        {queue.length === 0 && <div className="text-xs text-slate-500 mb-2">No one is at an AI video interview round right now.</div>}
        <div className="space-y-1">
          {queue.map((q) => (
            <button data-plain key={q.id} onClick={() => pick(q.id)} className={`w-full flex items-center gap-2 p-2 rounded-xl text-left ${cid === q.id ? "bg-violet-50 ring-1 ring-violet-200" : "hover:bg-slate-50"}`}>
              <Avatar name={q.name} size={28} /><div className="min-w-0"><div className="text-sm font-medium truncate">{q.name}</div><div className="text-xs text-slate-500 truncate">{q.role} · {R(q.stageId).label}</div></div>
            </button>
          ))}
        </div>
        <div className="text-xs text-slate-400 mt-4 mb-1">Practice run with another candidate</div>
        <select value={queue.some((q) => q.id === cid) ? "" : cid || ""} onChange={(e) => e.target.value && pick(e.target.value)} className="w-full border border-slate-200 rounded-xl px-2 py-1.5 text-sm">
          <option value="">Select…</option>{others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </select>
        <div className="mt-5 pt-4 border-t border-slate-100 space-y-2">
          <div className="text-xs font-semibold text-slate-500">ACTIVE AI TOOLS</div>
          {[["proctoring", "Proctoring & face check"], ["sentiment", "Sentiment analysis"], ["biasGuard", "Bias guard (name/gender masked)"]].map(([k, l]) => (
            <div key={k} className="flex items-center gap-2 text-xs"><ShieldCheck size={12} className={settings.tools[k] ? "text-emerald-500" : "text-slate-300"} /><span className={settings.tools[k] ? "" : "text-slate-400 line-through"}>{l}</span></div>
          ))}
        </div>
      </Card>

      <div className="col-span-6 space-y-4">
        <div className="rounded-2xl bg-slate-950 p-4 relative overflow-hidden" style={{ height: 300 }}>
          <div className="absolute top-4 left-4 flex items-center gap-2 text-xs text-white/80">
            {phase === "live" && <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" />}
            {phase === "live" ? `LIVE · ${fmt(elapsed)}` : phase === "done" ? "Interview completed" : "Ready"}
          </div>
          <div className="h-full flex items-center justify-center">
            <div className="text-center">
              <div className={`w-28 h-28 rounded-full mx-auto bg-gradient-to-br from-violet-500 to-fuchsia-500 flex items-center justify-center ${phase === "live" && lines[lines.length - 1]?.who === "ai" ? "animate-pulse" : ""}`}
                style={{ boxShadow: phase === "live" ? "0 0 60px rgba(167,139,250,.6)" : "none" }}>
                <Bot size={44} className="text-white" />
              </div>
              <div className="text-white mt-3 font-medium">Aria · AI Interviewer</div>
              <div className="text-white/50 text-xs">{c ? `${c.role} interview kit · 5 questions` : "Select a candidate"}</div>
            </div>
          </div>
          {c && (
            <div className="absolute bottom-4 right-4 w-36 h-24 rounded-xl bg-slate-800 border border-white/10 flex flex-col items-center justify-center">
              <Avatar name={c.name} size={40} />
              <div className="text-white/80 text-xs mt-1 flex items-center gap-1">{phase === "live" && lines[lines.length - 1]?.who === "cand" && <Mic size={10} className="text-emerald-400" />}{c.name}</div>
            </div>
          )}
        </div>

        <div className="flex gap-2">
          {phase !== "live" && <Btn disabled={!c} onClick={start}><Play size={14} />{phase === "done" ? "Restart interview" : "Start AI interview"}</Btn>}
          {phase === "live" && <Btn variant="danger" onClick={() => setPhase("done")}><Square size={14} />End early</Btn>}
          <div className="flex-1" />
          <span className="text-xs text-slate-500 self-center">Question {Math.min(Math.floor(step / 2) + (phase === "idle" ? 0 : 1), 5)}/5</span>
        </div>

        <Card className="p-4">
          <div className="font-semibold text-sm mb-3 flex items-center gap-2"><FileText size={14} />Live transcript</div>
          <div className="space-y-3 max-h-64 overflow-y-auto pr-1">
            {lines.length === 0 && <div className="text-sm text-slate-400">The transcript will appear here once the interview starts.</div>}
            {lines.map((l, i) => (
              <div key={i} className={`flex gap-2 ${l.who === "cand" ? "flex-row-reverse" : ""}`}>
                <div className={`max-w-[80%] text-sm rounded-2xl px-3 py-2 ${l.who === "ai" ? "bg-violet-50 text-violet-900" : "bg-slate-100 text-slate-800"}`}>{l.text}</div>
              </div>
            ))}
            <div ref={endRef} />
          </div>
        </Card>
      </div>

      <div className="col-span-3 space-y-4">
        <Card className="p-4 space-y-3">
          <div className="font-semibold text-sm flex items-center gap-2"><Activity size={14} />Live AI evaluation</div>
          <ScoreBar label="Communication" value={m.communication || null} />
          <ScoreBar label="Technical depth" value={m.technical || null} />
          <ScoreBar label="Confidence" value={m.confidence || null} />
          <ScoreBar label="Answer relevance" value={m.relevance || null} />
          <div className="flex justify-between text-xs pt-2 border-t border-slate-100"><span className="text-slate-500">Sentiment</span><span className="font-medium">{sentiment}</span></div>
          <div className="flex justify-between text-xs"><span className="text-slate-500">Integrity</span><span className="font-medium text-emerald-600">{phase === "idle" ? "–" : "No flags"}</span></div>
        </Card>

        {phase === "done" && c && (
          <Card className="p-4">
            <div className="text-xs text-slate-500">AI recommendation</div>
            <div className="flex items-end gap-2 mt-1"><div className="text-4xl font-semibold">{overall}</div><div className="text-sm text-slate-500 mb-1">/ 100</div></div>
            <div className={`mt-2 text-sm font-medium ${pass ? "text-emerald-600" : "text-rose-600"}`}>{pass ? "✓ Advance to the next round" : "✗ Below pass mark"} ({passMark})</div>
            <div className="text-xs text-slate-600 mt-3 space-y-1">
              <div>+ Clear, structured answers (STAR format)</div>
              <div>+ Gives measurable impact</div>
              <div>− Could go deeper on system design</div>
            </div>
            <Btn className="w-full mt-4" disabled={submitted} onClick={() => { onSubmit(c.id, overall, { transcript: lines, metrics: m }); setSubmitted(true); }}>
              <Send size={14} />{submitted ? "Report submitted" : "Submit report & notify candidate"}
            </Btn>
          </Card>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  REMINDERS: pending reminders, history and settings                  */
/* ------------------------------------------------------------------ */

const RSTATUS = {
  scheduled: ["Scheduled", "bg-slate-100 text-slate-600"],
  due: ["Due to send", "bg-amber-100 text-amber-700"],
  reminded: ["Reminded", "bg-violet-100 text-violet-700"],
  sent: ["Reminder sent", "bg-violet-100 text-violet-700"],
  max: ["Max reminders sent", "bg-slate-200 text-slate-700"],
};
const AudienceChip = ({ a }) => a === "recruiter"
  ? <span className="text-xs px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-700">Recruiter</span>
  : <span className="text-xs px-1.5 py-0.5 rounded-md bg-sky-50 text-sky-700">Candidate</span>;

function RemindersPage({ data, onSendNow, onRunNow, onSaveSettings, openCandidate, go }) {
  const { settings, pending, history } = data;
  const [tab, setTab] = useState("pending");
  const [aud, setAud] = useState("all");
  const [type, setType] = useState("all");
  const [openRow, setOpenRow] = useState(null);
  const [busy, setBusy] = useState(null);
  const [form, setForm] = useState(null);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => { if (tab === "settings") { setForm(JSON.parse(JSON.stringify(settings))); setErr(""); setSaved(false); } }, [tab]);

  const filt = (x) => (aud === "all" || x.audience === aud) && (type === "all" || x.type === type);
  const rows = pending.filter(filt);
  const hist = history.filter(filt);
  const dayAgo = Date.now() - 24 * HOUR;
  const kpis = [
    ["Recruiter actions pending", pending.filter((p) => p.audience === "recruiter").length, UserCheck],
    ["Candidate actions pending", pending.filter((p) => p.audience === "candidate").length, Users],
    ["Overdue", pending.filter((p) => p.overdue).length, AlertTriangle],
    ["Reminders sent (24 h)", history.filter((h) => Date.parse(h.sentAt) >= dayAgo).length, Send],
  ];
  const sendNow = async (key) => { setBusy(key); try { await onSendNow(key); } finally { setBusy(null); } };
  const setT = (k, field, v) => setForm({ ...form, types: { ...form.types, [k]: { ...form.types[k], [field]: v } } });
  const save = async () => {
    const clean = { enabled: form.enabled, types: Object.fromEntries(Object.entries(form.types).map(([k, c]) => [k, {
      on: c.on, ...(FIXED_DUE[k] ? {} : { dueAfter: Number(c.dueAfter) }), lead: Number(c.lead), every: Number(c.every), max: Number(c.max) }])) };
    const e = validateReminderSettings(clean);
    if (e) return setErr(e);
    try { await onSaveSettings(clean); setErr(""); setSaved(true); setTimeout(() => setSaved(false), 2000); } catch (x) { setErr(x.message); }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-4 gap-4">
        {kpis.map(([l, v, I]) => (
          <Card key={l} className="p-5">
            <div className="flex items-center justify-between text-slate-500 text-sm">{l}<I size={16} /></div>
            <div className="text-3xl font-semibold mt-2">{v}</div>
          </Card>
        ))}
      </div>

      <div className="flex items-center gap-3">
        <div className="flex gap-1 bg-white border border-slate-200 p-1 rounded-xl">
          {[["pending", `Pending (${pending.length})`], ["history", `History (${history.length})`], ["settings", "Settings"]].map(([k, l]) => (
            <button data-plain key={k} onClick={() => setTab(k)} className={`px-3 py-1.5 text-sm rounded-lg ${tab === k ? "bg-slate-900 text-white" : "text-slate-600"}`}>{l}</button>
          ))}
        </div>
        {tab !== "settings" && (
          <>
            <select value={aud} onChange={(e) => setAud(e.target.value)} className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm">
              <option value="all">Recruiters &amp; candidates</option><option value="recruiter">Recruiter reminders</option><option value="candidate">Candidate reminders</option>
            </select>
            <select value={type} onChange={(e) => setType(e.target.value)} className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm">
              <option value="all">All reminder types</option>
              {Object.entries(REMINDER_TYPES).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
            </select>
          </>
        )}
        <div className="flex-1" />
        <span className={`text-xs flex items-center gap-1.5 ${settings.enabled ? "text-emerald-600" : "text-slate-500"}`}>
          <span className={`w-2 h-2 rounded-full ${settings.enabled ? "bg-emerald-500" : "bg-slate-400"}`} />{settings.enabled ? "Automatic reminders on · checked every 30 s" : "Automatic reminders paused"}
        </span>
        <Btn variant="ghost" onClick={onRunNow}><Zap size={14} />Run check now</Btn>
      </div>

      {tab === "pending" && (
        <Card className="overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 text-left">
              <tr>{["Candidate", "Reminder", "Due", "Status", "Sent", "Next reminder", ""].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((p) => {
                const [sl, sc] = RSTATUS[p.status] || RSTATUS.scheduled;
                return (
                  <tr key={p.key} className="align-top">
                    <td className="px-4 py-3"><button data-plain onClick={() => openCandidate(p.cid)} className="flex items-center gap-2.5 text-left hover:underline"><Avatar name={p.name} size={28} /><div><div className="font-medium">{p.name}</div><div className="text-xs text-slate-500">{p.role}</div></div></button></td>
                    <td className="px-4 py-3"><div className="flex items-center gap-1.5 flex-wrap"><span className="font-medium">{REMINDER_TYPES[p.type].label}</span><AudienceChip a={p.audience} /></div><div className="text-xs text-slate-500">{p.roundLabel}</div></td>
                    <td className="px-4 py-3"><div className={p.overdue ? "text-rose-600 font-medium" : ""}>{fmtWhen(p.dueAt)}</div>{p.overdue && <div className="text-xs text-rose-600">Overdue</div>}</td>
                    <td className="px-4 py-3">
                      <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${sc}`}>{sl}</span>
                      {p.blocked && <div className="text-xs text-amber-700 mt-1 flex items-center gap-1"><AlertTriangle size={11} />{p.blocked}</div>}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{p.count}{p.last ? <div className="text-xs text-slate-400">last {fmtWhen(p.last)}</div> : null}</td>
                    <td className="px-4 py-3 text-slate-600">{p.next ? fmtWhen(p.next) : "–"}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <Btn variant="ghost" disabled={busy === p.key || !!p.blocked} onClick={() => sendNow(p.key)}><Send size={13} />{busy === p.key ? "Sending…" : "Send now"}</Btn>
                    </td>
                  </tr>
                );
              })}
              {rows.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-slate-400"><span className="lc-empty-icon"><Sparkles size={22} /></span>No pending actions right now. Everything is up to date.</td></tr>}
            </tbody>
          </table>
        </Card>
      )}

      {tab === "history" && (
        <Card className="overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 text-left">
              <tr>{["Sent", "Candidate", "Reminder", "To", "Channels", "Sent by", "Action status"].map((h) => <th key={h} className="px-4 py-3 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {hist.map((h) => (
                <React.Fragment key={h.id}>
                  <tr onClick={() => setOpenRow(openRow === h.id ? null : h.id)} className="cursor-pointer hover:bg-slate-50 align-top">
                    <td className="px-4 py-3 whitespace-nowrap">{fmtWhen(Date.parse(h.sentAt))}</td>
                    <td className="px-4 py-3 font-medium">{h.name}</td>
                    <td className="px-4 py-3"><div className="flex items-center gap-1.5 flex-wrap">{REMINDER_TYPES[h.type]?.label}<AudienceChip a={h.audience} /></div><div className="text-xs text-slate-500">{h.roundLabel}</div></td>
                    <td className="px-4 py-3 text-xs text-slate-600 break-all">{(h.to || []).join(", ")}</td>
                    <td className="px-4 py-3"><div className="flex gap-1">{h.channels.map((ch) => { const I = CHANNELS[ch].icon; return <span key={ch} className="text-xs bg-slate-100 rounded-md px-1.5 py-0.5 flex items-center gap-1 text-slate-600"><I size={10} />{CHANNELS[ch].label}</span>; })}</div></td>
                    <td className="px-4 py-3 text-xs text-slate-600">{h.mode === "manual" ? "Recruiter (Send now)" : "Automatic"}</td>
                    <td className="px-4 py-3">{h.resolved ? <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">Completed · reminders stopped</span> : <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">Still pending</span>}</td>
                  </tr>
                  {openRow === h.id && (
                    <tr className="bg-slate-50"><td colSpan={7} className="px-4 py-3"><div className="text-sm font-medium">{h.title}</div><div className="text-sm text-slate-700 mt-1 whitespace-pre-wrap">{h.body}</div></td></tr>
                  )}
                </React.Fragment>
              ))}
              {hist.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-slate-400">No reminders have been sent yet.</td></tr>}
            </tbody>
          </table>
        </Card>
      )}

      {tab === "settings" && form && (
        <Card className="p-5">
          <div className="flex items-start gap-3 mb-4">
            <div className="flex-1">
              <div className="font-semibold">Automatic reminders</div>
              <div className="text-sm text-slate-500">Reminders go out on WhatsApp and Email following each client's switches in <button data-plain onClick={() => go("clients")} className="text-violet-700 hover:underline">Client Settings</button>. Recruiter reminders go to the client's recruiter contact, and feedback reminders also go to the interviewers on the meeting. A reminder stops as soon as its action is done, and never repeats faster than its interval.</div>
            </div>
            <Toggle on={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
          </div>
          <table className="w-full text-sm">
            <thead className="text-xs text-slate-500 text-left border-b border-slate-200">
              <tr>{["", "Reminder", "Due", "First reminder", "Repeat every", "Max"].map((h) => <th key={h} className="py-2 pr-3 font-medium">{h}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {Object.entries(REMINDER_TYPES).map(([k, t]) => {
                const c = form.types[k];
                const numIn = (field, w = "w-20") => <input type="number" min={0} step="any" value={c[field]} onChange={(e) => setT(k, field, e.target.value)} className={`${w} border border-slate-200 rounded-lg px-2 py-1 text-sm`} />;
                return (
                  <tr key={k} className={c.on ? "" : "opacity-50"}>
                    <td className="py-2.5 pr-3"><Toggle on={c.on} onChange={(v) => setT(k, "on", v)} /></td>
                    <td className="py-2.5 pr-3"><div className="font-medium flex items-center gap-1.5">{t.label}<AudienceChip a={t.audience} /></div></td>
                    <td className="py-2.5 pr-3 text-xs text-slate-600">{FIXED_DUE[k] ? <span>At {t.due}</span> : <span className="flex items-center gap-1">{numIn("dueAfter")} h {t.due}</span>}</td>
                    <td className="py-2.5 pr-3 text-xs text-slate-600"><span className="flex items-center gap-1">{numIn("lead")} h before due</span></td>
                    <td className="py-2.5 pr-3 text-xs text-slate-600"><span className="flex items-center gap-1">{numIn("every")} h</span></td>
                    <td className="py-2.5 pr-3">{numIn("max", "w-14")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="text-xs text-slate-500 mt-3">Hours can be decimals, for example 0.5 for 30 minutes. "Repeat every 0" sends a single reminder.</div>
          {err && <div className="mt-3 text-sm bg-rose-50 text-rose-700 rounded-xl px-3 py-2">{err}</div>}
          <div className="flex justify-end gap-2 mt-4">
            {saved && <span className="text-sm text-emerald-600 self-center flex items-center gap-1"><CheckCircle2 size={14} />Saved</span>}
            <Btn variant="ghost" onClick={() => setForm(JSON.parse(JSON.stringify(settings)))}><RotateCcw size={14} />Reset</Btn>
            <Btn onClick={save}><Save size={14} />Save reminder settings</Btn>
          </div>
        </Card>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  NOTIFICATIONS                                                      */
/* ------------------------------------------------------------------ */

function Notifications({ notifs, setNotifs }) {
  const [filter, setFilter] = useState("all");
  const [sel, setSel] = useState(notifs[0]?.id);
  const [preview, setPreview] = useState("whatsapp");
  const list = notifs.filter((n) => filter === "all" || n.channels.includes(filter));
  const n = notifs.find((x) => x.id === sel) || list[0];
  const open = (id) => { setSel(id); setNotifs((ns) => ns.map((x) => (x.id === id ? { ...x, read: true } : x))); };

  return (
    <div className="grid grid-cols-12 gap-4">
      <Card className={`${n ? "col-span-7" : "col-span-12"} overflow-hidden`}>
        <div className="p-4 border-b border-slate-200 flex items-center gap-2">
          {["all", ...Object.keys(CHANNELS)].map((k) => (
            <button data-plain key={k} onClick={() => setFilter(k)} className={`px-3 py-1.5 rounded-lg text-sm ${filter === k ? "bg-slate-900 text-white" : "bg-slate-100 text-slate-600"}`}>{k === "all" ? "All" : CHANNELS[k].label}</button>
          ))}
          <div className="flex-1" />
          <button data-plain onClick={() => setNotifs((ns) => ns.map((x) => ({ ...x, read: true })))} className="text-xs text-violet-600">Mark all read</button>
        </div>
        <div className="divide-y divide-slate-100 max-h-[600px] overflow-y-auto">
          {!list.length && (
            <div className="py-16 px-6 text-center">
              <span className="lc-empty-icon"><Bell size={22} /></span>
              <div className="font-semibold">No notifications yet</div>
              <div className="text-sm text-slate-500 mt-1">Updates appear here when a candidate applies or moves to the next stage.</div>
            </div>
          )}
          {list.map((x) => (
            <button data-plain key={x.id} onClick={() => open(x.id)} className={`w-full flex items-start gap-3 p-4 text-left hover:bg-slate-50 ${n?.id === x.id ? "bg-violet-50/60" : ""}`}>
              <Avatar name={x.name} size={32} />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2"><span className="text-sm font-medium">{x.name}</span>{!x.read && <span className="w-2 h-2 rounded-full bg-violet-600" />}<span className="text-xs text-slate-400 ml-auto">{x.time}</span></div>
                <div className="text-sm text-slate-700">{x.title}</div>
                <div className="text-xs text-slate-500 truncate">{x.body}</div>
              </div>
            </button>
          ))}
        </div>
      </Card>

      <div className="col-span-5">
        {n && (
          <Card className="p-5">
            <div className="flex gap-1 bg-slate-100 p-1 rounded-xl w-fit mb-4">
              {n.channels.map((ch) => (
                <button data-plain key={ch} onClick={() => setPreview(ch)} className={`px-3 py-1.5 text-xs rounded-lg ${preview === ch || (!n.channels.includes(preview) && ch === n.channels[0]) ? "bg-white shadow-sm font-medium" : "text-slate-600"}`}>{CHANNELS[ch].label}</button>
              ))}
            </div>
            {(() => {
              const ch = n.channels.includes(preview) ? preview : n.channels[0];
              if (ch === "email") return (
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <div className="bg-slate-50 px-4 py-2 text-xs text-slate-500 border-b">From: TalentFlow AI &lt;careers@talentflow.ai&gt;<br />Subject: <span className="text-slate-800 font-medium">{n.title}</span></div>
                  <div className="p-4 text-sm text-slate-700 leading-relaxed">{n.body}<div className="mt-4"><span className="inline-block bg-violet-600 text-white text-xs px-3 py-2 rounded-lg">View application status</span></div></div>
                </div>
              );
              return (
                <div className="mx-auto w-64 rounded-[2rem] bg-slate-900 p-3">
                  <div className={`rounded-[1.5rem] p-3 h-96 ${ch === "whatsapp" ? "bg-emerald-50" : "bg-slate-50"}`}>
                    <div className="text-xs text-center text-slate-500 mb-3">{ch === "whatsapp" ? "TalentFlow Careers ✓" : ch === "sms" ? "TLNTFL" : "TalentFlow app"}</div>
                    <div className="text-sm rounded-2xl p-3 shadow-sm bg-white">
                      <div className="font-medium mb-1">{n.title}</div>{n.body}
                      <div className="text-right text-xs text-slate-400 mt-1">{n.time}</div>
                    </div>
                  </div>
                </div>
              );
            })()}
            <div className="text-xs text-slate-500 mt-4">Triggered automatically by a status change · delivered on {n.channels.map((c) => CHANNELS[c].label).join(", ")}</div>
          </Card>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  AUTOMATION SETTINGS                                                */
/* ------------------------------------------------------------------ */

function Automation({ settings, setSettings, clients, go }) {
  const setCh = (k, v) => setSettings({ ...settings, channels: { ...settings.channels, [k]: v } });
  const setTool = (k, v) => setSettings({ ...settings, tools: { ...settings.tools, [k]: v } });
  const TOOLS = [
    ["proctoring", "AI Proctoring", "Face presence, tab-switch and multi-voice detection during tests and interviews"],
    ["plagiarism", "Plagiarism check", "Flags copied code and copied take-home work"],
    ["sentiment", "Sentiment & tone analysis", "Measures confidence and clarity in AI video interviews"],
    ["biasGuard", "Bias guard", "Masks name, gender, age and photo during AI scoring"],
    ["autoSchedule", "Smart scheduler", "Matches interviewer and candidate calendars, sends invites and reschedules"],
    ["aiFeedback", "Rejection feedback reports", "Gives every rejected candidate personalised improvement tips"],
  ];

  return (
    <div className="grid grid-cols-2 gap-4">
      <Card className="p-5">
        <div className="flex items-center justify-between mb-1">
          <div className="font-semibold">Interview rounds by client</div>
          <button data-plain onClick={() => go("clients")} className="text-xs text-violet-600 flex items-center gap-1">Edit in Client Settings <ArrowRight size={12} /></button>
        </div>
        <div className="text-sm text-slate-500 mb-5">Each client creates its own rounds. Pass marks are set per round: candidates at or above it advance automatically; below it, they get a feedback report.</div>
        <div className="space-y-5">
          {clients.map((cl) => (
            <div key={cl.id}>
              <div className="text-sm font-medium mb-2">{cl.name}</div>
              {cl.rounds.length === 0 && <div className="text-xs text-slate-400">No rounds yet</div>}
              <div className="space-y-1.5">
                {cl.rounds.map((raw, i) => { const r = decorate(raw); return (
                  <div key={r.id} className="flex items-center gap-3 text-sm">
                    <span className="w-5 text-slate-400 text-xs">{i + 1}</span>
                    <span className="flex-1 truncate">{r.label}</span>
                    <span className="text-xs text-slate-500">{KINDS[r.kind].label}{r.scored ? ` · ${r.passMark}` : ""}</span>
                    <OwnerBadge owner={r.owner} />
                  </div>
                ); })}
              </div>
            </div>
          ))}
        </div>
      </Card>

      <div className="space-y-4">
        <Card className="p-5">
          <div className="font-semibold mb-1">Notification channels</div>
          <div className="text-sm text-slate-500 mb-4">WhatsApp and email are switched on or off separately for each client in Client Settings. SMS and in-app are optional extras.</div>
          <div className="space-y-3">
            {Object.entries(CHANNELS).map(([k, { label, icon: I }]) => (
              <div key={k} className="flex items-center gap-3"><div className="w-8 h-8 rounded-lg bg-slate-100 flex items-center justify-center"><I size={16} /></div><span className="flex-1 text-sm">{label}</span>
                {k === "email" || k === "whatsapp"
                  ? <button data-plain onClick={() => go("clients")} className="text-xs text-violet-600">Set per client</button>
                  : <Toggle on={settings.channels[k]} onChange={(v) => setCh(k, v)} />}
              </div>
            ))}
          </div>
        </Card>
        <Card className="p-5">
          <div className="font-semibold mb-4">AI tools</div>
          <div className="space-y-4">
            {TOOLS.map(([k, l, d]) => (
              <div key={k} className="flex items-start gap-3">
                <div className="w-8 h-8 rounded-lg bg-violet-100 text-violet-600 flex items-center justify-center shrink-0"><Sparkles size={15} /></div>
                <div className="flex-1"><div className="text-sm font-medium">{l}</div><div className="text-xs text-slate-500">{d}</div></div>
                <Toggle on={settings.tools[k]} onChange={(v) => setTool(k, v)} />
              </div>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  CANDIDATE PORTAL                                                   */
/* ------------------------------------------------------------------ */

function Portal({ onAddRole, candidates, clients, notifs, onApply, tools = {}, onTogglePrep }) {
  const [mode, setMode] = useState("apply");
  const [viewAs, setViewAs] = useState(candidates[0]?.id);
  const [form, setForm] = useState({ name: "", email: "", phone: "", role: JOBS[0]?.role || "", clientId: JOBS[0]?.clientId || "", file: "" });
  const [chat, setChat] = useState([]);
  const c = candidates.find((x) => x.id === viewAs);
  const inbox = notifs.filter((n) => n.cid === viewAs);
  const clientName = (id) => clients.find((x) => x.id === id)?.name || "";

  useEffect(() => { setChat([]); }, [viewAs]);

  const submit = () => { const id = onApply(form); setViewAs(id); setMode("track"); setForm({ ...form, name: "", email: "", phone: "", file: "" }); };

  const ask = (q) => {
    if (!c) return;
    const p = pipelineFor(c, clients);
    const st = R(c.stageId);
    const prep = {
      ai: `For the ${st.label}: find a quiet spot, keep 60–90 minutes free, and read each question fully before answering.`,
      aiVideo: `For the ${st.label}: test your camera and mic, prepare 2–3 STAR stories, and speak clearly.`,
      assignment: `For the ${st.label}: read the brief fully, keep the solution focused, and include a short note explaining your choices.`,
      human: `For the ${st.label}: review the job description, prepare examples of your work, and have questions ready for the interviewer.`,
    };
    const replies = {
      "What's my status?": c.status === "rejected" ? `Your application for ${c.role} was closed. Your AI feedback report has the details and tips for next time.`
        : c.status === "hired" ? "You're hired! 🎉 Your onboarding is complete." : `You're currently at ${st.label} (step ${p.indexOf(c.stageId) + 1} of ${p.length}). ${st.owner === "AI" ? "This step is handled by our AI, so expect an update soon." : "A member of our team will take this round."}`,
      "When is my interview?": c.scheduled ? `Your ${st.label} is on ${c.scheduled}${c.meeting ? ` on ${MEETING_PLATFORMS[c.meeting.platform].label}. Join here: ${c.meeting.link}` : ". The meeting link is in your email."}` : st.kind === "aiVideo" ? `Your ${st.label} is self-scheduled, so you can join any time in the next 3 days.` : c.assignment?.sent ? `Your ${st.label} is due ${c.assignment.due}.` : "Nothing is scheduled yet. I'll notify you as soon as it is.",
      "Can I reschedule?": c.scheduled ? "Sure. I've found 3 alternate slots: Tue 11:00, Wed 15:30 and Thu 10:00. Reply with one and I'll update the interviewer." : "There's nothing to reschedule yet.",
      "How can I prepare?": prep[st.kind] || "Keep an eye on your email. We'll share everything you need for the next step.",
    };
    setChat((ch) => [...ch, { who: "me", text: q }, { who: "bot", text: replies[q] }]);
  };

  const p = c ? pipelineFor(c, clients) : [];
  const applyClient = clients.find((x) => x.id === form.clientId);

  return (
    <div className="max-w-5xl mx-auto">
      <div className="flex items-center gap-3 mb-5">
        <div className="flex gap-1 bg-white border border-slate-200 p-1 rounded-xl">
          {[["apply", "Apply for a job"], ["track", "Track my application"], ["prep", "Interview preparation kit"]].map(([k, l]) => (
            <button data-plain key={k} onClick={() => setMode(k)} className={`px-4 py-2 text-sm rounded-lg ${mode === k ? "bg-violet-600 text-white" : "text-slate-600"}`}>{l}</button>
          ))}
        </div>
        <div className="text-xs text-slate-500">Candidate-facing view (what applicants see)</div>
        {(mode === "track" || mode === "prep") && (
          <select value={viewAs} onChange={(e) => setViewAs(e.target.value)} className="ml-auto bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm">
            {candidates.map((x) => <option key={x.id} value={x.id}>View as {x.name}</option>)}
          </select>
        )}
      </div>

      {mode === "prep" ? (
        c ? <PrepKit c={c} clients={clients} tools={tools} onToggle={onTogglePrep} /> : null
      ) : mode === "apply" ? (
        <div className="grid grid-cols-5 gap-4">
          <div className="col-span-2 space-y-2">
            {!JOBS.length && (
              <Card className="p-5 text-center">
                <span className="lc-empty-icon"><Briefcase size={22} /></span>
                <div className="font-semibold">No open job roles yet</div>
                <div className="text-sm text-slate-500 mt-1 mb-3">In Client Settings, open the preparation kit, type a role, click Add role, then Save kit settings.</div>
                <Btn onClick={onAddRole}><Plus size={14} />Add a job role</Btn>
              </Card>
            )}
            {JOBS.map((j) => (
              <button data-plain key={`${j.clientId}-${j.role}`} onClick={() => setForm({ ...form, role: j.role, clientId: j.clientId })}
                className={`w-full text-left p-4 rounded-2xl border transition ${form.role === j.role && form.clientId === j.clientId ? "border-violet-400 bg-violet-50" : "border-slate-200 bg-white hover:border-slate-300"}`}>
                <div className="flex items-center gap-2 font-medium"><Briefcase size={15} />{j.role}</div>
                <div className="text-xs text-slate-500 mt-1">{clientName(j.clientId)}</div>
              </button>
            ))}
          </div>
          <Card className="col-span-3 p-6">
            <div className="text-lg font-semibold">Apply: {form.role}</div>
            <div className="text-sm text-slate-500 mb-3">Our AI assistant guides you through every step and keeps you updated by email and WhatsApp.</div>
            <div className="flex items-center flex-wrap gap-1 mb-5">
              {[LOCKED.applied, ...(applyClient?.rounds || []), LOCKED.offer, LOCKED.onboarding].map((r, i, arr) => (
                <React.Fragment key={r.id}><span className="text-xs bg-slate-100 text-slate-600 rounded-full px-2 py-0.5">{r.label}</span>{i < arr.length - 1 && <ChevronRight size={10} className="text-slate-300" />}</React.Fragment>
              ))}
            </div>
            <div className="space-y-3">
              {[["name", "Full name"], ["email", "Email"], ["phone", "Phone (WhatsApp)"]].map(([k, l]) => (
                <div key={k}><label className="text-xs text-slate-600">{l}</label>
                  <input value={form[k]} onChange={(e) => setForm({ ...form, [k]: e.target.value })} className="w-full mt-1 border border-slate-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-violet-400" /></div>
              ))}
              <label className={`w-full border-2 border-dashed rounded-xl p-5 text-sm flex flex-col items-center gap-1 cursor-pointer ${form.file ? "border-emerald-300 bg-emerald-50 text-emerald-700" : "border-slate-200 text-slate-500 hover:border-violet-300"}`}>
                {form.file ? <><CheckCircle2 size={20} />{form.fileName} uploaded · choose again to replace</> : <><Upload size={20} />{form.fileError || "Upload resume (PDF or Word, up to 5 MB)"}</>}
                <input type="file" accept=".pdf,.doc,.docx" className="hidden" onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  if (!API_BASE) { setForm((x) => ({ ...x, file: f.name, fileName: f.name })); return; }
                  const body = new FormData(); body.append("file", f);
                  authFetch("/lifecycle/portal/resume", { method: "POST", body }).then((r) => r.json())
                    .then((d) => setForm((x) => ({ ...x, file: d.resumeFile, fileName: f.name, fileError: "" })))
                    .catch((err) => setForm((x) => ({ ...x, file: "", fileError: err.message })));
                }} />
              </label>
            </div>
            <Btn className="w-full mt-5" disabled={!form.role || !form.name || !form.email || !form.file} onClick={submit}><Send size={14} />Submit application</Btn>
            {!form.role && <div className="text-sm text-amber-700 text-center mt-2">You can submit after a job role is added.</div>}
            <div className="text-xs text-slate-400 mt-2 text-center">After you submit, watch the AI parse and screen the application live in the tracker.</div>
          </Card>
        </div>
      ) : c ? (
        <div className="grid grid-cols-5 gap-4">
          <div className="col-span-3 space-y-4">
            <Card className="p-6">
              <div className="flex items-center gap-3">
                <Avatar name={c.name} size={44} />
                <div><div className="text-lg font-semibold">Hi {firstName(c.name)} 👋</div><div className="text-sm text-slate-500">{c.role} · {clientName(c.clientId)}</div></div>
                <div className="ml-auto"><StatusPill c={c} /></div>
              </div>
              <div className="mt-6">
                {p.map((s, i) => {
                  const state = stepState(c, p, i);
                  const r = R(s);
                  return (
                    <div key={s} className="flex gap-3">
                      <div className="flex flex-col items-center">
                        <div className={`w-7 h-7 rounded-full flex items-center justify-center ${state === "rejected" ? "bg-rose-500 text-white" : state === "done" ? "bg-emerald-500 text-white" : state === "current" ? "bg-violet-600 text-white ring-4 ring-violet-100" : state === "skipped" ? "bg-slate-300 text-white" : "bg-slate-100 text-slate-400"}`}>
                          {state === "rejected" ? <X size={14} /> : state === "done" ? <CheckCircle2 size={14} /> : state === "skipped" ? <Minus size={14} /> : state === "current" ? <Circle size={10} className="animate-pulse" fill="white" /> : <span className="text-xs">{i + 1}</span>}
                        </div>
                        {i < p.length - 1 && <div className={`w-0.5 flex-1 min-h-6 ${state === "done" || state === "skipped" ? "bg-emerald-300" : "bg-slate-200"}`} />}
                      </div>
                      <div className="pb-4">
                        <div className={`text-sm font-medium ${state === "upcoming" || state === "skipped" ? "text-slate-400" : ""}`}>{r.label}</div>
                        {state === "current" && c.meeting && c.scheduled && (
                          <a href={c.meeting.link} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-white bg-violet-600 hover:bg-violet-700 rounded-lg px-2 py-1"><Video size={11} />Join on {MEETING_PLATFORMS[c.meeting.platform].label}</a>
                        )}
                        {state === "current" && <div className="text-xs text-violet-700 mt-0.5">
                          {c.assignment?.sent ? `Due ${c.assignment.due}` : c.scheduled ? `Scheduled: ${c.scheduled}` : r.owner === "AI" ? `In progress · handled by ${r.tool}` : "Our team is scheduling this round"}
                        </div>}
                        {state === "rejected" && <div className="text-xs text-rose-600 mt-0.5">Closed. Feedback report sent to your email.</div>}
                        {state === "done" && <div className="text-xs text-slate-400">Completed</div>}
                        {state === "skipped" && <div className="text-xs text-slate-400">Not required for you</div>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>

          <div className="col-span-2 space-y-4">
            <Card className="p-4">
              <div className="font-semibold text-sm mb-3 flex items-center gap-2"><Bell size={14} />Updates ({inbox.length})</div>
              <div className="space-y-2 max-h-56 overflow-y-auto">
                {inbox.length === 0 && <div className="text-xs text-slate-500">No updates yet.</div>}
                {inbox.map((n) => <div key={n.id} className="bg-slate-50 rounded-xl p-3"><div className="text-sm font-medium">{n.title}</div><div className="text-xs text-slate-600 mt-0.5">{n.body}</div><div className="text-xs text-slate-400 mt-1">{n.time}</div></div>)}
              </div>
            </Card>
            <Card className="p-4">
              <div className="font-semibold text-sm mb-3 flex items-center gap-2"><MessageSquare size={14} />AI assistant</div>
              <div className="space-y-2 max-h-56 overflow-y-auto mb-3">
                <div className="bg-violet-50 text-violet-900 text-sm rounded-2xl px-3 py-2 w-fit max-w-[90%]">Hi {firstName(c.name)}! I'm your application assistant. Ask me anything.</div>
                {chat.map((m, i) => (
                  <div key={i} className={`text-sm rounded-2xl px-3 py-2 w-fit max-w-[90%] ${m.who === "me" ? "ml-auto bg-slate-900 text-white" : "bg-violet-50 text-violet-900"}`}>{m.text}</div>
                ))}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {["What's my status?", "When is my interview?", "Can I reschedule?", "How can I prepare?"].map((q) => (
                  <button data-plain key={q} onClick={() => ask(q)} className="text-xs border border-violet-200 text-violet-700 rounded-full px-2.5 py-1 hover:bg-violet-50">{q}</button>
                ))}
              </div>
            </Card>
          </div>
        </div>
      ) : null}
    </div>
  );
}
