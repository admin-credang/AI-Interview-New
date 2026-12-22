// v124 Phase 2: jobs (backend: app/api/jobs.py)
import api from "./api";

const d = (p) => p.then((r) => r.data);

export const EMPLOYMENT_TYPES = ["Full Time", "Part Time", "Contract", "Internship", "Freelance"];
export const JOB_STATUSES = ["draft", "open", "closed", "archived"];

export const jobService = {
  list: (params = {}) => d(api.get("/api/jobs", { params })),
  get: (id) => d(api.get(`/api/jobs/${id}`)),
  create: (body) => d(api.post("/api/jobs", body)),
  update: (id, body) => d(api.put(`/api/jobs/${id}`, body)),
  setStatus: (id, status) => d(api.patch(`/api/jobs/${id}/status`, { status })),
  archive: (id) => d(api.delete(`/api/jobs/${id}`)),
};

export default jobService;
