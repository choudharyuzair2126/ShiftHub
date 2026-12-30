import { session } from "../core/store.js";
import { toast } from "../core/toast.js";
import { api } from "../core/api.js";
import { authVM } from "../viewmodels/auth.vm.js";
import { avatarHtml, compressAvatar } from "./avatar.view.js";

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

const sectionStyle = "margin-top:1.5rem;padding-top:1.5rem;border-top:1px dashed var(--c-border)";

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
    <h4 style="margin:0 0 .75rem">Profile photo</h4>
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
function refreshSessionUser(res, fallbackHasAvatar) {
  if (!session.user) return;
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
      refreshSessionUser(res, true);
      toast.success(`Profile photo updated (${kb} KB).`);
      repaint(true);
    } catch (e) {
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
    busy = true; section.dataset.busy = "1";
    setControlsDisabled(true);
    deleteBtn.textContent = "Deleting…";
    try {
      const res = await api.del("/api/users/me/avatar");
      refreshSessionUser(res, false);
      toast.success("Profile photo deleted.");
      repaint(false);
    } catch (e) {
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
  ["announcements", "Announcements",
   "Occasional ShiftHub news and new-feature announcements."],
];

export function emailPrefsHTML() {
  const prefs = session.user?.email_prefs || {};
  return `
  <div style="${sectionStyle}" data-email-prefs>
    <h4 style="margin:0 0 .75rem">Email preferences</h4>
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

export function bindEmailPrefs(root) {
  const section = root.querySelector("[data-email-prefs]");
  if (!section || section.dataset.bound === "1") return;
  section.dataset.bound = "1";
  section.querySelectorAll("[data-email-pref]").forEach(toggle => {
    toggle.addEventListener("change", async () => {
      if (toggle.disabled) return;
      const key = toggle.dataset.emailPref;
      const value = toggle.checked;
      toggle.disabled = true; // one save per toggle at a time
      try {
        const res = await api.patch("/api/users/me/email-prefs", { [key]: value });
        // Accept a UserOut, {email_prefs:{...}} or the prefs object itself.
        const prefs = res?.email_prefs
          || (res && EMAIL_PREFS.some(([k]) => k in res) ? res : null);
        if (session.user) {
          session.user.email_prefs = {
            ...(session.user.email_prefs || {}), ...(prefs || {}), [key]: value,
          };
        }
        toast.success("Email preference saved.");
      } catch (e) {
        toggle.checked = !value; // UI must not lie about the saved setting
        toast.error(e.message || "Could not save your email preference.");
      } finally {
        toggle.disabled = false;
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
    <h4 style="margin:0 0 .75rem">Email address</h4>
    <div class="text-sm" style="margin-bottom:.75rem">Current email:
      <b style="word-break:break-all">${escape(u.email || "")}</b></div>
    ${pending ? `
    <div class="card" style="background:var(--c-bg-soft);padding:1rem;border:1px solid var(--c-border)">
      <p class="text-sm" style="margin:0 0 .5rem">⏳ Email change pending — we sent a
        confirmation link to <b style="word-break:break-all">${escape(pending)}</b>.
        Check that new inbox (and spam) and click the link to finish.
        Your login email stays <b style="word-break:break-all">${escape(u.email || "")}</b>
        until you confirm.</p>
      <button type="button" class="btn btn--ghost btn--sm" data-email-cancel>Cancel email change</button>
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
    submitBtn.disabled = true;
    submitBtn.textContent = "Sending…";
    try {
      const res = await authVM.changeEmail(password, newEmail);
      toast.success(res.message || "Confirmation link sent to your new email.");
      if (section.isConnected) repaint(); // now shows the pending state
    } catch (e) {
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
    cancelBtn.disabled = true;
    cancelBtn.textContent = "Cancelling…";
    try {
      const res = await authVM.cancelEmailChange();
      toast.success(res.message || "Pending email change cancelled.");
      if (section.isConnected) repaint(); // back to the change form
    } catch (e) {
      toast.error(e.message);
      if (section.isConnected) {
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel email change";
      }
    }
  });
}

// ---------------------------------------------------------------- danger zone
export function dangerZoneHTML() {
  return `
  <div style="${sectionStyle}" data-danger-zone>
    <div style="border:1px solid var(--c-danger);border-radius:var(--radius-sm);padding:1rem">
      <h4 style="margin:0 0 .5rem;color:var(--c-danger)">⚠ Danger zone — delete my account</h4>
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

  btn.addEventListener("click", async () => {
    if (submitting || confirmEl.value !== "DELETE") return; // double-submit guard
    if (!passwordEl.value) { toast.error("Enter your password to delete your account."); passwordEl.focus(); return; }
    if (!confirm("Permanently delete your account? Your jobs, applications, messages and verification will be deleted and this cannot be undone.")) return;
    submitting = true;
    syncBtn();
    btn.textContent = "Deleting…";
    try {
      const res = await authVM.deleteAccount(passwordEl.value);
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

export async function confirmEmailChangeView(ctx) {
  const token = (ctx?.params?.token || "").trim();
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
      // network error must be retryable by opening the link again.
      // (Concurrent double renders still share the one attempt.)
      attempt.then(r => { if (!r.ok) confirmCache.delete(token); });
    }
    result = await confirmCache.get(token);
  }

  if (!result.ok) {
    return `
    <div class="auth-wrap"><div class="auth-card" style="max-width:520px">
      <div class="text-center mb-4">
        <div style="font-size:3.25rem;line-height:1;margin-bottom:.5rem">⚠️</div>
        <h2>Email change not confirmed</h2>
        <p class="text-muted text-sm" style="margin-top:.5rem">${escape(result.message || "Invalid or expired email-change link.")}</p>
        <p class="text-muted text-sm">The link may have expired or already been used.
          Sign in and request a new email change from your profile.</p>
      </div>
      <div class="flex flex-col gap-2 mt-4">
        <a href="#/login" class="btn btn--primary w-full">Sign in</a>
        <a href="#/" class="btn btn--ghost w-full">Go home</a>
      </div>
    </div></div>`;
  }

  const u = result.user || session.user || {};
  const target = u.is_suspended ? "#/suspended"
    : u.role === "admin" ? "#/admin" : "#/dashboard";
  const label = u.is_suspended ? "Go to account status"
    : u.role === "admin" ? "Open Admin Panel" : "Go to Dashboard";
  return `
  <div class="auth-wrap"><div class="auth-card" style="max-width:520px">
    <div class="text-center mb-4">
      <div style="font-size:3.25rem;line-height:1;margin-bottom:.5rem">✅</div>
      <h2>Email updated</h2>
      <p class="text-muted text-sm" style="margin-top:.5rem">Your ShiftHub login email is now<br>
        <b style="color:var(--c-text);word-break:break-all">${escape(u.email || "")}</b></p>
      <p class="text-muted text-sm">You are signed in with your new email.
        Your other sessions were signed out.</p>
    </div>
    <a href="${target}" class="btn btn--primary w-full mt-4">${label}</a>
  </div></div>`;
}
