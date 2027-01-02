import { session, captureSession, isSessionCurrent, isSameUser } from "../core/store.js";
import { icons } from "../core/icons.js";
import { toast } from "../core/toast.js";
import { api } from "../core/api.js";
import { authVM } from "../viewmodels/auth.vm.js";
import { avatarHtml, compressAvatar, refreshAvatarsForUser } from "./avatar.view.js";

// Shared account sections for the student/employer profile modals:
// profile photo (avatar), "Change email", email preferences and the
// "Danger zone" (self-delete). The danger zone is also rendered on
// the suspended page, where a suspended user may still delete their
// account. The admin Account tab reuses the email-change section
// only (admin self-delete is refused by the backend).

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

const sectionStyle = "margin-top:1.5rem;padding-top:1.5rem;border-top:1px solid var(--c-border)";

// ---------------------------------------------------------------- avatar
// Profile photo: preview (photo or initials), choose -> compress in
// the browser BEFORE upload (<=100KB, max 512px via compressAvatar),
// upload, or delete. Session user's has_avatar is refreshed from the
// response so every avatar on the page agrees with the server.
export function avatarSectionHTML() {
  return `<div style="margin-bottom:1.25rem" data-avatar-section>${avatarSectionInner()}</div>`;
}

function avatarSectionInner() {
  const u = session.user || {};
  return `
    <h4 class="ap-account-title">Profile photo</h4>
    <div class="flex gap-2" style="align-items:center;flex-wrap:wrap">
      <span data-avatar-preview style="display:inline-flex;line-height:0">${avatarHtml({
        id: u.id, has_avatar: !!u.has_avatar,
        name: u.full_name || "", company: u.company_name || "",
      })}</span>
      <div class="flex gap-2" style="flex-wrap:wrap;align-items:center">
        <label class="btn btn--soft btn--sm" style="cursor:pointer;margin:0">
          ${u.has_avatar ? "Change photo" : "Choose photo"}
          <input type="file" accept="image/*" data-avatar-file hidden />
        </label>
        ${u.has_avatar ? `<button type="button" class="btn btn--ghost btn--sm" data-avatar-delete>Delete photo</button>` : ""}
      </div>
    </div>
    <div class="text-xs text-muted mt-1" data-avatar-status>${
      u.has_avatar ? "Your photo is shown to other ShiftHub users."
                   : "No photo yet — your initials are shown instead."}</div>`;
}

// Merge a UserOut-shaped (or partial) response into the session user,
// always refreshing has_avatar when the server reports it.
function refreshSessionUser(res, fallbackHasAvatar, cap) {
  if (!session.user || (cap && !isSessionCurrent(cap))) return false;
  if (res && typeof res === "object") {
    if (res.id != null) Object.assign(session.user, res);
    else if ("has_avatar" in res) session.user.has_avatar = !!res.has_avatar;
    if (res.email_prefs && typeof res.email_prefs === "object") {
      session.user.email_prefs = { ...(session.user.email_prefs || {}), ...res.email_prefs };
    }
  }
  if (fallbackHasAvatar !== undefined && !(res && "has_avatar" in res)) {
    session.user.has_avatar = fallbackHasAvatar;
  }
  return true;
}

