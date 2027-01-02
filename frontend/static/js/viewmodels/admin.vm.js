import { api } from "../core/api.js";
import { normalizePage } from "../core/format.js";

// Admin lists return has_more (+ limit/offset paging); totals may
// also arrive as X-Total-Count / X-Has-More headers. Trust an
// explicit has_more — never invent "Load more" from a full page
// (a list of exactly `limit` rows has no next page).
const page = (data, limit, offset, keys = [], headers = null) => {
  const p = normalizePage(data, { keys, limit, offset });
  let { total, hasMore } = p;
  const headerTotal = headers?.get?.("x-total-count");
  if (headerTotal != null && headerTotal !== "" && Number.isFinite(Number(headerTotal))
      && Number(headerTotal) >= 0) total = Number(headerTotal);
  const headerHasMore = headers?.get?.("x-has-more");
  if (headerHasMore != null && headerHasMore !== "") hasMore = String(headerHasMore).toLowerCase() === "true";
  else if (!(data && !Array.isArray(data) && typeof data.has_more === "boolean")
           && total == null) hasMore = false;
  else if (total != null && !(data && !Array.isArray(data)
           && typeof data.has_more === "boolean")) {
    hasMore = offset + p.rows.length < total;
  }
  return { rows: p.rows, total, hasMore: hasMore && p.rows.length > 0 };
};
const getPage = async (url, limit, offset, keys) => {
  const { data, headers } = await api.getWithHeaders(url);
  return page(data, limit, offset, keys, headers);
};
const qs = (obj) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== "" && v != null) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const adminVM = {
  stats: () => api.get("/api/admin/stats"),
  // Backend defaults a MISSING status to "pending", so "all" must be
  // sent explicitly or the All-statuses filter shows pending only.
  verifications: async (status = "pending", limit = 50, offset = 0, q = "") =>
    getPage(`/api/admin/verifications${qs({ status: status || "all", limit, offset, q })}`, limit, offset, ["verifications"]),
  approve: (id) => api.post(`/api/admin/verifications/${id}/approve`, {}),
  reject: (id, reason) => api.post(`/api/admin/verifications/${id}/reject`, { reason }),
  users: async (q = "", role = "", limit = 50, offset = 0) =>
    getPage(`/api/admin/users${qs({ q, role, limit, offset })}`, limit, offset, ["users"]),
  userDetail: (id) => api.get(`/api/admin/users/${id}`),
  userResumeBlob: (id) => api.blob(`/api/admin/users/${id}/resume`),
  suspend: (id, suspended, reason = "") =>
    api.patch(`/api/admin/users/${id}/suspend`, { suspended, reason }),
  setVerification: (id, status) =>
    api.patch(`/api/admin/users/${id}/verification`, { status }),
  deleteUser: (id, reason = "") =>
    api.del(`/api/admin/users/${id}`, reason ? { reason } : undefined),
  sendPasswordReset: (id) => api.post(`/api/admin/users/${id}/send-password-reset`, {}),
  resendVerification: (id) => api.post(`/api/admin/users/${id}/resend-verification`, {}),
  unlockUser: (id) => api.post(`/api/admin/users/${id}/unlock`, {}),
  // Primary-admin only (backend enforces): demote another admin to
  // student; their sessions are revoked server-side.
  demoteAdmin: (id) => api.post(`/api/admin/users/${id}/demote`, {}),
  // Admins are created only from the admin panel with an email and
  // password set by the creating admin (extra fields 422).
  createAdmin: async (payload) =>
    api.post("/api/admin/admins",
             { full_name: payload.full_name, email: payload.email,
               password: payload.password }),
  broadcast: async (payload) => api.post("/api/admin/broadcast", payload),
  jobs: async (q = "", status = "", limit = 50, offset = 0) =>
    getPage(`/api/admin/jobs${qs({ q, status, limit, offset })}`, limit, offset, ["jobs"]),
  approveJob: (id) => api.post(`/api/admin/jobs/${id}/approve`, {}),
  rejectJob: (id, reason) => api.post(`/api/admin/jobs/${id}/reject`, { reason }),
  // status: unread|read ("" = all); subject: exact subject ("" = all).
  contactMessages: async (limit = 50, offset = 0, q = "", status = "", subject = "") =>
    getPage(`/api/admin/contact-messages${qs({ limit, offset, q, status, subject })}`, limit, offset, ["messages", "contact_messages"]),
  markContactRead: (id) => api.patch(`/api/admin/contact-messages/${id}/read`, {}),
  deleteContactMessage: (id) => api.del(`/api/admin/contact-messages/${id}`),
  replyContactMessage: (id, reply_text) =>
    api.post(`/api/admin/contact-messages/${id}/reply`, { reply_text }),
  applications: async (limit = 50, offset = 0, q = "") =>
    getPage(`/api/admin/applications${qs({ limit, offset, q })}`, limit, offset, ["applications"]),
  auditLogs: async (limit = 50, offset = 0, q = "", action = "") =>
    getPage(`/api/admin/audit-logs${qs({ limit, offset, q, action })}`, limit, offset, ["audit_logs", "logs"]),
};
