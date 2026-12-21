// v112: coding assessment API calls (candidate + HR).
// The browser never calls OnlineCompiler.io: everything goes through OUR backend,
// which keeps the API key and the hidden test cases.
import candidateApi from "../api";
import dashboardApi from "./api";

export function codingError(err, fallback = "Something went wrong") {
  const detail = err?.response?.data?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail) && detail[0]?.msg) {
    const msg = String(detail[0].msg);
    if (/at most|too long|max_length|String should have at most/i.test(msg)) {
      return "The code is too long (max 64 KB).";
    }
    return msg;
  }
  if (err?.code === "ECONNABORTED") return "The code runner took too long. Try again.";
  if (!err?.response) return "Network problem - check your internet and try again.";
  return fallback;
}

// a quick double click gets "wait a moment" (429 + Retry-After: 2) - wait and try once more
async function withShortRetry(call) {
  try {
    return await call();
  } catch (err) {
    const wait = Number(err?.response?.headers?.["retry-after"]) ||
      (/wait a moment/i.test(String(err?.response?.data?.detail || "")) ? 2 : 0);
    if (err?.response?.status === 429 && wait > 0 && wait <= 5) {
      await new Promise((r) => setTimeout(r, wait * 1000 + 200));
      return call();
    }
    throw err;
  }
}

// ---------------- candidate ----------------
export const coding = {
  round: (sid) => candidateApi.get(`/coding/sessions/${sid}`).then((r) => r.data),
  start: (sid) => candidateApi.post(`/coding/sessions/${sid}/start`).then((r) => r.data),
  run: (sid, body) =>
    withShortRetry(() => candidateApi.post(`/coding/sessions/${sid}/run`, body, { timeout: 90000 })).then((r) => r.data),
  submit: (sid, body) =>
    withShortRetry(() => candidateApi.post(`/coding/sessions/${sid}/submit`, body, { timeout: 120000 })).then((r) => r.data),
  draft: (sid, body) => candidateApi.put(`/coding/sessions/${sid}/draft`, body).then((r) => r.data),
  pending: (iid) => candidateApi.get(`/coding/pending`, { params: { interview_id: iid } }).then((r) => r.data),
  finish: (sid, reason = "candidate") =>
    candidateApi.post(`/coding/sessions/${sid}/finish`, { reason }).then((r) => r.data),
};

// ---------------- HR ----------------
export const codingHr = {
  status: () => dashboardApi.get(`/coding/status`).then((r) => r.data),
  settings: (iid) => dashboardApi.get(`/coding/interviews/${iid}/settings`).then((r) => r.data),
  saveSettings: (iid, body) => dashboardApi.put(`/coding/interviews/${iid}/settings`, body).then((r) => r.data),
  addQuestion: (iid, body) => dashboardApi.post(`/coding/interviews/${iid}/questions`, body).then((r) => r.data),
  editQuestion: (qid, body) => dashboardApi.put(`/coding/questions/${qid}`, body).then((r) => r.data),
  deleteQuestion: (qid) => dashboardApi.delete(`/coding/questions/${qid}`).then((r) => r.data),
  check: (qid, body) =>
    dashboardApi.post(`/coding/questions/${qid}/check`, body, { timeout: 120000 }).then((r) => r.data),
  report: (sid) => dashboardApi.get(`/coding/sessions/${sid}/report`).then((r) => r.data),
};

export const VERDICT_TEXT = {
  accepted: "Passed",
  wrong_answer: "Wrong answer",
  runtime_error: "Runtime error",
  time_limit_exceeded: "Time limit exceeded",
  memory_limit_exceeded: "Memory limit exceeded",
  output_limit_exceeded: "Too much output",
  compilation_error: "Compilation error",
  internal_error: "Runner error",
  skipped: "Skipped",
  incomplete: "Incomplete",
  not_judged: "Saved, not judged yet",
  not_submitted: "Not submitted",
  saved: "Saved",
  pending: "Checking...",
};

export const LANG_LABEL = {
  python: "Python 3",
  java: "Java",
  cpp: "C++",
  javascript: "JavaScript",
  c: "C",
};
