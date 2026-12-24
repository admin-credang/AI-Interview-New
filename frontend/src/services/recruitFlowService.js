// v125: recruitment pipeline (Phases 4-10) - backend: app/api/pipeline.py, recruit_ops.py
import api from "./api";

const d = (p) => p.then((r) => r.data);

export const STAGE_KINDS = [
  ["applied", "Applied (first stage)"], ["screening", "Screening"], ["ai_interview", "AI interview"],
  ["interview", "Interview (human)"], ["assignment", "Take-home assignment"], ["offer", "Offer"], ["onboarding", "Onboarding"], ["hired", "Hired"], ["rejected", "Closed (rejected)"], ["other", "Other"],
];
export const STAGE_ACTIONS = [
  ["none", "Nothing automatic"], ["send_ai_interview", "Send AI interview"], ["schedule_interview", "Ask to schedule an interview"], ["send_assignment", "Send take-home assignment"],
  ["send_email", "Send an e-mail"], ["create_offer", "Ask to prepare an offer"],
];
export const SCHEDULE_KINDS = [["technical", "Technical"], ["hr", "HR"], ["coding", "Coding"], ["managerial", "Managerial"], ["other", "Other"]];
export const SCHEDULE_MODES = [["google_meet", "Google Meet"], ["zoom", "Zoom"], ["teams", "Microsoft Teams"], ["phone", "Phone call"], ["in_person", "In person"]];
export const RECOMMENDATIONS = [["strong_yes", "Strong yes"], ["yes", "Yes"], ["maybe", "Maybe"], ["no", "No"], ["strong_no", "Strong no"]];
export const OFFER_LABEL = {
  draft: "Draft", pending_approval: "Waiting for approval", approved: "Approved", sent: "Sent", accepted: "Accepted",
  declined: "Declined", withdrawn: "Withdrawn", expired: "Expired",
};

export const pipelineService = {
  stages: (params) => d(api.get("/api/pipeline/stages", { params })),
  saveStages: (body) => d(api.put("/api/pipeline/stages", body)),
  resetJob: (job_id) => d(api.delete("/api/pipeline/stages", { params: { job_id } })),
  board: (job_id) => d(api.get("/api/pipeline/board", { params: { job_id } })),
  move: (appId, body) => d(api.post(`/api/pipeline/applications/${appId}/move`, body)),
  addResume: async (jobId, file, extra = {}) => {
    if (file.size > 5 * 1024 * 1024) throw new Error("The file is too large (maximum 5 MB).");
    return d(api.post(`/api/pipeline/jobs/${jobId}/resumes`, { filename: file.name, content_base64: await fileToBase64(file), ...extra }, { timeout: 90000 }));
  },
  history: (appId) => d(api.get(`/api/pipeline/applications/${appId}/history`)),
};

export const aiInboxService = {
  list: (params = {}) => d(api.get("/api/ai-inbox", { params })),
  approve: (id, body = {}) => d(api.post(`/api/ai-inbox/${id}/approve`, body)),
  dismiss: (id) => d(api.post(`/api/ai-inbox/${id}/dismiss`)),
  screenJob: (jobId) => d(api.post(`/api/ai-inbox/jobs/${jobId}/screen`)),
  sync: () => d(api.post("/api/ai-inbox/sync")),
  aiInterviews: () => d(api.get("/api/pipeline/ai-interviews")).then((x) => x.interviews || []),
};

export const aptitudeService = {
  test: (jobId) => d(api.get(`/api/aptitude/jobs/${jobId}`)),
  saveTest: (jobId, body) => d(api.put(`/api/aptitude/jobs/${jobId}`, body)),
  draft: (jobId, body) => d(api.post(`/api/aptitude/jobs/${jobId}/draft`, body, { timeout: 180000 })),
  attempts: (appId) => d(api.get(`/api/aptitude/applications/${appId}`)),
  send: (appId, again = false) => d(api.post(`/api/aptitude/applications/${appId}/send`, { again })),
  cancel: (id) => d(api.post(`/api/aptitude/attempts/${id}/cancel`)),
};

// the candidate's check page is a plain file and has to be told where the API is
const apiBase = () => new URL(api.defaults.baseURL || "/", window.location.origin).href.replace(/\/+$/, "");

export const liveRoundService = {
  result: (scheduleId) => d(api.get(`/api/schedules/${scheduleId}/live-guard`)),
  codingSources: () => d(api.get("/live-guard/coding/sources")),
  sendCoding: (id, body) => d(api.post(`/live-guard/interviews/${id}/coding-test`, body, { timeout: 90000 })),
  report: (id) => d(api.get(`/live-guard/interviews/${id}/report.pdf`, { responseType: "blob" })),
  uploadReport: (id, file) => {
    const f = new FormData();
    f.append("pdf", file, file.name);
    return d(api.post(`/live-guard/interviews/${id}/report`, f, { headers: { "Content-Type": "multipart/form-data" }, timeout: 120000 }));
  },
  video: (id) => d(api.get(`/live-guard/recordings/${id}/download`, { responseType: "blob", timeout: 15 * 60 * 1000 })),
};

export const scheduleService = {
  list: (params = {}) => d(api.get("/api/schedules", { params })),
  create: (body) => d(api.post("/api/schedules", { ...body, api_base: apiBase() })),
  update: (id, body) => d(api.patch(`/api/schedules/${id}`, { ...body, api_base: apiBase() })),
  addLiveGuard: (id) => d(api.post(`/api/schedules/${id}/live-guard`, { api_base: apiBase() })),
  cancel: (id, body) => d(api.post(`/api/schedules/${id}/cancel`, body)),
  feedback: (id, body) => d(api.post(`/api/schedules/${id}/feedback`, body)),
  sendAI: (body) => d(api.post("/api/schedules/ai-interview", body)),
};

