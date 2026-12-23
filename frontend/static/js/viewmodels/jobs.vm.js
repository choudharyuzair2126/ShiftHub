import { api } from "../core/api.js";
import { Job } from "../models/job.model.js";

export const jobsVM = {
  async list(filters = {}) {
    const cleaned = Object.fromEntries(
      Object.entries(filters)
        .map(([k, v]) => [k, typeof v === "string" ? v.trim() : v])
        .filter(([, v]) => v));
    const qs = new URLSearchParams(cleaned).toString();
    const data = await api.get(`/api/jobs${qs ? "?" + qs : ""}`, { auth: false });
    return data.map(Job.from);
  },
  async get(id) {
    const data = await api.get(`/api/jobs/${id}`, { auth: false });
    return Job.from(data);
  },
  async recommended() {
    const data = await api.get("/api/jobs/recommended", { timeoutMs: 90000 }); // up to 12 AI calls server-side
    return data.map(d => ({ job: Job.from(d.job), score: d.score }));
  },
  async create(payload) {
    const data = await api.post("/api/jobs", payload);
    return Job.from(data);
  },
  async mine() {
    const data = await api.get("/api/jobs/employer/mine");
    return data.map(Job.from);
  },
  async update(id, payload) {
    // NOTE: backend has no PATCH /api/jobs/{id} yet (only toggle/resubmit/
    // delete) — this is wired ready for it; see audit report.
    const data = await api.patch(`/api/jobs/${id}`, payload);
    return Job.from(data);
  },
  async remove(id) {
    await api.del(`/api/jobs/${id}`);
  },
  async resubmit(id) {
    return await api.post(`/api/jobs/${id}/resubmit`, {});
  },
  async toggleStatus(id) {
    return await api.patch(`/api/jobs/${id}/toggle`, {});
  },
  // NEW: AI Job Draft Generation
  async draftJob(payload) {
    const data = await api.post("/api/jobs/draft", payload, { timeoutMs: 90000 }); // AI generation
    return data;
  }
};
