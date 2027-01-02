import { api } from "../core/api.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { verificationCardHTML, bindVerificationCard } from "./verification.view.js";
import { dangerZoneHTML, bindDangerZone, securitySectionHTML, bindSecuritySection } from "./account-sections.view.js";
import { formatDateTime } from "../core/format.js";
import { icons } from "../core/icons.js";

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// Limited-access page for suspended users: reason + date, appeal form,
// and the verification card so they can fix the problem. Everything
// else is blocked by the route guard in app.js and, for real, by the
// backend allowlist in deps.py.
export function suspendedView() {
  const u = session.user || {};
  const when = u.suspended_at ? formatDateTime(u.suspended_at) : "";
  const whenLabel = when && when !== "—" ? when : "";
  return `
  <section class="section ap-page ap-suspended"><div class="container" style="max-width:760px">
    <header class="va-suspended-head">
      <div class="badge badge--rose">${icons.ban} Account suspended</div>
      <h1 class="mt-2 ap-dash-title">Your account has limited access</h1>
      <p class="text-muted">Hi ${escape(u.full_name || "")}, your ShiftHub account
        was suspended by an admin${whenLabel ? ` on <b>${escape(whenLabel)}</b>` : ""}.
        Jobs, applications, messages and other features are unavailable until
        an admin reactivates your account — but you can appeal below and
        resubmit your verification.</p>
    </header>

    <div class="card mt-4 ap-suspended-reason">
      <div class="card__title"><span class="va-suspended-disc va-tone-5" aria-hidden="true">${icons.alert}</span>Reason for suspension</div>
      <p class="text-danger" style="white-space:pre-wrap;word-break:break-word">${u.suspension_reason ? escape(u.suspension_reason) : "No reason was recorded. Please send an appeal below."}</p>
    </div>

    ${u.is_verified ? "" : `
    <div class="card mt-4 ap-account-card">
      <div class="card__title"><span class="va-suspended-disc va-tone-2" aria-hidden="true">${icons.doc}</span>Verify your email first</div>
      <p class="text-muted text-sm">Your email is not verified yet — verification
        resubmission needs a verified email.</p>
      <button class="btn btn--primary btn--sm" data-resend-verify>Resend verification email</button>
    </div>`}

    <div class="mt-4">${verificationCardHTML()}</div>
    <p class="text-sm text-muted">Note: verification approval does
      <b>not</b> automatically reactivate your account. An admin reactivates
      it separately — use the appeal form to ask for reactivation.</p>

    <div class="card mt-4 ap-account-card">
      <div class="card__title"><span class="va-suspended-disc va-tone-0" aria-hidden="true">${icons.chat}</span>Appeal to the admin</div>
      <p class="text-muted text-sm">Explain your side. The admin reads appeals
        in the admin panel. You can send up to 3 appeals per day.</p>
      <form data-appeal-form>
        <div class="field">
          <label>Your appeal</label>
          <textarea class="textarea" name="message" rows="5" maxlength="2000"
            placeholder="Write your appeal here (at least 10 characters)…"></textarea>
          <div class="text-xs text-muted mt-1"><span data-appeal-count>0</span> / 2000 characters</div>
        </div>
        <button class="btn btn--primary mt-2" type="submit" data-appeal-submit>Send appeal</button>
      </form>
    </div>

    <div class="card mt-4 ap-account-card">${securitySectionHTML()}</div>
    <div class="card mt-4 ap-account-card">
      <div class="card__title"><span class="va-suspended-disc va-tone-5" aria-hidden="true">${icons.x}</span>Delete my account</div>
      <p class="text-muted text-sm">You may delete your account even while it is
        suspended. This is permanent — appeal above instead if you want the
        account back.</p>
      ${dangerZoneHTML()}
    </div>
  </div></section>`;
}

export function bindSuspended() {
  bindVerificationCard();
  bindSecuritySection(document);
  bindDangerZone(document);
  const form = document.querySelector("[data-appeal-form]");
  if (!form) return;
  const textarea = form.querySelector('[name="message"]');
  const count = form.querySelector("[data-appeal-count]");
  textarea?.addEventListener("input", () => {
    if (count) count.textContent = String(textarea.value.length);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (form.dataset.submitting === "1") return; // double-submit guard
    const message = (textarea?.value || "").trim();
    if (message.length < 10) {
      toast.error("Please write an appeal of at least 10 characters.");
      textarea?.focus();
      return;
    }
    form.dataset.submitting = "1";
    const btn = form.querySelector("[data-appeal-submit]");
    if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
    const cap = captureSession();
    try {
      await api.post("/api/users/me/appeal", { message });
      if (!isSessionCurrent(cap)) return;
      toast.success("Appeal sent — the admin will review it.");
      form.reset();
      if (count) count.textContent = "0";
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not send your appeal");
    } finally {
      form.dataset.submitting = "";
      if (btn) { btn.disabled = false; btn.textContent = "Send appeal"; }
    }
  });
}
