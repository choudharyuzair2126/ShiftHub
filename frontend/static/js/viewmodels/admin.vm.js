import { api } from "../core/api.js";
import { normalizePage } from "../core/format.js";

const page = (data, limit, offset, keys = []) => {
  const p = normalizePage(data, { keys, limit, offset });
  return { rows: p.rows, total: p.total, hasMore: p.hasMore };
};
const qs = (obj) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== "" && v != null) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
};

export const adminVM = {
  stats: () => api.get("/api/admin/stats"),
  verifications: async (status = "pending", limit = 50, offset = 0, q = "") =>
    page(await api.get(`/api/admin/verifications${qs({ status, limit, offset, q })}`), limit, offset, ["verifications"]),
  approve: (id) => api.post(`/api/admin/verifications/${id}/approve`, {}),
  reject: (id, reason) => api.post(`/api/admin/verifications/${id}/reject`, { reason }),
  users: async (q = "", role = "", limit = 50, offset = 0) =>
    page(await api.get(`/api/admin/users${qs({ q, role, limit, offset })}`), limit, offset, ["users"]),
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
  // Role changes are promote/demote, not a generic role PATCH:
  // promote takes no body, demote takes {role: student|employer}.
  setUserRole: async (id, role) => {
    if (role === "admin") {
      return api.post(`/api/admin/users/${id}/promote`, {});
    }
    return api.post(`/api/admin/users/${id}/demote`, { role });
  },
  // Backend accepts exactly {full_name, email} (extra fields 422);
  // the new admin gets a set-password link by email.
  createAdmin: async (payload) =>
    api.post("/api/admin/admins",
             { full_name: payload.full_name, email: payload.email }),
  broadcast: async (payload) => api.post("/api/admin/broadcast", payload),
  jobs: async (q = "", status = "", limit = 50, offset = 0) =>
    page(await api.get(`/api/admin/jobs${qs({ q, status, limit, offset })}`), limit, offset, ["jobs"]),
  approveJob: (id) => api.post(`/api/admin/jobs/${id}/approve`, {}),
  rejectJob: (id, reason) => api.post(`/api/admin/jobs/${id}/reject`, { reason }),
  contactMessages: async (limit = 50, offset = 0, q = "", filter = "") =>
    page(await api.get(`/api/admin/contact-messages${qs({ limit, offset, q, filter })}`), limit, offset, ["messages", "contact_messages"]),
  markContactRead: (id) => api.patch(`/api/admin/contact-messages/${id}/read`, {}),
  deleteContactMessage: (id) => api.del(`/api/admin/contact-messages/${id}`),
  replyContactMessage: (id, reply_text) =>
    api.post(`/api/admin/contact-messages/${id}/reply`, { reply_text }),
  applications: async (limit = 50, offset = 0, q = "") =>
    page(await api.get(`/api/admin/applications${qs({ limit, offset, q })}`), limit, offset, ["applications"]),
  auditLogs: async (limit = 50, offset = 0, q = "") =>
    page(await api.get(`/api/admin/audit-logs${qs({ limit, offset, q })}`), limit, offset, ["audit_logs", "logs"]),
};