export function bindAvatarSection(root) {
  const section = root.querySelector("[data-avatar-section]");
  if (!section) return;
  // Guard per control (not per section): repaint() swaps the inner
  // HTML and rebinds the fresh controls.
  let busy = section.dataset.busy === "1"; // one compress/upload/delete at a time

  const repaint = (cacheBust) => {
    if (!section.isConnected) return;
    section.dataset.busy = ""; // repaint only happens after completion
    section.innerHTML = avatarSectionInner();
    if (cacheBust) {
      // Replacing an existing photo keeps the same avatar URL, so bust
      // the browser cache or the old photo keeps showing.
      const img = section.querySelector("[data-avatar-preview] img");
      if (img && /^https?:|^\/|^\./.test(img.getAttribute("src") || "")) {
        const sep = img.src.includes("?") ? "&" : "?";
        img.src = `${img.src}${sep}v=${Date.now()}`;
      }
    }
    bindAvatarSection(root);
  };
  const setStatus = (text) => {
    const el = section.querySelector("[data-avatar-status]");
    if (el) el.textContent = text;
  };
  const setControlsDisabled = (disabled) => {
    section.querySelectorAll("input[data-avatar-file], button[data-avatar-delete]")
      .forEach(el => { el.disabled = disabled; });
  };

  const fileInput = section.querySelector("[data-avatar-file]");
  if (fileInput && fileInput.dataset.bound !== "1") {
    fileInput.dataset.bound = "1";
    fileInput.addEventListener("change", async () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = ""; // same file can be re-picked after a failure
    if (!file || busy) return;
    if (!/^image\//.test(file.type || "")) {
      toast.error("Please choose an image file (JPG or PNG).");
      return;
    }
    const cap = captureSession();
    busy = true; section.dataset.busy = "1";
    setControlsDisabled(true);
    try {
      setStatus("Compressing photo…");
      const compressed = await compressAvatar(file); // <=100KB, max 512px
      const kb = Math.max(1, Math.round((compressed.size || 0) / 1024));
      setStatus(`Compressed to ${kb} KB — uploading…`);
      const fd = new FormData();
      fd.append("file", compressed, compressed.name || "avatar.jpg");
      const res = await api.upload("/api/users/me/avatar", fd);
      if (!isSessionCurrent(cap)) return; // session changed: no-op
      refreshSessionUser(res, true, cap);
      refreshAvatarsForUser(session.user); // nav + every disc on the page
      toast.success(`Profile photo updated (${kb} KB).`);
      repaint(true);
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message || "Could not upload your photo.");
      if (section.isConnected) {
        setStatus(session.user?.has_avatar
          ? "Your photo is shown to other ShiftHub users."
          : "No photo yet — your initials are shown instead.");
        setControlsDisabled(false);
      }
    } finally {
      busy = false; section.dataset.busy = "";
    }
    });
  }

  const deleteBtn = section.querySelector("[data-avatar-delete]");
  if (deleteBtn && deleteBtn.dataset.bound !== "1") {
    deleteBtn.dataset.bound = "1";
    deleteBtn.addEventListener("click", async () => {
    if (busy || deleteBtn.disabled) return; // double-submit guard
    if (!confirm("Delete your profile photo? Your initials will be shown instead.")) return;
    const cap = captureSession();
    busy = true; section.dataset.busy = "1";
    setControlsDisabled(true);
    deleteBtn.textContent = "Deleting…";
    try {
      const res = await api.del("/api/users/me/avatar");
      if (!isSessionCurrent(cap)) return;
      refreshSessionUser(res, false, cap);
      refreshAvatarsForUser(session.user);
      toast.success("Profile photo deleted.");
      repaint(false);
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message || "Could not delete your photo.");
      if (section.isConnected) {
        deleteBtn.disabled = false;
        deleteBtn.textContent = "Delete photo";
        setControlsDisabled(false);
      }
    } finally {
      busy = false; section.dataset.busy = "";
    }
    });
  }
}

// ---------------------------------------------------------------- email preferences
const EMAIL_PREFS = [
  ["application_updates", "Application updates",
   "When an application is shortlisted, hired, rejected or withdrawn."],
  ["interview", "Interview invitations",
   "When an employer schedules, reschedules or cancels your interview."],
  ["announcements", "Announcements & job alerts",
   "Job-alert emails for new matching jobs, plus ShiftHub announcement emails. Turning this off stops both kinds of email; in-app notifications still arrive."],
];

export function emailPrefsHTML() {
  const prefs = session.user?.email_prefs || {};
  return `
  <div style="${sectionStyle}" data-email-prefs>
    <h4 class="ap-account-title">Email preferences</h4>
    ${EMAIL_PREFS.map(([key, label, hint]) => `
    <label class="flex gap-2" style="align-items:flex-start;cursor:pointer;margin-bottom:.75rem">
      <input type="checkbox" data-email-pref="${key}" ${prefs[key] === false ? "" : "checked"}
        style="margin-top:.2rem" />
      <span><b class="text-sm">${label}</b>
        <span class="text-xs text-muted" style="display:block">${hint}</span></span>
    </label>`).join("")}
    <div class="text-xs text-muted">Essential emails (sign-in, email verification,
      password reset and account security) are always sent.</div>
  </div>`;
}

