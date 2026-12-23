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
  jobs: (q = "", status = "") =>
    api.get(`/api/admin/jobs?q=${encodeURIComponent(q)}&status=${encodeURIComponent(status)}`),
  approveJob: (id) => api.post(`/api/admin/jobs/${id}/approve`, {}),
  rejectJob: (id, reason) => api.post(`/api/admin/jobs/${id}/reject`, { reason }),
  contactMessages: () => api.get("/api/admin/contact-messages"),
  markContactRead: (id) => api.patch(`/api/admin/contact-messages/${id}/read`, {}),
  applications: () => api.get("/api/admin/applications"),
  auditLogs: () => api.get("/api/admin/audit-logs"),
};
