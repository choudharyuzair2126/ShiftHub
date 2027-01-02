import { api } from "../core/api.js";
import { icons } from "../core/icons.js";

export const verificationVM = {
  async status() {
    return api.get("/api/verification/me");
  },
  async submit(formData) {
    return api.upload("/api/verification/submit", formData);
  },
  async cancel() {
    return api.post("/api/verification/cancel", {});
  },
  // Private file (document / business photo) as a blob URL for <img>/open.
  async fileObjectUrl(fileId) {
    const blob = await api.blob(`/api/verification/files/${fileId}`);
    return URL.createObjectURL(blob);
  },
};

export function verificationBadge(status, role = "employer") {
  const label = role === "student" ? "Student" : "Employer";
  if (status === "verified") return `<span class="badge badge--mint">${icons.check} Verified ${label}</span>`;
  // Pending is still unverified in public: students must see the warning.
  if (status === "pending") return `<span class="badge badge--amber">${icons.alert} Not Verified — verification pending</span>`;
  return `<span class="badge badge--amber">${icons.alert} Not Verified ${label}</span>`;
}