const emailPrefSeq = {}; // per-key: a stale response must not revert a newer toggle
export function bindEmailPrefs(root) {
  const section = root.querySelector("[data-email-prefs]");
  if (!section || section.dataset.bound === "1") return;
  section.dataset.bound = "1";
  section.querySelectorAll("[data-email-pref]").forEach(toggle => {
    toggle.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); toggle.click(); }
    });
    toggle.addEventListener("change", async () => {
      if (toggle.disabled) return;
      const key = toggle.dataset.emailPref;
      const value = toggle.checked;
      const seq = (emailPrefSeq[key] = (emailPrefSeq[key] || 0) + 1);
      const cap = captureSession();
      toggle.disabled = true; // one save per toggle at a time
      try {
        await api.patch("/api/users/me/email-prefs", { [key]: value });
        if (seq !== emailPrefSeq[key] || !isSessionCurrent(cap)) return;
        // Merge only this key: a whole-object merge from a slower
        // response could revert another toggle saved meanwhile.
        if (session.user) {
          session.user.email_prefs = { ...(session.user.email_prefs || {}), [key]: value };
        }
        toast.success("Email preference saved.");
      } catch (e) {
        if (seq !== emailPrefSeq[key] || !isSessionCurrent(cap)) return;
        if (toggle.isConnected) toggle.checked = !value; // UI must not lie
        toast.error(e.message || "Could not save your email preference.");
      } finally {
        if (toggle.isConnected) toggle.disabled = false;
      }
    });
  });
}

// ---------------------------------------------------------------- email change
export function emailChangeHTML() {
  return `<div style="${sectionStyle}" data-email-section>${emailSectionInner()}</div>`;
}

function emailSectionInner() {
  const u = session.user || {};
  const pending = (u.pending_email || "").trim();
  return `
    <h4 class="ap-account-title">Email address</h4>
    <div class="text-sm" style="margin-bottom:.75rem">Current email:
      <b style="word-break:break-all">${escape(u.email || "")}</b></div>
    ${pending ? `
    <div class="card" style="background:var(--c-bg-soft);padding:1rem;border:1px solid var(--c-border)">
      <p class="text-sm" style="margin:0 0 .5rem">Email change pending — we sent a
        confirmation link to <b style="word-break:break-all">${escape(pending)}</b>.
        Check that new inbox (and spam) and click the link to finish.
        Your login email stays <b style="word-break:break-all">${escape(u.email || "")}</b>
        until you confirm.</p>
      <div class="flex gap-2" style="flex-wrap:wrap">
        <button type="button" class="btn btn--soft btn--sm" data-email-resend>Resend confirmation link</button>
        <button type="button" class="btn btn--ghost btn--sm" data-email-cancel>Cancel email change</button>
      </div>
    </div>` : `
    <div class="field"><label>New email</label>
      <input class="input" type="email" data-email-new autocomplete="email"
        placeholder="you@example.com" /></div>
    <div class="field"><label>Current password</label>
      <input class="input" type="password" data-email-password autocomplete="current-password" /></div>
    <button type="button" class="btn btn--soft btn--sm" data-email-submit>Send confirmation link</button>
    <div class="text-xs text-muted mt-1">We email a confirmation link to the new
      address. Your login email changes only after you click it.</div>`}`;
}

