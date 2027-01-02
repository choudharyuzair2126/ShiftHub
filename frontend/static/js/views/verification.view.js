import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { icons } from "../core/icons.js";
import { toast } from "../core/toast.js";
import { compressImageFile, formatBytes } from "../core/image-compress.js";
import { verificationVM, verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent } from "../core/modal.js";

// Card shown on student/employer dashboards. Render the placeholder, then
// call bindVerificationCard() after the dashboard HTML is in the DOM.
export function verificationCardHTML() {
  return `<div id="verification-card" class="sh-card sh-verify-card"><p class="text-muted">Loading verification status…</p></div>`;
}

const IDENTITY_LABELS = { verified: "Verified", pending: "Pending", rejected: "Rejected" };
// Keep the dashboard Identity verification stat in sync with the card so
// they never contradict each other after submit/cancel (no-op if absent).
export function updateIdentityStat(status) {
  const el = document.getElementById("stat-identity");
  if (el) el.textContent = IDENTITY_LABELS[status] || "Not verified";
}

let verificationSeq = 0; // stale status responses must not overwrite newer ones
export function clearVerificationState() { verificationSeq++; }
export async function bindVerificationCard() {
  const mount = document.getElementById("verification-card");
  if (!mount || !session.user) return;
  const seq = ++verificationSeq;
  const cap = captureSession();
  try {
    const data = await verificationVM.status();
    if (seq !== verificationSeq || !mount.isConnected || !isSessionCurrent(cap)) return;
    session.user.verification_status = data.verification_status;
    updateIdentityStat(data.verification_status);
    mount.innerHTML = cardHTML(data);
    mount.querySelector("[data-verify-open]")?.addEventListener("click", () => openVerifyModal(data));
    mount.querySelector("[data-verify-cancel]")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      if (!confirm("Cancel your pending verification request?")) return;
      btn.disabled = true;
      const original = btn.textContent; btn.textContent = "Cancelling…";
      try {
        await verificationVM.cancel();
        if (!isSessionCurrent(cap)) return; // logged out / switched meanwhile
        toast.success("Verification request cancelled");
        if (btn.isConnected) bindVerificationCard();
      } catch (err) {
        if (!isSessionCurrent(cap)) return;
        toast.error(err.message);
        if (btn.isConnected) { btn.disabled = false; btn.textContent = original; }
      }
    });
  } catch (e) {
    if (seq === verificationSeq && mount.isConnected) {
      mount.innerHTML = `<p class="text-danger">Could not load verification status.</p>
        <button class="btn btn--primary btn--sm mt-2" data-verify-retry>Try again</button>`;
      mount.querySelector("[data-verify-retry]")?.addEventListener("click", () => bindVerificationCard());
    }
  }
}

function cardHTML(data) {
  const u = session.user;
  const status = data.verification_status;
  const latest = data.latest_request;
  const isEmployer = u.role === "employer";

  let body = "";
  if (status === "verified") {
    body = `<p class="text-muted">Your ${isEmployer ? "business" : "student identity"} is verified. Students/employers can see your verified badge.</p>`;
  } else if (status === "pending") {
    body = `<p class="text-muted">Your request is waiting for admin review. ${u.is_suspended ? "Approval does not reactivate your account — an admin does that separately." : isEmployer ? "You can still post jobs, but students will see a “Not Verified — verification pending” badge until approval." : "Employers will see a “Not Verified — verification pending” badge until approval."}</p>
      <button class="btn btn--ghost btn--sm" data-verify-cancel>Cancel request</button>`;
  } else {
    body = `
      ${status === "rejected" && latest?.rejection_reason
        ? `<p class="text-danger">Rejected: ${escape(latest.rejection_reason)}</p>` : ""}
      <p class="text-muted">${isEmployer
        ? "Upload 2–5 photos of your business (shop front, inside, counter/menu) to get a Verified Employer badge. Registration number is optional and no CNIC is needed. Photos are private — only the admin can see them. Until verified, students will see a “Not Verified Employer” badge on your jobs."
        : "Upload your student ID card or enrollment proof to get a Verified Student badge. No CNIC needed, and only the admin can see your document."}</p>
      <button class="btn btn--primary btn--sm" data-verify-open>${status === "rejected" ? "Submit again" : "Get verified"}</button>`;
  }

  return `
    <div class="sh-verify-inner sh-verify--${escape(status || "unverified")}">
      <div class="sh-card-head">
        <div class="sh-card-title sh-verify-title"><span class="sh-verify-disc" aria-hidden="true">${icons.shield}</span> ${isEmployer ? "Business verification" : "Student verification"}</div>
        ${verificationBadge(status, u.role)}
      </div>
      <div class="sh-verify-body">${body}</div>
    </div>`;
}

