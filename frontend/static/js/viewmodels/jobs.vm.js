import { api } from "../core/api.js";
import { Job } from "../models/job.model.js";
import { normalizePage } from "../core/format.js";

export const jobsVM = {
  // filters: q, city, category, sort (newest|oldest|pay_high|pay_low),
  // job_type, shift, min_pay, limit, offset — passed through as-is.
  async list(filters = {}) {
    // Send the token when signed in (guests send none): the backend's
    // optional auth uses it to fill is_saved for students. An expired
    // token just yields the guest view; a suspended one gets 403 and
    // the api layer routes to the account-status page.
    const page = await this.listPage(filters);
    return page.jobs;
  },
  async listPage(filters = {}) {
    const { data, headers } = await api.listJobs(filters, { returnHeaders: true });
    const page = normalizePage(data, { keys: ["jobs"], limit: filters.limit || 0, offset: filters.offset || 0, headers });
    return { jobs: page.rows.map(Job.from), total: page.total, hasMore: page.hasMore };
  },
  async get(id) {
    const data = await api.get(`/api/jobs/${id}`); // token sent if present: is_saved
    return Job.from(data);
  },
  async similar(id) {
    const data = await api.similarJobs(id); // token sent if present: is_saved
    return normalizePage(data, { keys: ["jobs"] }).rows.map(Job.from);
  },
  // Public employer profile; jobs come back as Job models.
  async employer(id) {
    const data = await api.getEmployer(id);
    return { ...data, jobs: normalizePage(data, { keys: ["jobs"] }).rows.map(Job.from) };
  },
  // Saved jobs (students only). PUT/DELETE return
  // {ok, job_id, is_saved, saved_count}.
  async save(id) {
    return await api.put(`/api/jobs/${id}/save`, {});
  },
  async unsave(id) {
    return await api.del(`/api/jobs/${id}/save`);
  },
  async savedJobs(limit = 50, offset = 0) {
    const data = await api.get(
      `/api/users/me/saved-jobs?limit=${limit}&offset=${offset}`);
    return { count: data.count ?? (data.jobs || []).length,
             has_more: !!data.has_more,
             jobs: (data.jobs || []).map(Job.from) };
  },
  async recommended() {
    const data = await api.get("/api/jobs/recommended", { timeoutMs: 90000 }); // up to 12 AI calls server-side
    return normalizePage(data, { keys: ["recommendations", "jobs"] }).rows
      .filter(d => d && (d.job || d.id))
      .map(d => ({ job: Job.from(d.job || d), score: d.score ?? d.match_score ?? null }));
  },
  async create(payload) {
    const data = await api.post("/api/jobs", payload);
    return Job.from(data);
  },
  async mine(limit = 20, offset = 0) {
    const { data, headers } = await api.getWithHeaders(`/api/jobs/employer/mine?limit=${limit}&offset=${offset}`);
    const page = normalizePage(data, { keys: ["jobs"], limit, offset, headers });
    return { jobs: page.rows.map(Job.from), total: page.total, hasMore: page.hasMore };
  },
  async update(id, payload) {
    // PATCH /api/jobs/{id}: partial edit; any edit returns the job to
    // pending admin re-approval. deadline: null clears the deadline.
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
