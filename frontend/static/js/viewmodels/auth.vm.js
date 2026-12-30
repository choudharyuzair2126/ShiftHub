import { api, tokenStore } from "../core/api.js";
import { toast } from "../core/toast.js";
import { session } from "../core/store.js";
import { User } from "../models/user.model.js";
import { chatVM } from "./chat.vm.js";

// Any session change (login/register while signed in as someone else,
// logout, identity change on loadMe) must drop the previous AI chat and
// let the app clear per-user module state (admin/jobs/applicants/...).
function sessionChanged() {
  chatVM.reset();
  window.dispatchEvent(new Event("sh-session-changed"));
}

export const authVM = {
  async register(form) {
    // 90s: Render cold start + AI city verification can exceed the 60s default.
    let res;
    try {
      res = await api.post("/api/auth/register", form, { auth: false, timeoutMs: 90000 });
    } catch (err) {
      if (err && err.code === "timeout") {
        throw new Error("Registration timed out — your account may already have been created. Try signing in, or check your email for a verification link before registering again.");
      }
      throw err;
    }
    sessionChanged(); // drop any previous user's chat/state first
    tokenStore.set(res.access_token);
    session.user = User.from(res.user);
    session.token = res.access_token;
    toast.success("Account created — check your email to verify.");
    return session.user;
  },

  async login(form) {
    const res = await api.post("/api/auth/login", form, { auth: false });
    sessionChanged(); // drop any previous user's chat/state first
    tokenStore.set(res.access_token);
    session.user = User.from(res.user);
    session.token = res.access_token;
    toast.success(`Welcome back, ${session.user.full_name.split(" ")[0]}!`);
    return session.user;
  },

  async loadMe() {
    const token = tokenStore.get();
    if (!token) return null;
    try {
      const me = await api.get("/api/users/me");
      if (session.user && Number(session.user.id) !== Number(me.id)) sessionChanged();
      session.user = User.from(me);
      session.token = token;
      return session.user;
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) {
        // Token really is invalid/suspended: drop the session.
        if (session.user) sessionChanged();
        tokenStore.clear();
        session.user = null;
        session.token = "";
        return null;
      }
      // Network failure / timeout / backend 5xx (e.g. Render cold start):
      // the session may still be valid, so keep the token for next time.
      session.token = token;
      if (!session.user) {
        toast.info("Server is waking up — if you were signed in, wait a moment and refresh.");
      }
      return session.user || null;
    }
  },

  logout() {
    sessionChanged();
    tokenStore.clear();
    session.user = null;
    session.token = "";
    toast.info("Signed out");
  },

  async updateProfile(patch) {
    const me = await api.patch("/api/users/me", patch);
    session.user = User.from(me);
    toast.success("Profile updated");
    return session.user;
  },

  async changePassword(current_password, new_password) {
    const res = await api.post("/api/users/me/change-password",
                               { current_password, new_password });
    tokenStore.set(res.access_token); // other sessions revoked server-side
    session.token = res.access_token;
    session.user = User.from(res.user);
    return session.user;
  },

  async changeEmail(current_password, new_email) {
    const res = await api.post("/api/users/me/change-email",
                               { current_password, new_email });
    if (session.user) session.user.pending_email = res.pending_email || "";
    return res;
  },

  async cancelEmailChange() {
    const res = await api.post("/api/users/me/change-email/cancel", {});
    if (session.user) session.user.pending_email = "";
    return res;
  },

  // Public: the emailed token identifies the user. Returns a fresh
  // Token payload; replace the stored token+user wholesale (the old
  // sessions were revoked server-side). auth:false so a stale stored
  // token is never sent and a bad link can't trigger the
  // session-expired redirect.
  async confirmEmailChange(token) {
    const res = await api.post("/api/auth/confirm-email-change",
                               { token }, { auth: false });
    sessionChanged(); // drop any previous user's chat/state first
    tokenStore.set(res.access_token);
    session.user = User.from(res.user);
    session.token = res.access_token;
    return session.user;
  },

  // Self-delete (password-confirmed; suspended users allowed, admins
  // get 403). On success the account is gone: clear the local session
  // exactly like logout, minus the "Signed out" toast — the caller
  // shows the server's deletion message.
  async deleteAccount(password) {
    const res = await api.post("/api/users/me/delete", { password });
    sessionChanged();
    tokenStore.clear();
    session.user = null;
    session.token = "";
    return res;
  },

  async deleteResume() {
    const me = await api.del("/api/users/me/resume");
    session.user = User.from(me);
    return session.user;
  },

  async uploadResume(file) {
    const fd = new FormData();
    fd.append("file", file);
    const me = await api.upload("/api/users/me/resume", fd);
    session.user = User.from(me);
    toast.success("Resume data extracted & saved to your profile!");
    return session.user;
  },

  async resendVerification() {
    await api.post("/api/auth/resend-verification", {});
    toast.success("Verification email sent — check your inbox");
  },

  async forgot(email) {
    await api.post("/api/auth/forgot-password", { email }, { auth: false });
    toast.success("If that email exists, a reset link has been sent.");
  },

  async reset(token, new_password) {
    await api.post("/api/auth/reset-password", { token, new_password }, { auth: false });
    toast.success("Password reset — you can sign in now.");
  },

  async verify(token) {
    await api.get(`/api/auth/verify?token=${encodeURIComponent(token)}`, { auth: false });
    toast.success("Email verified!");
    // Refresh the local user so is_verified flips to true
    await this.loadMe();
  },
};