export function bindEmailChange(root) {
  const section = root.querySelector("[data-email-section]");
  if (!section) return;
  const repaint = () => { section.innerHTML = emailSectionInner(); bindEmailChange(root); };

  const submitBtn = section.querySelector("[data-email-submit]");
  section.querySelectorAll("[data-email-new], [data-email-password]").forEach(el =>
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submitBtn?.click(); }
    }));
  submitBtn?.addEventListener("click", async () => {
    if (submitBtn.disabled) return; // double-submit guard
    const newEmail = section.querySelector("[data-email-new]").value.trim();
    const password = section.querySelector("[data-email-password]").value;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      toast.error("Enter a valid new email address."); return;
    }
    if (newEmail.toLowerCase() === (session.user?.email || "").toLowerCase()) {
      toast.error("That is already your email address."); return;
    }
    if (!password) { toast.error("Enter your current password."); return; }
    const cap = captureSession();
    submitBtn.disabled = true;
    submitBtn.textContent = "Sending…";
    try {
      const res = await authVM.changeEmail(password, newEmail);
      if (!res || !isSameUser(cap)) return; // token rotated by design
      toast.success(res.message || "Confirmation link sent to your new email.");
      if (section.isConnected) repaint(); // now shows the pending state
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message);
      if (section.isConnected) {
        submitBtn.disabled = false;
        submitBtn.textContent = "Send confirmation link";
      }
    }
  });

  const cancelBtn = section.querySelector("[data-email-cancel]");
  cancelBtn?.addEventListener("click", async () => {
    if (cancelBtn.disabled) return; // double-submit guard
    const cap = captureSession();
    cancelBtn.disabled = true;
    cancelBtn.textContent = "Cancelling…";
    try {
      const res = await authVM.cancelEmailChange();
      if (!res || !isSessionCurrent(cap)) return;
      toast.success(res.message || "Pending email change cancelled.");
      if (section.isConnected) repaint(); // back to the change form
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message);
      if (section.isConnected) {
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel email change";
      }
    }
  });
  const resendBtn = section.querySelector("[data-email-resend]");
  resendBtn?.addEventListener("click", async () => {
    if (resendBtn.disabled) return;
    const cap = captureSession();
    resendBtn.disabled = true;
    const original = resendBtn.textContent;
    resendBtn.textContent = "Sending…";
    try {
      const res = await authVM.resendEmailChange();
      if (!res || !isSessionCurrent(cap)) return;
      toast.success(res.message || "Confirmation link resent — check the new inbox.");
    } catch (e) {
      if (isSessionCurrent(cap)) toast.error(e.message || "Could not resend the confirmation link.");
    } finally {
      if (resendBtn.isConnected) { resendBtn.disabled = false; resendBtn.textContent = original; }
    }
  });
}

// ---------------------------------------------------------------- security
// Log out everywhere + download my data.
export function securitySectionHTML() {
  return `
  <div style="${sectionStyle}" data-security-section>
    <h4 class="ap-account-title">Security &amp; your data</h4>
    <div class="flex gap-2" style="flex-wrap:wrap">
      <button type="button" class="btn btn--ghost btn--sm" data-logout-everywhere>Log out everywhere else</button>
      <button type="button" class="btn btn--ghost btn--sm" data-export-data>Download my data</button>
    </div>
    <div class="text-xs text-muted mt-1">Log out everywhere else signs out every other device/session; this one stays signed in.
      Download my data exports your ShiftHub account data as a file.</div>
  </div>`;
}

export function bindSecuritySection(root) {
  const section = root.querySelector("[data-security-section]");
  if (!section || section.dataset.bound === "1") return;
  section.dataset.bound = "1";
  section.querySelector("[data-logout-everywhere]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    if (!confirm("Log out everywhere else? Every other device and session will be signed out; this one stays signed in.")) return;
    const cap = captureSession();
    btn.disabled = true; btn.textContent = "Logging out…";
    try {
      const res = await authVM.logoutEverywhere();
      if (!res || !isSameUser(cap)) return; // token rotated by design
      toast.success("Logged out everywhere else. This session stays signed in.");
      btn.disabled = false; btn.textContent = "Log out everywhere else";
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not log out everywhere else.");
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Log out everywhere else"; }
    }
  });
  section.querySelector("[data-export-data]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const cap = captureSession();
    const modalEl = section.closest(".modal-backdrop");
    btn.disabled = true; const original = btn.textContent; btn.textContent = "Preparing…";
    try {
      const blob = await api.blob("/api/users/me/export");
      // stillOpen + identity: never download after logout/user switch
      // or after the profile modal was closed/replaced.
      if (!isSessionCurrent(cap)) return;
      if (modalEl && !modalEl.isConnected) return;
      const type = blob.type || "";
      const ext = type.includes("zip") ? "zip" : type.includes("csv") ? "csv" : "json";
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url; link.download = `shifthub-my-data.${ext}`;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast.success("Your data export has downloaded.");
    } catch (err) {
      if (isSessionCurrent(cap) && err.status !== 401) {
        toast.error(err.message || "Could not export your data.");
      }
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = original; }
    }
  });
}

