import { api, tokenStore, API_BASE, handleApiAuthFailure } from "../core/api.js";
import { normalizePage } from "../core/format.js";
import { Application } from "../models/application.model.js";

export const employerVM = {
  async applicants(jobId, limit = 20, offset = 0, { q = "", status = "" } = {}) {
    const params = new URLSearchParams({ limit, offset });
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    const { data, headers } = await api.getWithHeaders(`/api/applications/job/${encodeURIComponent(jobId)}?${params}`);
    const page = normalizePage(data, { keys: ["applications"], limit, offset, headers });
    return { apps: page.rows.map(Application.from), total: page.total, hasMore: page.hasMore };
  },
  // One bulk call for the whole selection (not a parallel PATCH loop).
  // Sends both `action` (current contract) and `status` (older field
  // name) so either backend shape accepts it; returns the raw payload
  // ({acted|updated: [ids], skipped: [{id, reason}]}).
  async bulkStatus(jobId, applicationIds, status) {
    return api.post(`/api/applications/job/${encodeURIComponent(jobId)}/bulk-status`,
      { application_ids: applicationIds, action: status, status });
  },
  async setStatus(appId, status) {
    await api.patch(`/api/applications/${encodeURIComponent(appId)}/status?status=${encodeURIComponent(status)}`, {});
  },
  async autoShortlist(jobId) {
    return await api.post(`/api/applications/job/${jobId}/auto-shortlist`, {});
  },
  // Schedule or reschedule an interview. interview_at is an ISO
  // instant; interview_note is the note/location shown to the student.
  async scheduleInterview(appId, interview_at, interview_note, interview_location = "") {
    let data;
    try {
      data = await api.post(`/api/applications/${appId}/interview`,
        { interview_at, interview_note, interview_location });
    } catch (e) {
      if (e.status !== 422 || !interview_location) throw e;
      // Backend without a location field: fold it into the note.
      const note = [interview_note, `Location: ${interview_location}`].filter(Boolean).join("\n");
      data = await api.post(`/api/applications/${appId}/interview`,
        { interview_at, interview_note: note });
    }
    return data && typeof data === "object" ? Application.from(data) : data;
  },
  async cancelInterview(appId) {
    const data = await api.del(`/api/applications/${appId}/interview`);
    return data && typeof data === "object" ? Application.from(data) : data;
  },
  // Applicants CSV. api.blob() drops response headers, so fetch here
  // (same base-URL + bearer-token rules as core/api.js) to read the
  // Content-Disposition filename the backend sends. Returns
  // { blob, filename } with filename "" when the header is absent —
  // the caller falls back to a job-title filename.
  async exportApplicantsCsv(jobId) {
    const headers = {};
    const token = tokenStore.get();
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    let res, blob, detail = "";
    try {
      res = await fetch(`${API_BASE}/api/jobs/${jobId}/applicants.csv`,
        { headers, signal: controller.signal });
      if (res.ok) {
        blob = await res.blob();
      } else {
        try {
          const data = await res.json();
          detail = typeof data?.detail === "string" ? data.detail : "";
        } catch { /* non-JSON error body */ }
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("Export timed out — the server may be waking up. Please try again.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) {
      // Route 401/suspended through the api layer's session-expired /
      // limited-access flow instead of surfacing a raw export error.
      handleApiAuthFailure(res.status, `/api/jobs/${jobId}/applicants.csv`, detail, token);
      const err = new Error(detail || `Export failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return { blob, filename: filenameFromDisposition(res.headers.get("content-disposition")) };
  },
};

function filenameFromDisposition(header) {
  if (!header) return "";
  // RFC 5987 filename*=UTF-8''... wins over plain filename="...".
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (star) {
    try {
      const decoded = decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
      return decoded.split(/[\\/]/).pop() || ""; // never a path
    } catch { /* fall through to plain filename */ }
  }
  const plain = /filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header);
  const name = plain ? (plain[1] || plain[2] || "").trim() : "";
  // Never let a header value act as a path.
  return name.split(/[\\/]/).pop() || "";
}

export const studentVM = {
  async myApplications(limit = 20, offset = 0) {
    const { data, headers } = await api.getWithHeaders(`/api/applications/mine?limit=${limit}&offset=${offset}`);
    const page = normalizePage(data, { keys: ["applications"], limit, offset, headers });
    return { apps: page.rows.map(Application.from), total: page.total, hasMore: page.hasMore };
  },
  async respondInterview(appId, action, note = "") {
    const data = await api.post(`/api/applications/${appId}/interview/respond`,
      { response: action, note });
    return data && typeof data === "object" && data.id ? Application.from(data) : data;
  },
  async withdraw(appId) {
    return await api.post(`/api/applications/${appId}/withdraw`, {});
  },
  async editCoverNote(appId, cover_note) {
    const data = await api.patch(`/api/applications/${appId}/cover-note`, { cover_note });
    return Application.from(data);
  },
  async apply(jobId, cover_note) {
    const data = await api.post(`/api/applications/job/${jobId}`, { cover_note });
    return Application.from(data);
  },
};