export const notificationService = {
  list: (params = {}) => d(api.get("/api/recruit-notifications", { params })),
  unread: () => d(api.get("/api/recruit-notifications/unread-count")).then((x) => x.count),
  read: (id) => d(api.post(`/api/recruit-notifications/${id}/read`)),
  readAll: () => d(api.post("/api/recruit-notifications/read-all")),
};

export const offerService = {
  list: (params = {}) => d(api.get("/api/offers", { params })),
  create: (body) => d(api.post("/api/offers", body)),
  update: (id, body) => d(api.put(`/api/offers/${id}`, body)),
  approve: (id) => d(api.post(`/api/offers/${id}/approve`)),
  send: (id) => d(api.post(`/api/offers/${id}/send`)),
  withdraw: (id) => d(api.post(`/api/offers/${id}/withdraw`)),
  reply: (id, body) => d(api.post(`/api/offers/${id}/reply`, body)),
};

export const onboardingService = {
  list: (params = {}) => d(api.get("/api/onboarding", { params })),
  tasks: (appId) => d(api.get(`/api/onboarding/applications/${appId}/tasks`)),
  start: (appId) => d(api.post(`/api/onboarding/applications/${appId}/start`)),
  addTask: (appId, body) => d(api.post(`/api/onboarding/applications/${appId}/tasks`, body)),
  review: (id, body) => d(api.post(`/api/onboarding/tasks/${id}/review`, body)),
  collect: (id, body) => d(api.post(`/api/onboarding/tasks/${id}/collect`, body)),
  remove: (id) => d(api.delete(`/api/onboarding/tasks/${id}`)),
  download: async (task) => {
    const r = await api.get(`/api/onboarding/tasks/${task.id}/file`, { responseType: "blob" });
    const url = URL.createObjectURL(r.data);
    const a = document.createElement("a");
    a.href = url; a.download = task.file_name || "document"; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },
};

export const reportService = {
  get: (params = {}) => d(api.get("/api/recruit-reports", { params })),
  csv: async (params = {}) => {
    const r = await api.get("/api/recruit-reports/export.csv", { params, responseType: "blob" });
    const url = URL.createObjectURL(r.data);
    const a = document.createElement("a");
    a.href = url; a.download = "recruitment-report.csv"; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },
};

export const fileToBase64 = (file) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(",", 2)[1] || "");
  r.onerror = () => rej(new Error("The file couldn't be read."));
  r.readAsDataURL(file);
});

// <input type="datetime-local"> value -> ISO with the browser's offset
export const localToIso = (v) => (v ? new Date(v).toISOString() : null);
export const isoToLocal = (iso) => {
  if (!iso) return "";
  const dt = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}T${p(dt.getHours())}:${p(dt.getMinutes())}`;
};

// v126: bring existing AI interviews / invited candidates / TalentFlow records into the pipeline
export const importService = {
  preview: () => d(api.get("/api/recruit-import/preview")),
  run: () => d(api.post("/api/recruit-import")),
};

// v127: TalentFlow walkthrough features
export const REMINDER_TYPES = {
  assessment: ["Pending AI interview / test", "candidate"], assignment: ["Assignment deadline", "candidate"],
  interview: ["Upcoming interview", "candidate"], documents: ["Onboarding documents pending", "candidate"],
  offer: ["Offer awaiting response", "candidate"], review: ["Application review pending", "recruiter"],
  schedule: ["Interview not scheduled", "recruiter"], feedback: ["Interviewer feedback pending", "recruiter"],
  advance: ["Update status / move to next round", "recruiter"],
};
export const settingsService = {
  get: (companyId) => d(api.get(`/api/recruit-settings/${companyId}`)),
  save: (companyId, body) => d(api.put(`/api/recruit-settings/${companyId}`, body)),
  runCycle: (company_id) => d(api.post("/api/recruit-settings/run-cycle", null, { params: company_id ? { company_id } : {} })),
};
export const reminderService = {
  status: () => d(api.get("/api/reminders/status")),
  list: (params = {}) => d(api.get("/api/reminders", { params })),
  send: (key) => d(api.post("/api/reminders/send", { key })),
};
export const roundService = {
  stages: (appId) => d(api.get(`/api/pipeline/applications/${appId}/stages`)),
  add: (appId, body) => d(api.post(`/api/pipeline/applications/${appId}/rounds`, body)),
  remove: (appId, key) => d(api.delete(`/api/pipeline/applications/${appId}/rounds/${key}`)),
};
export const assignmentService = {
  list: (params = {}) => d(api.get("/api/assignments", { params })),
  create: (body) => d(api.post("/api/assignments", body)),
  review: (id, body) => d(api.post(`/api/assignments/${id}/review`, body)),
  submission: (id, body) => d(api.post(`/api/assignments/${id}/submission`, body)),
  cancel: (id) => d(api.post(`/api/assignments/${id}/cancel`)),
  download: async (t) => {
    const r = await api.get(`/api/assignments/${t.id}/file`, { responseType: "blob" });
    const url = URL.createObjectURL(r.data);
    const a = document.createElement("a");
    a.href = url; a.download = t.file_name || "submission"; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },
};
export const feedbackService = {
  list: (application_id) => d(api.get("/api/round-feedback", { params: { application_id } })),
  create: (body) => d(api.post("/api/round-feedback", body)),
  share: (id) => d(api.post(`/api/round-feedback/${id}/share`)),
};
export const messageService = { send: (candidateId, body) => d(api.post(`/api/candidates/${candidateId}/message`, body)) };