// ---------------------------------------------------------------- danger zone
export function dangerZoneHTML() {
  return `
  <div style="${sectionStyle}" data-danger-zone>
    <div style="border:1px solid var(--c-danger);border-radius:var(--radius-sm);padding:1rem">
      <h4 class="ap-danger-title">Danger zone — delete my account</h4>
      <p class="text-sm" style="margin:0 0 .75rem">Deleting your account is
        <b>permanent and cannot be undone</b>. Your profile, jobs, applications,
        messages and verification records will all be permanently deleted.</p>
      <div class="field"><label>Your password</label>
        <input class="input" type="password" data-delete-password autocomplete="current-password" /></div>
      <div class="field"><label>Type DELETE to confirm</label>
        <input class="input" type="text" data-delete-confirm autocomplete="off"
          autocapitalize="characters" spellcheck="false" placeholder="DELETE" /></div>
      <button type="button" class="btn btn--danger btn--sm" data-delete-submit disabled>
        Permanently delete my account</button>
    </div>
    <div style="border:1px solid var(--c-border);border-radius:var(--radius-sm);padding:1rem;margin-top:1rem">
      <h4 class="ap-account-title">Deactivate my account</h4>
      <p class="text-sm" style="margin:0 0 .75rem">Deactivation hides your account and signs you out.
        Your data is kept — sign in again any time to reactivate.</p>
      <div class="field"><label>Your password</label>
        <input class="input" type="password" data-deactivate-password autocomplete="current-password" /></div>
      <button type="button" class="btn btn--ghost btn--sm" data-deactivate-submit>Deactivate my account</button>
    </div>
  </div>`;
}

export function bindDangerZone(root) {
  const zone = root.querySelector("[data-danger-zone]");
  if (!zone || zone.dataset.bound === "1") return;
  zone.dataset.bound = "1";
  const passwordEl = zone.querySelector("[data-delete-password]");
  const confirmEl = zone.querySelector("[data-delete-confirm]");
  const btn = zone.querySelector("[data-delete-submit]");
  let submitting = false;

  const syncBtn = () => { btn.disabled = submitting || confirmEl.value !== "DELETE"; };
  confirmEl.addEventListener("input", syncBtn);
  [passwordEl, confirmEl].forEach(el => el?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); if (!btn.disabled) btn.click(); }
  }));
  const deactivateBtn = zone.querySelector("[data-deactivate-submit]");
  const deactivatePassword = zone.querySelector("[data-deactivate-password]");
  deactivatePassword?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); deactivateBtn?.click(); }
  });
  deactivateBtn?.addEventListener("click", async () => {
    if (deactivateBtn.disabled) return;
    if (!deactivatePassword.value) { toast.error("Enter your password to deactivate your account."); deactivatePassword.focus(); return; }
    if (!confirm("Deactivate your account? You will be signed out. Sign in again any time to reactivate.")) return;
    const cap = captureSession();
    deactivateBtn.disabled = true; deactivateBtn.textContent = "Deactivating…";
    try {
      const res = await authVM.deactivate(deactivatePassword.value);
      if (!res) return;
      const modalRoot = document.getElementById("modal-root");
      if (modalRoot) modalRoot.innerHTML = "";
      toast.success(res.message || "Your account has been deactivated. Sign in again to reactivate it.");
      if (window.location.hash === "#/login") window.dispatchEvent(new Event("hashchange"));
      else window.location.hash = "#/login";
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not deactivate your account.");
      if (deactivateBtn.isConnected) { deactivateBtn.disabled = false; deactivateBtn.textContent = "Deactivate my account"; }
    }
  });

  btn.addEventListener("click", async () => {
    if (submitting || confirmEl.value !== "DELETE") return; // double-submit guard
    if (!passwordEl.value) { toast.error("Enter your password to delete your account."); passwordEl.focus(); return; }
    if (!confirm("Permanently delete your account? Your jobs, applications, messages and verification will be deleted and this cannot be undone.")) return;
    const cap = captureSession();
    submitting = true;
    syncBtn();
    btn.textContent = "Deleting…";
    try {
      const res = await authVM.deleteAccount(passwordEl.value);
      if (!res) return; // session changed meanwhile: newer session untouched
      // Session is already cleared locally; close any open modal and
      // land on the home page as a guest.
      const modalRoot = document.getElementById("modal-root");
      if (modalRoot) modalRoot.innerHTML = "";
      toast.success(res.message || "Your account has been deleted.");
      if (window.location.hash === "#/" || window.location.hash === "") {
        window.dispatchEvent(new Event("hashchange")); // re-render as guest
      } else {
        window.location.hash = "#/";
      }
    } catch (e) {
      submitting = false;
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message || "Could not delete your account.");
      if (zone.isConnected) {
        passwordEl.value = "";
        btn.textContent = "Permanently delete my account";
        syncBtn();
      }
    }
  });
}