function openVerifyModal(data) {
  const u = session.user;
  const isEmployer = u.role === "employer";
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop sh-backdrop" data-close>
      <div class="modal sh-modal sh-modal--wide" data-modal role="dialog" aria-modal="true" aria-label="${isEmployer ? "Verify your business" : "Verify your student identity"}">
        <div class="modal__head">
          <h3 class="sh-modal-title">${isEmployer ? "Verify your business" : "Verify your student identity"}</h3>
          <button class="btn btn--icon btn--ghost sh-close" data-close aria-label="Close">${icons.x}</button>
        </div>
        <p class="text-muted text-sm sh-meta-line">${icons.shield} Your ${isEmployer ? "photos" : "document"} are private — only the ShiftHub admin can see them. No CNIC is required. Photos are compressed before upload to save space.</p>
        <form data-verify-form class="sh-form-stack">
          ${isEmployer ? employerFields(u) : studentFields(u)}
          <div class="field"><label>Note for admin (optional)</label>
            <textarea class="textarea" name="note" placeholder="Anything the admin should know"></textarea></div>
          <div class="text-xs text-muted" data-compress-status></div>
          <div class="sh-modal-actions">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary" data-submit-btn>Submit for review</button>
          </div>
        </form>
      </div>
    </div>`;

  let isSubmitting = false;
  const verifyForm = root.querySelector("[data-verify-form]");
  const initialValues = {};
  verifyForm.querySelectorAll("input:not([type=file]), textarea, select").forEach(el => {
    if (el.name) initialValues[el.name] = el.value;
  });
  const isDirty = () =>
    [...verifyForm.querySelectorAll('input[type="file"]')].some(i => i.files.length > 0)
    || [...verifyForm.querySelectorAll("input:not([type=file]), textarea, select")]
      .some(el => el.name && el.value !== (initialValues[el.name] ?? ""));
  const modalEl = currentModalEl();
  const ownerId = session.user?.id;
  function requestClose() {
    if (isSubmitting) return; // never close mid-upload
    if (isDirty() && !confirm("Discard this verification request? Selected files will be lost.")) return;
    close();
  }
  root.querySelectorAll("button[data-close]").forEach(el => el.addEventListener("click", requestClose));
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target !== e.currentTarget) return;
    requestClose();
  });
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close(force = false) {
    if (isSubmitting && !force) return;
    if (isModalCurrent(modalEl)) root.innerHTML = ""; // only close THIS modal
  }

  const isHeic = (f) => /\.(heic|heif)$/i.test(f.name || "") || /image\/hei[cf]/i.test(f.type || "");
  root.querySelectorAll('input[type="file"]').forEach(input => {
    input.addEventListener("change", () => {
      if ([...input.files].some(isHeic)) {
        toast.error("HEIC photos are not supported — please use JPG or PNG");
        input.value = "";
      }
    });
  });

  verifyForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    const form = e.target;
    const allFiles = [...form.querySelectorAll('input[type="file"]')].flatMap(i => [...i.files]);
    if (allFiles.some(isHeic)) {
      toast.error("HEIC photos are not supported — please use JPG or PNG");
      return;
    }
    isSubmitting = true;
    const btn = form.querySelector("[data-submit-btn]");
    const statusEl = form.querySelector("[data-compress-status]");
    btn.disabled = true;
    btn.textContent = "Submitting…";
    try {
      const fd = new FormData();
      for (const name of ["organization", "business_type", "address", "registration_number", "document_type", "note"]) {
        const input = form.elements.namedItem(name);
        if (input) fd.append(name, input.value.trim());
      }

      // Compress every image before upload and report the saving.
      let before = 0, after = 0;
      const docInput = form.elements.namedItem("document");
      if (docInput?.files?.[0]) {
        const file = docInput.files[0];
        before += file.size;
        const compressed = await compressImageFile(file);
        after += compressed.size;
        fd.append("document", compressed);
      }
      const photoInput = form.elements.namedItem("business_photos");
      if (photoInput?.files?.length) {
        const files = [...photoInput.files];
        if (files.length < 2 || files.length > 5) {
          throw new Error("Please select 2 to 5 business photos");
        }
        statusEl.textContent = "Compressing photos…";
        for (const file of files) {
          before += file.size;
          const compressed = await compressImageFile(file);
          after += compressed.size;
          fd.append("business_photos", compressed);
        }
      }
      if (before) statusEl.textContent = `Photos compressed: ${formatBytes(before)} → ${formatBytes(after)}. Uploading…`;

      await verificationVM.submit(fd);
      if (!session.user || Number(session.user.id) !== Number(ownerId)) return;
      session.user.verification_status = "pending";
      updateIdentityStat("pending");
      toast.success("Verification request submitted — admin will review it");
      isSubmitting = false;
      if (isModalCurrent(modalEl)) close(true); // only close if same modal still open
      if (document.getElementById("verification-card")) bindVerificationCard();
    } catch (err) {
      isSubmitting = false;
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        btn.disabled = false;
        btn.textContent = "Submit for review";
      }
    }
  });
}

function employerFields(u) {
  return `
    <div class="field"><label>Business name *</label>
      <input class="input" name="organization" required value="${escape(u.company_name || "")}" placeholder="e.g. Chai Point Cafe" /></div>
    <div class="sh-form-grid">
      <div class="field"><label>Business type *</label>
        <select class="select" name="business_type">
          ${["Cafe", "Restaurant", "Retail", "Tutoring", "Delivery", "Office", "Events", "Other"].map(c => `<option>${c}</option>`).join("")}
        </select></div>
      <div class="field"><label>Registration number (optional)</label>
        <input class="input" name="registration_number" placeholder="Only if your business is registered" /></div>
    </div>
    <div class="field"><label>Business address *</label>
      <input class="input" name="address" required placeholder="Shop address, area, city" /></div>
    <div class="field"><label>Business photos * (2–5: shop front/board, inside, counter/menu)</label>
      <input class="input" type="file" name="business_photos" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp" multiple required /></div>
    <div class="field"><label>Extra document (optional: business card, letterhead, registration paper)</label>
      <input class="input" type="file" name="document" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp,.pdf" /></div>`;
}

function studentFields(u) {
  return `
    <div class="field"><label>University / institute *</label>
      <input class="input" name="organization" required placeholder="e.g. Barani Institute of Sciences, Sahiwal" /></div>
    <div class="sh-form-grid">
      <div class="field"><label>Document type *</label>
        <select class="select" name="document_type">
          <option value="student_id">Student ID Card</option>
          <option value="enrollment_proof">University Enrollment Proof</option>
          <option value="other">Other student proof</option>
        </select></div>
      <div class="field"><label>Roll number (optional)</label>
        <input class="input" name="registration_number" placeholder="e.g. 23-ARID-4297" /></div>
    </div>
    <div class="field"><label>Document * (photo or PDF)</label>
      <input class="input" type="file" name="document" accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp,.pdf" required /></div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
