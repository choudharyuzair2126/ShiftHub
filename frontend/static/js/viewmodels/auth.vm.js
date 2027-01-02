import { api, tokenStore } from "../core/api.js";
import { toast } from "../core/toast.js";
import { session, captureSession, isSessionCurrent, bumpSessionGeneration } from "../core/store.js";
import { User } from "../models/user.model.js";
import { chatVM } from "./chat.vm.js";

// Any session change (login/register while signed in as someone else,
// logout, identity change on loadMe) must drop the previous AI chat and
// let the app clear per-user module state (admin/jobs/applicants/...).
function sessionChanged() {
  bumpSessionGeneration(); // every pre-change capture is now stale
  chatVM.reset();
  window.dispatchEvent(new Event("sh-session-changed"));
}

// Auth completions (login/register/reactivate) capture the session
// generation at submit: if the user logged out or switched account
// while the request was in flight, installing the returned session
// would clobber the newer one — abort instead.
function staleSessionError() {
  const err = new Error("Session changed while that was in progress — please try again.");
  err.code = "stale-session";
  return err;
}

export const authVM = {
  async register(form) {
    const cap = captureSession();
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
    if (!isSessionCurrent(cap)) throw staleSessionError();
    sessionChanged(); // drop any previous user's chat/state first
    tokenStore.set(res.access_token);
    session.user = User.from(res.user);
    session.token = res.access_token;
    toast.success("Account created — check your email to verify.");
    return session.user;
  },

  async login(form) {
    const cap = captureSession();
    let res;
    try {
      res = await api.post("/api/auth/login", form, { auth: false });
    } catch (err) {
      if (/deactivat/i.test(err.message || "")) err.code = "deactivated";
      throw err;
    }
    if (!isSessionCurrent(cap)) throw staleSessionError();
    sessionChanged(); // drop any previous user's chat/state first
    tokenStore.set(res.access_token);
    session.user = User.from(res.user);
    session.token = res.access_token;
    if (!session.user.is_deactivated) {
      toast.success(`Welcome back, ${String(session.user.full_name || "there").split(" ")[0]}!`);
    }
    return session.user;
  },

  async loadMe() {
    const token = tokenStore.get();
    if (!token) return null;
    try {
      const me = await api.get("/api/users/me");
      if (tokenStore.get() !== token) return session.user || null; // session changed meanwhile: no-op
      if (session.user && Number(session.user.id) !== Number(me.id)) sessionChanged();
      session.user = User.from(me);
      session.token = token;
      return session.user;
    } catch (err) {
      if (tokenStore.get() !== token) return session.user || null;
      const suspended = err && err.status === 403 && /suspended/i.test(err.message || "");
      if (suspended) {
        // Limited-access mode: keep the session, mark it suspended.
        session.token = token;
        if (session.user) session.user.is_suspended = true;
        return session.user || null;
      }
      if (err && (err.status === 401 || err.status === 403)) {
        // Token invalid (or a non-suspension 403): drop the session.
        if (session.user) sessionChanged(); else bumpSessionGeneration();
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
    const cap = captureSession();
    const me = await api.patch("/api/users/me", patch);
    if (!isSessionCurrent(cap)) return null; // logged out / switched user meanwhile
    session.user = User.from(me);
    toast.success("Profile updated");
    return session.user;
  },

  async changePassword(current_password, new_password) {
    const cap = captureSession();
    const res = await api.post("/api/users/me/change-password",
                               { current_password, new_password });
    if (!isSessionCurrent(cap)) return null;
    tokenStore.set(res.access_token); // other sessions revoked server-side
    session.token = res.access_token;
    session.user = User.from(res.user);
    return session.user;
  },

  async changeEmail(current_password, new_email) {
    const cap = captureSession();
    const res = await api.post("/api/users/me/change-email",
                               { current_password, new_email });
    if (!isSessionCurrent(cap)) return null;
    // Requesting a change revokes other sessions; the response
    // carries this session's fresh token — store it or the next
    // request 401s.
    if (res.access_token) {
      tokenStore.set(res.access_token);
      session.token = res.access_token;
    }
    if (session.user) session.user.pending_email = res.pending_email || "";
    return res;
  },

  async resendEmailChange() {
    const cap = captureSession();
    const res = await api.post("/api/users/me/change-email/resend", {});
    if (!isSessionCurrent(cap)) return null;
    return res;
  },

  async cancelEmailChange() {
    const cap = captureSession();
    const res = await api.post("/api/users/me/change-email/cancel", {});
    if (!isSessionCurrent(cap)) return null;
    if (session.user) session.user.pending_email = "";
    return res;
  },

  // Public: the emailed token identifies the user. Returns a fresh
  // Token payload; replace the stored token+user wholesale (the old
  // sessions were revoked server-side). auth:false so a stale stored
  // token is never sent and a bad link can't trigger the
  // session-expired redirect.
  async confirmEmailChange(token) {
    const cap = captureSession();
    const res = await api.post("/api/auth/confirm-email-change",
                               { token }, { auth: false });
    // Session changed meanwhile (logout/switch): the email change DID
    // happen server-side, but never overwrite the newer session. The
    // confirm page renders its "signed in as a different account /
    // signed out" state from the returned user.
    if (!isSessionCurrent(cap)) return User.from(res.user);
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
    const cap = captureSession();
    const res = await api.post("/api/users/me/delete", { password });
    if (!isSessionCurrent(cap)) return null; // never clear a newer session
    sessionChanged();
    tokenStore.clear();
    session.user = null;
    session.token = "";
    return res;
  },

  async deleteResume() {
    const cap = captureSession();
    const me = await api.del("/api/users/me/resume");
    if (!isSessionCurrent(cap)) return null;
    session.user = User.from(me);
    return session.user;
  },

  async uploadResume(file) {
    const fd = new FormData();
    fd.append("file", file);
    const cap = captureSession();
    const me = await api.upload("/api/users/me/resume", fd);
    if (!isSessionCurrent(cap)) return null;
    session.user = User.from(me);
    // No toast here: the caller shows the single resume toast.
    return session.user;
  },

  async resendVerification() {
    const cap = captureSession();
    await api.post("/api/auth/resend-verification", {});
    if (isSessionCurrent(cap)) toast.success("Verification email sent — check your inbox");
  },

  // Log out everywhere ELSE: the backend revokes every existing
  // session and returns a fresh token for THIS session — store it
  // and stay signed in here.
  async logoutEverywhere() {
    const cap = captureSession();
    const res = await api.post("/api/users/me/logout-everywhere", {});
    if (!isSessionCurrent(cap)) return null;
    if (res && res.access_token) {
      tokenStore.set(res.access_token);
      session.token = res.access_token;
      if (res.user) session.user = User.from(res.user);
    }
    return res || { ok: true };
  },

  async deactivate(password) {
    const cap = captureSession();
    const res = await api.post("/api/users/me/deactivate", { password });
    if (!isSessionCurrent(cap)) return null;
    sessionChanged();
    tokenStore.clear();
    session.user = null;
    session.token = "";
    return res || { ok: true };
  },

  // Reactivate a deactivated account.
  // - {email, password}: canonical POST /api/auth/reactivate.
  // - {password} with the limited deactivated token:
  //   POST /api/users/me/reactivate {password}.
  async reactivate(credentials = null) {
    const cap = captureSession();
    let res;
    if (credentials && credentials.email && credentials.password) {
      res = await api.post("/api/auth/reactivate",
                           { email: credentials.email,
                             password: credentials.password },
                           { auth: false });
    } else if (tokenStore.get() && credentials && credentials.password) {
      res = await api.post("/api/users/me/reactivate",
                           { password: credentials.password });
    } else if (session.user?.email && credentials?.password) {
      res = await api.post("/api/auth/reactivate",
                           { email: session.user.email,
                             password: credentials.password },
                           { auth: false });
    } else {
      throw new Error("Enter your password to reactivate your account.");
    }
    if (!isSessionCurrent(cap)) throw staleSessionError();
    if (res && res.access_token && res.user) {
      sessionChanged();
      tokenStore.set(res.access_token);
      session.user = User.from(res.user);
      session.token = res.access_token;
    } else if (session.user) {
      session.user.is_deactivated = false;
      await this.loadMe();
    }
    return session.user;
  },

  async forgot(email) {
    const cap = captureSession();
    await api.post("/api/auth/forgot-password", { email }, { auth: false });
    if (isSessionCurrent(cap)) toast.success("If that email exists, a reset link has been sent.");
  },

  async reset(token, new_password) {
    const cap = captureSession();
    await api.post("/api/auth/reset-password", { token, new_password }, { auth: false });
    if (isSessionCurrent(cap)) toast.success("Password reset — you can sign in now.");
  },

  async verify(token) {
    const cap = captureSession();
    await api.get(`/api/auth/verify?token=${encodeURIComponent(token)}`, { auth: false });
    if (!isSessionCurrent(cap)) return; // session switched meanwhile
    toast.success("Email verified!");
    // Refresh the local user so is_verified flips to true
    await this.loadMe();
  },
};