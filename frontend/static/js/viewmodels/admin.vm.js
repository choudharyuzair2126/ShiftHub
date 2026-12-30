import { api } from "../core/api.js";

export const adminVM = {
  stats: () => api.get("/api/admin/stats"),
  verifications: (status = "pending") => api.get(`/api/admin/verifications?status=${status}`),
  approve: (id) => api.post(`/api/admin/verifications/${id}/approve`, {}),
  reject: (id, reason) => api.post(`/api/admin/verifications/${id}/reject`, { reason }),
  users: (q = "", role = "") =>
    api.get(`/api/admin/users?q=${encodeURIComponent(q)}&role=${encodeURIComponent(role)}`),
  userDetail: (id) => api.get(`/api/admin/users/${id}`),
  userResumeBlob: (id) => api.blob(`/api/admin/users/${id}/resume`),
  suspend: (id, suspended, reason = "") =>
    api.patch(`/api/admin/users/${id}/suspend`, { suspended, reason }),
  setVerification: (id, status) =>
    api.patch(`/api/admin/users/${id}/verification`, { status }),
  // Optional reason: send a JSON body only when one was entered.
  deleteUser: (id, reason = "") =>
    api.del(`/api/admin/users/${id}`, reason ? { reason } : undefined),
  jobs: (q = "", status = "") =>
    api.get(`/api/admin/jobs?q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}`),
  approveJob: (id) => api.post(`/api/admin/jobs/${id}/approve`, {}),
  rejectJob: (id, reason) => api.post(`/api/admin/jobs/${id}/reject`, { reason }),
  contactMessages: () => api.get("/api/admin/contact-messages"),
  markContactRead: (id) => api.patch(`/api/admin/contact-messages/${id}/read`, {}),
  deleteContactMessage: (id) => api.del(`/api/admin/contact-messages/${id}`),
  replyContactMessage: (id, reply_text) =>
    api.post(`/api/admin/contact-messages/${id}/reply`, { reply_text }),
  applications: () => api.get("/api/admin/applications"),
  auditLogs: () => api.get("/api/admin/audit-logs"),
};
