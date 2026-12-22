// v124 Phase 3: candidates / ATS (backend: app/api/candidates.py)
import api from "./api";

const d = (p) => p.then((r) => r.data);

const toBase64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(new Error("The file could not be read."));
    reader.readAsDataURL(file);
  });

export const candidateService = {
  list: (params = {}) => d(api.get("/api/candidates", { params })),
  get: (id) => d(api.get(`/api/candidates/${id}`)),
  create: (body) => d(api.post("/api/candidates", body)),
  update: (id, body) => d(api.put(`/api/candidates/${id}`, body)),
  activity: (id) => d(api.get(`/api/candidates/${id}/activity`)),
  resumeText: (id) => d(api.get(`/api/candidates/${id}/resume/text`)),
  async uploadResume(id, file, overwrite = false) {
    if (file.size > 5 * 1024 * 1024) throw new Error("The file is too large (maximum 5 MB).");
    const content_base64 = await toBase64(file);
    return d(api.post(`/api/candidates/${id}/resume`, { filename: file.name, content_base64, overwrite_profile: overwrite }, { timeout: 90000 }));
  },
  async downloadResume(id, filename = "resume") {
    const r = await api.get(`/api/candidates/${id}/resume`, { responseType: "blob" });
    const url = URL.createObjectURL(r.data);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  },
};

export default candidateService;
