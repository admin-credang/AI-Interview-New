// v124 Phase 3: applications (backend: app/api/applications.py)
import api from "./api";

const d = (p) => p.then((r) => r.data);

export const APPLICATION_STATUSES = ["active", "on_hold", "needs_review", "rejected", "withdrawn", "hired"];
export const STATUS_LABEL = {
  active: "Active", on_hold: "On hold", needs_review: "Needs recruiter review",
  rejected: "Rejected", withdrawn: "Withdrawn", hired: "Hired",
};

export const applicationService = {
  list: (params = {}) => d(api.get("/api/applications", { params })),
  get: (id) => d(api.get(`/api/applications/${id}`)),
  create: (body) => d(api.post("/api/applications", body)),
  update: (id, body) => d(api.patch(`/api/applications/${id}`, body)),
  rematch: (id) => d(api.post(`/api/applications/${id}/rematch`)),
};

export default applicationService;