// ---------------------------------------------------------------- confirm page
// #/confirm-email-change?token=... — public (works signed out, and for
// a suspended session too). Auto-POSTs the token once; the result is
// cached per token for this page load so a double render can never
// replay the single-use link and report a false failure.
const confirmCache = new Map(); // token -> Promise<{ok, user?, message?}>
const confirmRendered = new Set(); // tokens already shown once this page load

export async function confirmEmailChangeView(ctx) {
  const token = (ctx?.params?.token || "").trim();
  const revisit = token && confirmRendered.has(token);
  let result;
  if (!token) {
    result = { ok: false, message: "This confirmation link is missing its token." };
  } else {
    if (!confirmCache.has(token)) {
      const attempt = authVM.confirmEmailChange(token)
        .then(user => ({ ok: true, user }))
        .catch(e => ({ ok: false, message: e.message }));
      confirmCache.set(token, attempt);
      // Failures are not cached beyond this render: a transient
      // network error must be retryable (Retry button / reopen link).
      attempt.then(r => { if (!r.ok) confirmCache.delete(token); });
    }
    result = await confirmCache.get(token);
    confirmRendered.add(token);
  }

  if (!result.ok) {
    const signedIn = !!session.user;
    return `
    <div class="auth-wrap ap-auth"><div class="auth-card ap-auth-card ap-auth-card--notice" style="max-width:520px">
      <div class="text-center mb-4">
        <div class="ap-auth-icon ap-auth-icon--danger" aria-hidden="true">${icons.alert}</div>
        <h2>Email change not confirmed</h2>
        <p class="text-muted text-sm" style="margin-top:.5rem">${escape(result.message || "Invalid or expired email-change link.")}</p>
        <p class="text-muted text-sm">The link may have expired or already been used.
          ${signedIn ? "Request a new email change from your profile." : "Sign in and request a new email change from your profile."}</p>
      </div>
      <div class="flex flex-col gap-2 mt-4">
        ${token ? `<button class="btn btn--primary w-full" data-confirm-retry>Try again</button>` : ""}
        <a href="${signedIn ? (session.user.role === "admin" ? "#/admin" : "#/dashboard") : "#/login"}" class="btn btn--ghost w-full">${signedIn ? "Go to Dashboard" : "Sign in"}</a>
        <a href="#/" class="btn btn--ghost w-full">Go home</a>
      </div>
    </div></div>`;
  }

  // Success was cached per token. On a revisit, revalidate the session
  // instead of blindly claiming "you are signed in": the user may have
  // signed out (or in as someone else) since confirming.
  const confirmed = result.user || {};
  if (revisit && session.user && Number(session.user.id) === Number(confirmed.id)) {
    await authVM.loadMe(); // clears the session itself if the token died
  }
  const current = session.user;
  const sameUser = current && Number(current.id) === Number(confirmed.id);
  if (!sameUser) {
    return `
    <div class="auth-wrap ap-auth"><div class="auth-card ap-auth-card ap-auth-card--notice" style="max-width:520px">
      <div class="text-center mb-4">
        <div class="ap-auth-icon" aria-hidden="true">${icons.check}</div>
        <h2>Email updated</h2>
        <p class="text-muted text-sm" style="margin-top:.5rem">The login email for that account is now<br>
          <b style="color:var(--c-text);word-break:break-all">${escape(confirmed.email || "")}</b></p>
        <p class="text-muted text-sm">${current
          ? `You are currently signed in as <b>${escape(current.email || "")}</b>, a different account.`
          : "You are currently signed out. Sign in with the new email to continue."}</p>
      </div>
      <div class="flex flex-col gap-2 mt-4">
        ${current
          ? `<a href="${current.role === "admin" ? "#/admin" : "#/dashboard"}" class="btn btn--primary w-full">Continue as ${escape(current.email || "current account")}</a>`
          : `<a href="#/login" class="btn btn--primary w-full">Sign in with new email</a>`}
        <a href="#/" class="btn btn--ghost w-full">Go home</a>
      </div>
    </div></div>`;
  }

  const u = current;
  const target = u.is_suspended ? "#/suspended"
    : u.is_deactivated ? "#/deactivated"
    : u.role === "admin" ? "#/admin" : "#/dashboard";
  const label = u.is_suspended ? "Go to account status"
    : u.is_deactivated ? "Reactivate account"
    : u.role === "admin" ? "Open Admin Panel" : "Go to Dashboard";
  return `
  <div class="auth-wrap ap-auth"><div class="auth-card ap-auth-card ap-auth-card--notice" style="max-width:520px">
    <div class="text-center mb-4">
      <div class="ap-auth-icon" aria-hidden="true">${icons.check}</div>
      <h2>Email updated</h2>
      <p class="text-muted text-sm" style="margin-top:.5rem">Your ShiftHub login email is now<br>
        <b style="color:var(--c-text);word-break:break-all">${escape(u.email || "")}</b></p>
      <p class="text-muted text-sm">You are signed in with your new email.
        Your other sessions were signed out.</p>
    </div>
    <a href="${target}" class="btn btn--primary w-full mt-4">${label}</a>
  </div></div>`;
}

// Deactivated-account landing: login/loadMe found is_deactivated.
export function deactivatedView() {
  const u = session.user || {};
  return `
  <div class="auth-wrap ap-auth"><div class="auth-card ap-auth-card ap-auth-card--notice" style="max-width:520px">
    <div class="text-center mb-4">
      <div class="ap-auth-icon" aria-hidden="true">${icons.ban}</div>
      <h2>Your account is deactivated</h2>
      <p class="text-muted text-sm" style="margin-top:.5rem">
        ${u.email ? `The account for <b style="color:var(--c-text)">${escape(u.email)}</b> is deactivated.` : "This account is deactivated."}
        Reactivate it to use ShiftHub again — your data is still here.</p>
    </div>
    <div class="field mt-4" style="text-align:left"><label>Your password</label>
      <input class="input" type="password" data-reactivate-password
             autocomplete="current-password" placeholder="Confirm your password" /></div>
    <div class="flex flex-col gap-2 mt-4">
      <button class="btn btn--primary w-full" data-reactivate>Reactivate my account</button>
      <button class="btn btn--ghost w-full" data-logout>Sign out</button>
    </div>
  </div></div>`;
}

export function bindDeactivated() {
  const btn = document.querySelector("[data-reactivate]");
  if (!btn || btn.dataset.bound === "1") return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    const password = document.querySelector("[data-reactivate-password]")?.value || "";
    if (!password) { toast.error("Enter your password to reactivate your account."); return; }
    btn.disabled = true; btn.textContent = "Reactivating…";
    try {
      const u = await authVM.reactivate({ password });
      toast.success("Welcome back — your account is active again.");
      window.location.hash = u?.is_suspended ? "#/suspended"
        : u?.role === "admin" ? "#/admin" : "#/dashboard";
    } catch (e) {
      if (e.code === "stale-session") return; // newer session owns the page now
      toast.error(e.message || "Could not reactivate your account.");
      btn.disabled = false; btn.textContent = "Reactivate my account";
    }
  });
}
