// v124 Phase 1: companies (backend: app/api/companies.py)
import api from "./api";

const d = (p) => p.then((r) => r.data);

export const companyService = {
  list: (params = {}) => d(api.get("/api/companies", { params })),
  get: (id) => d(api.get(`/api/companies/${id}`)),
  create: (body) => d(api.post("/api/companies", body)),
  update: (id, body) => d(api.put(`/api/companies/${id}`, body)),
  archive: (id) => d(api.delete(`/api/companies/${id}`)),
  restore: (id) => d(api.post(`/api/companies/${id}/restore`)),
  members: (id) => d(api.get(`/api/companies/${id}/members`)),
  addMember: (id, body) => d(api.post(`/api/companies/${id}/members`, body)),
  removeMember: (id, userId) => d(api.delete(`/api/companies/${id}/members/${userId}`)),
};

// one readable line from a FastAPI error (string detail or 422 list)
export function errorText(err, fallback = "Something went wrong. Please try again.") {
  const detail = err?.response?.data?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((x) => String(x?.msg || x).replace(/^Value error, /, "")).join(" · ");
  if (!err?.response) return "Couldn't reach the server. Check that the backend is running.";
  return fallback;
}

export default companyService;
