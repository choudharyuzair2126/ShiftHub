import { cityDatalist } from "../core/cities.js";
import { session } from "../core/store.js";
import { api } from "../core/api.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { employerVM } from "../viewmodels/employer.vm.js";
import { toast } from "../core/toast.js";
import { openChatModal } from "./chat-modal.view.js";
import { verificationCardHTML, bindVerificationCard } from "./verification.view.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent, anyModalOpen } from "../core/modal.js";
import { authVM } from "../viewmodels/auth.vm.js";
import { changePasswordHTML, bindChangePassword } from "./change-password.view.js";
import { avatarHtml } from "./avatar.view.js";
import { avatarSectionHTML, bindAvatarSection, emailChangeHTML, bindEmailChange, emailPrefsHTML, bindEmailPrefs, dangerZoneHTML, bindDangerZone } from "./account-sections.view.js";
import { shiftPickerHTML, bindShiftPicker } from "./shift-picker.view.js";

let currentApplicants = []; // module-scoped: applicant PII never goes on window
export function clearApplicantsCache() {
  currentApplicants = [];
  applicantsSeq++; // in-flight applicants fetch must not pop a modal after logout/navigation
}
window.addEventListener("hashchange", clearApplicantsCache);
window.addEventListener("sh-session-expired", clearApplicantsCache);

let dashboardSeq = 0;
const onDashboard = () => (window.location.hash.replace(/^#/, "").split("?")[0]) === "/dashboard";

export async function employerDashboardView(ctx) {
  if (!session.user) return redirectLogin();
  const seq = ++dashboardSeq;
  let jobs = [];
  let loadError = "";
  try {
    jobs = await jobsVM.mine();
  } catch (e) {
    loadError = e.message || "Could not load your jobs.";
  }

  setTimeout(() => {
    if (seq !== dashboardSeq || !onDashboard()) return; // navigated away meanwhile
    bind(jobs);
    bindVerificationCard();
    if (ctx && ctx.params && ctx.params.chat && !anyModalOpen()) {
      const appId = Number(ctx.params.chat);
      openChatModal(appId);
      window.history.replaceState(null, null, window.location.pathname + "#/dashboard");
    }
  }, 0);

  return `
  <section class="section">
    <div class="container">
      <div class="flex justify-between items-center mb-6" style="flex-wrap:wrap;gap:1rem">
        <div>
          <div class="badge badge--brand">Employer dashboard</div>
          <h1 class="mt-2">Your postings</h1>
          <p class="text-muted">Manage your job listings and review applicants.</p>
        </div>
        <div class="flex gap-2">
          <button class="btn btn--ghost" data-edit-profile>Edit profile</button>
          <button class="btn btn--primary" data-new-job>+ Post a job</button>
        </div>
      </div>

      ${verificationCardHTML()}
      ${loadError ? `<div class="empty"><div class="empty__icon">⚠️</div><h3>Could not load your jobs</h3><p>${escape(loadError)}</p><button class="btn btn--primary mt-4" data-retry-jobs>Try again</button></div>` : jobs.length ? `
        <div class="grid grid--2">
          ${jobs.map(j => `
            <div class="card" style="${j.is_active ? '' : 'opacity: 0.6;'}">
              <div class="card__head">
                <div>
                  <div class="card__title">${escape(j.title)}</div>
                  <div class="text-muted text-sm">📍 ${escape(j.city)} · ${escape(j.job_type)}</div>
                </div>
                <span class="flex gap-2" style="flex-wrap:wrap;justify-content:flex-end">
                  ${jobExpired(j) ? `<span class="badge badge--rose">Expired</span>` : ""}
                  <span class="badge ${j.moderation_status === "pending" ? "badge--amber" : j.moderation_status === "rejected" ? "badge--rose" : j.is_active ? "badge--mint" : "badge--slate"}">${j.moderation_status === "pending" ? "⏳ Pending approval" : j.moderation_status === "rejected" ? "❌ Not approved" : j.is_active ? "Active" : "Closed"}</span>
                </span>
              </div>
              ${j.moderation_status === "pending" ? `<p class="text-sm text-muted mt-2">Waiting for admin approval — students will see this job once it is published.</p>` : ""}
              ${j.moderation_status === "rejected" && j.rejection_reason ? `<p class="text-sm mt-2" style="color:var(--c-danger)">Reason: ${escape(j.rejection_reason)}</p>` : ""}
              <div class="card__meta mt-2">
                <span>💰 ${escape(j.payLabel)}</span>
                ${j.shift ? `<span>⏰ ${escape(j.shift)}</span>` : ""}
                ${j.deadline ? `<span>📅 ${jobExpired(j) ? "Deadline passed" : "Apply by"} ${escape(formatDeadline(j.deadline))}</span>` : ""}
              </div>
              <div class="flex gap-2 mt-4" style="flex-wrap: wrap;">
                ${j.moderation_status === "rejected"
                  ? `<button class="btn btn--primary btn--sm" data-edit-job="${escape(j.id)}">✏️ Edit job</button>
                     <button class="btn btn--soft btn--sm" data-resubmit-job="${escape(j.id)}">Resubmit for approval</button>`
                  : j.moderation_status === "pending"
                    ? `<button class="btn btn--primary btn--sm" data-edit-job="${escape(j.id)}">✏️ Edit job</button>`
                    : `<button class="btn btn--soft btn--sm" data-view-apps="${escape(j.id)}">View applicants</button>
                       <button class="btn btn--ghost btn--sm" data-export-csv="${escape(j.id)}" data-job-title="${escape(j.title)}">⬇ Export CSV</button>
                       <button class="btn btn--ghost btn--sm" data-edit-job="${escape(j.id)}">✏️ Edit job</button>
                       <button class="btn btn--ghost btn--sm" data-toggle-job="${escape(j.id)}">
                         ${j.is_active ? "Close Job" : "Reopen Job"}
                       </button>`}
                ${jobExpired(j) ? `<button class="btn btn--primary btn--sm" data-extend-job="${escape(j.id)}">📅 Extend deadline</button>` : ""}
                <button class="btn btn--ghost btn--sm" data-duplicate-job="${escape(j.id)}">Duplicate</button>
                <button class="btn btn--ghost btn--sm" data-del-job="${escape(j.id)}">Delete</button>
              </div>
            </div>`).join("")}
        </div>` : `<div class="empty"><div class="empty__icon">📢</div><h3>No jobs yet</h3><p>Post your first job to start receiving applications.</p></div>`}
    </div>
  </section>`;
}

function bind(jobs) {
  document.querySelector("[data-new-job]")?.addEventListener("click", () => openPostModal());
  document.querySelector("[data-edit-profile]")?.addEventListener("click", () => openEmployerProfile());
  document.querySelectorAll("[data-duplicate-job]").forEach(b =>
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.duplicateJob));
      if (job) openPostModal(job, true);
    }));
  document.querySelectorAll("[data-edit-job]").forEach(b =>
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.editJob));
      if (!job) return;
      if (job.moderation_status === "approved"
          && !confirm("Editing a published job sends it back for admin approval — students will not see it until it is approved again. Continue?")) return;
      openPostModal(job);
    }));
  document.querySelector("[data-retry-jobs]")?.addEventListener("click", () => {
    if (onDashboard()) window.dispatchEvent(new Event("hashchange")); // re-render dashboard
  });
  
  document.querySelectorAll("[data-del-job]").forEach(b => b.addEventListener("click", async () => {
    if (b.disabled) return;
    if (!confirm("Delete this job? This cannot be undone.")) return;
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Deleting…";
    try {
      await jobsVM.remove(Number(b.dataset.delJob));
      toast.success("Job deleted");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
  }));

  document.querySelectorAll("[data-toggle-job]").forEach(b => b.addEventListener("click", async () => {
    if (b.disabled) return; // double-click would toggle twice and cancel itself
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Updating…";
    try {
      await jobsVM.toggleStatus(Number(b.dataset.toggleJob));
      toast.success("Job status updated");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
  }));

  document.querySelectorAll("[data-resubmit-job]").forEach(b => b.addEventListener("click", async () => {
    if (b.disabled) return;
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Resubmitting…";
    try {
      await jobsVM.resubmit(Number(b.dataset.resubmitJob));
      toast.success("Job resubmitted — it will go live after admin approval.");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
  }));

  document.querySelectorAll("[data-extend-job]").forEach(b =>
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.extendJob));
      if (!job) return;
      if (job.moderation_status === "approved"
          && !confirm("Extending the deadline edits the job, which sends it back for admin approval — students will not see it until it is approved again. Continue?")) return;
      openPostModal(job); // deadline field is prefilled; pick a new date there
    }));
  document.querySelectorAll("[data-export-csv]").forEach(b =>
    b.addEventListener("click", () => exportApplicantsCsv(b, Number(b.dataset.exportCsv), b.dataset.jobTitle || "")));
  document.querySelectorAll("[data-view-apps]").forEach(b =>
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      b.disabled = true;
      try { await openApplicants(Number(b.dataset.viewApps), jobs); }
      finally { b.disabled = false; }
    })
  );
}

// ---------------------------------------------------------------------------
// Deadline + applicants CSV helpers
// ---------------------------------------------------------------------------

// is_expired is authoritative; fall back to comparing the deadline
// date (a job stays open through its deadline day).
function jobExpired(j) {
  if (typeof j?.is_expired === "boolean") return j.is_expired;
  const d = String(j?.deadline || "").slice(0, 10);
  return !!d && d < localDateStr(new Date());
}
function localDateStr(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
function formatDeadline(deadline) {
  const d = new Date(`${String(deadline).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? String(deadline)
    : d.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" });
}
// Interview instants are always shown in Pakistan time.
function formatInterviewPKT(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value || "");
  return `${d.toLocaleString("en-PK", {
    timeZone: "Asia/Karachi", weekday: "short", day: "numeric", month: "short",
    year: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  })} (PKT)`;
}

async function exportApplicantsCsv(btn, jobId, jobTitle) {
  if (btn.disabled) return; // double-submit guard
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Exporting…";
  try {
    const { blob, filename } = await employerVM.exportApplicantsCsv(jobId);
    const slug = String(jobTitle || "job").toLowerCase()
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "job";
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename || `${slug}-applicants.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast.success("Applicants CSV downloaded.");
  } catch (e) {
    toast.error(e.message || "Could not export applicants.");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}

// ---------------------------------------------------------------------------
// Post Job Modal with AI Drafting
// ---------------------------------------------------------------------------

function openPostModal(editJob = null, duplicate = false) {
  const isEdit = !!editJob && !duplicate;
  const clientRequestId = (crypto.randomUUID ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);
  const root = document.getElementById("modal-root");
  const categories = ["General","Cafe","Restaurant","Retail","Tutoring","Delivery","Office","Events"];
  if (editJob?.category && !categories.includes(editJob.category)) categories.unshift(editJob.category);
  const jobTypes = ["Part-time","Full-time","Internship","Gig"];
  if (editJob?.job_type && !jobTypes.includes(editJob.job_type)) jobTypes.unshift(editJob.job_type);
  const editSkills = Array.isArray(editJob?.required_skills) ? editJob.required_skills.join(", ") : "";
  // Optional application deadline: tomorrow .. +90 days, clearable,
  // prefilled on edit/duplicate (an expired job's old date stays
  // visible so Extend starts from it; native validation then forces
  // picking a future date or clearing it).
  const deadlineMin = localDateStr(new Date(Date.now() + 86400000));
  const deadlineMax = localDateStr(new Date(Date.now() + 90 * 86400000));
  const editDeadline = String(editJob?.deadline || "").slice(0, 10);
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal>
        <div class="modal__head">
          <h3 style="margin:0">${isEdit ? "Edit job" : duplicate ? "Duplicate job" : "Post a new job"}</h3>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <!-- AI DRAFT BUTTON BANNER -->
        <div style="background:rgba(99, 102, 241, 0.1);border:1px solid rgba(99, 102, 241, 0.2);color:var(--brand-700);padding:.75rem;border-radius:var(--radius-sm);font-size:.85rem;margin-bottom:1.25rem;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem;">
          <span><b>Short on time?</b> Just enter a title and let AI write the rest.</span>
          <button type="button" class="btn btn--primary btn--sm" id="ai-draft-btn">✨ AI Auto-Fill</button>
        </div>

        <form data-job-form>
          <div class="field">
            <label>Job Title <span style="color:var(--c-danger)">*</span></label>
            <input class="input" name="title" required maxlength="150" placeholder="e.g. Barista, Math Tutor" value="${escape(editJob?.title || "")}" />
          </div>
          
          <div class="grid grid--2" style="gap:.75rem">
            <div class="field"><label>City</label><input class="input" name="city" required maxlength="80" value="${escape(editJob?.city || session.user?.city || "")}" list="city-suggestions" />${cityDatalist()}<div class="text-xs text-muted mt-1">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div></div>
            <div class="field"><label>Category</label>
              <select class="select" name="category">
                ${categories.map(c => `<option ${editJob?.category === c ? "selected" : ""}>${escape(c)}</option>`).join("")}
              </select>
            </div>
            <div class="field"><label>Pay</label><input class="input" name="pay" maxlength="60" placeholder="Rs 300/hr" value="${escape(editJob?.pay || "")}" /></div>
            <div class="field"><label>Job type</label>
              <select class="select" name="job_type">${jobTypes.map(t => `<option ${editJob?.job_type === t ? "selected" : ""}>${escape(t)}</option>`).join("")}</select>
            </div>
            ${shiftPickerHTML(editJob?.shift || "")}
            <div class="field"><label>Address</label><input class="input" name="address" maxlength="200" value="${escape(editJob?.address || "")}" /></div>
            <div class="field"><label>Application deadline (optional)</label>
              <div class="flex gap-2" style="align-items:center">
                <input class="input" type="date" name="deadline" min="${deadlineMin}" max="${deadlineMax}" value="${escape(editDeadline)}" />
                <button type="button" class="btn btn--ghost btn--sm" data-clear-deadline>Clear</button>
              </div>
              <div class="text-xs text-muted mt-1">Applications close after this date. Leave empty for no deadline.</div>
            </div>
          </div>
          
          <div class="field"><label>Required skills (comma-separated)</label><input class="input" name="required_skills" placeholder="Communication, POS" value="${escape(editSkills)}" /></div>
          <div class="field"><label>Description</label><textarea class="textarea" name="description" required maxlength="10000">${escape(editJob?.description || "")}</textarea></div>
          ${isEdit ? `<p class="text-sm text-muted">Saving sends the job back for admin approval${editJob.moderation_status === "rejected" && editJob.rejection_reason ? ` (rejected: ${escape(editJob.rejection_reason)})` : ""}.</p>` : ""}
          
          <div class="flex gap-2" style="justify-content:flex-end">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary" data-post-job-btn>${isEdit ? "Save changes" : "Post job"}</button>
          </div>
        </form>
      </div>
    </div>`;

  let isPosting = false;
  let modalOpen = true; // AI draft arriving after close/submit must do nothing
  const modalEl = currentModalEl();
  const form = root.querySelector("[data-job-form]");
  // Bind before the dirty-check snapshot: the picker mirrors its
  // composed value into the hidden name="shift" input, and a legacy
  // "5-9 PM" prefills as canonical "Evening (5–9 PM)" without
  // counting as an employer edit.
  const shiftPicker = bindShiftPicker(form);
  const initialValues = {};
  form.querySelectorAll("input, textarea, select").forEach(el => {
    if (el.name) initialValues[el.name] = el.value;
  });
  const isDirty = () => [...form.querySelectorAll("input, textarea, select")]
    .some(el => el.name && el.value !== (initialValues[el.name] ?? ""));
  function requestClose() {
    if (isPosting) return; // ✕ / backdrop / Cancel blocked while posting
    if (isDirty() && !confirm(isEdit ? "Discard your job changes?" : "Discard this job draft?")) return;
    close();
  }
  root.querySelectorAll("button[data-close]").forEach(el => el.addEventListener("click", requestClose));
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target !== e.currentTarget) return;
    requestClose();
  });
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close(force = false) {
    if (isPosting && !force) return;
    modalOpen = false;
    if (isModalCurrent(modalEl)) root.innerHTML = ""; // only close THIS modal
  }

  root.querySelector("[data-clear-deadline]")?.addEventListener("click", () => {
    const el = form.querySelector('[name="deadline"]');
    if (el) { el.value = ""; el.focus(); }
  });

  const aiBtn = root.querySelector("#ai-draft-btn");

  // --- AI DRAFT LOGIC ---
  aiBtn.addEventListener("click", async () => {
    const title = form.querySelector('[name="title"]').value.trim();
    if (!title) {
      toast.info("Please enter a Job Title first so the AI knows what to write.");
      form.querySelector('[name="title"]').focus();
      return;
    }

    const originalText = aiBtn.textContent;
    aiBtn.disabled = true;
    aiBtn.textContent = "✨ Generating...";

    // Snapshot at click time: anything the employer types/selects while
    // the AI generates must never be overwritten when the draft arrives.
    const snap = {
      title: form.querySelector('[name="title"]').value,
      description: form.querySelector('[name="description"]').value,
      skills: form.querySelector('[name="required_skills"]').value,
      pay: form.querySelector('[name="pay"]').value,
      city: form.querySelector('[name="city"]').value,
      category: form.querySelector('[name="category"]').value,
      shift: shiftPicker.getValue(),
    };
    try {
      const fd = new FormData(form);
      const payload = {
        title: title,
        pay: fd.get("pay") || "",
        city: fd.get("city") || "",
        category: fd.get("category") || "General",
        job_type: fd.get("job_type") || "Part-time",
        shift: fd.get("shift") || "",
        address: fd.get("address") || ""
      };

      const draft = await jobsVM.draftJob(payload);
      if (!modalOpen || isPosting || !form.isConnected || !isModalCurrent(modalEl)) return; // closed/replaced/submitted meanwhile
      if (form.querySelector('[name="title"]').value !== snap.title) {
        toast.info("Title changed while generating — AI draft not applied. Run AI Auto-Fill again for the new title.");
        return;
      }

      // Populate the form, but never overwrite what the employer typed —
      // neither before the click (confirm first) nor during generation
      // (current value differs from the click-time snapshot: leave it).
      const descEl = form.querySelector('[name="description"]');
      const skillsEl = form.querySelector('[name="required_skills"]');
      const payEl = form.querySelector('[name="pay"]');
      const cityEl = form.querySelector('[name="city"]');
      const categoryEl = form.querySelector('[name="category"]');
      const descUntouched = descEl.value === snap.description;
      const skillsUntouched = skillsEl.value === snap.skills;
      const prefilled = (descUntouched && descEl.value.trim())
        || (skillsUntouched && skillsEl.value.trim());
      const overwrite = !prefilled
        || confirm("AI Auto-Fill will replace your description and skills. Continue?");
      if (!overwrite) { toast.info("AI draft not applied."); return; }
      if (descUntouched && (overwrite || !descEl.value.trim())) descEl.value = draft.description || "";
      if (skillsUntouched && (overwrite || !skillsEl.value.trim())) skillsEl.value = (Array.isArray(draft.required_skills) ? draft.required_skills : []).join(", ");

      if (draft.category && categoryEl.value === snap.category
          && (overwrite || categoryEl.value === "General")) categoryEl.value = draft.category;
      if (draft.pay && payEl.value === snap.pay && !snap.pay.trim()) payEl.value = draft.pay;
      // Backend falls back to the employer's profile city for the draft;
      // show it in the field so the description never names a hidden city.
      if (draft.city && cityEl.value === snap.city && !snap.city.trim()) cityEl.value = draft.city;
      // Draft shift is the employer's own shift normalized server-side;
      // apply it to the picker only if they didn't touch the picker
      // while generating (same no-overwrite rule as the other fields).
      if (draft.shift && shiftPicker.getValue() === snap.shift
          && draft.shift !== snap.shift) shiftPicker.setValue(draft.shift);

      toast.success("AI has drafted the job details! Review, then submit for admin approval.");
    } catch (err) {
      if (modalOpen && form.isConnected) toast.error(err.message || "Failed to generate AI draft.");
    } finally {
      if (modalOpen && form.isConnected) {
        if (!isPosting) aiBtn.disabled = false;
        aiBtn.textContent = originalText;
      }
    }
  });

  // --- SAVE JOB (double-click safe: one click = one job) ---
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isPosting) return;          // ignore double click / double Enter
    const cityInput = form.querySelector('[name="city"]');
    cityInput.value = cityInput.value.trim();
    if (!cityInput.value) { toast.error("Please enter the job city."); cityInput.focus(); return; }
    const shiftError = shiftPicker.validate();
    if (shiftError) { toast.error(shiftError); shiftPicker.focusFirst(); return; }
    isPosting = true;

    const submitBtn = form.querySelector("[data-post-job-btn]");
    const closeBtns = root.querySelectorAll("button[data-close]");
    submitBtn.disabled = true;
    submitBtn.textContent = isEdit ? "Saving…" : "Posting…";
    closeBtns.forEach(x => { x.disabled = true; });
    if (aiBtn) aiBtn.disabled = true;

    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd);
    payload.shift = shiftPicker.getValue(); // canonical picker string
    payload.required_skills = (payload.required_skills || "").split(",").map(s => s.trim()).filter(Boolean);
    payload.deadline = payload.deadline ? String(payload.deadline).slice(0, 10) : null;
    if (!isEdit) payload.client_request_id = clientRequestId; // same id on retry of this modal

    try {
      if (isEdit) {
        await jobsVM.update(editJob.id, payload); // PATCH /api/jobs/{id}
        toast.success("Job updated — it will go live after admin approval.");
      } else {
        await jobsVM.create(payload);
        toast.success("Job submitted! It will go live after admin approval.");
      }
      isPosting = false;
      if (isModalCurrent(modalEl)) close(true); // only close if same modal still open
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      isPosting = false;            // allow retry only after a real failure
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        submitBtn.disabled = false;
        submitBtn.textContent = isEdit ? "Save changes" : "Post job";
        closeBtns.forEach(x => { x.disabled = false; });
        if (aiBtn) aiBtn.disabled = false;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Employer profile (name/company/city/phone/bio + change password)
// ---------------------------------------------------------------------------

function openEmployerProfile() {
  const u = session.user;
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal>
        <div class="modal__head">
          <h3 style="margin:0">Edit profile</h3>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        ${avatarSectionHTML()}
        <form data-employer-profile-form>
          <div class="field"><label>Your name</label><input class="input" name="full_name" maxlength="120" value="${escape(u.full_name)}" /></div>
          <div class="field"><label>Company / business name</label><input class="input" name="company_name" maxlength="120" value="${escape(u.company_name || "")}" /></div>
          <div class="field"><label>City</label><input class="input" name="city" required maxlength="80" value="${escape(u.city || "")}" list="city-suggestions" />${cityDatalist()}</div>
          <div class="field"><label>Phone</label><input class="input" name="phone" maxlength="30" value="${escape(u.phone || "")}" /></div>
          <div class="field"><label>About your business</label><textarea class="textarea" name="bio" maxlength="2000">${escape(u.bio || "")}</textarea></div>
          ${u.verification_status === "verified" ? `<p class="text-sm" style="color:var(--accent-600)">⚠ Changing your name or company name removes your verified badge — you will need to submit verification again.</p>` : ""}
          <div class="flex gap-2" style="justify-content:flex-end;margin-top:1rem">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary" data-save-employer-profile>Save changes</button>
          </div>
        </form>
        ${changePasswordHTML()}
        ${emailChangeHTML()}
        ${emailPrefsHTML()}
        ${dangerZoneHTML()}
      </div>
    </div>`;
  const modalEl = currentModalEl();
  bindAvatarSection(root);
  bindChangePassword(root);
  bindEmailChange(root);
  bindEmailPrefs(root);
  bindDangerZone(root);
  let saving = false;
  const close = () => { if (!saving && isModalCurrent(modalEl)) root.innerHTML = ""; };
  root.querySelectorAll("[data-close]").forEach(el =>
    el.addEventListener("click", (e) => {
      if (e.target !== e.currentTarget && el.classList.contains("modal-backdrop")) return;
      close();
    }));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  root.querySelector("[data-employer-profile-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (saving) return;
    const fd = new FormData(e.target);
    const city = String(fd.get("city") || "").trim();
    if (!city) { toast.error("Please enter your city."); return; }
    saving = true;
    const btn = root.querySelector("[data-save-employer-profile]");
    btn.disabled = true; btn.textContent = "Saving…";
    try {
      await authVM.updateProfile({
        full_name: fd.get("full_name"), company_name: fd.get("company_name"),
        city, phone: fd.get("phone"), bio: fd.get("bio"),
      });
      saving = false;
      close();
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      saving = false;
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        btn.disabled = false; btn.textContent = "Save changes";
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Applicants & Profile Modals
// ---------------------------------------------------------------------------

let applicantsSeq = 0;
async function openApplicants(jobId, jobs) {
  const seq = ++applicantsSeq; // only the latest click's modal may win
  const job = jobs.find(j => j.id === jobId);
  let apps;
  try {
    apps = await employerVM.applicants(jobId);
  } catch (e) {
    if (seq === applicantsSeq) toast.error(e.message || "Could not load applicants");
    return;
  }
  if (seq !== applicantsSeq) return; // a newer applicants request superseded this one
  if (!onDashboard()) return; // navigated away while loading: no modal popup
  if (anyModalOpen()) { // another dialog (e.g. Post-a-job draft) opened meanwhile: never overwrite it
    toast.info("Applicants are ready — close the current dialog and tap View applicants again.");
    return;
  }
  const root = document.getElementById("modal-root");

  currentApplicants = apps;

  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,820px)">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">Applicants (${apps.filter(a => a.status !== "withdrawn").length})</h3>
            <div class="text-muted text-sm">${escape(job?.title || "")}</div>
          </div>
          <div class="flex gap-2" style="flex-wrap:wrap">
            <button class="btn btn--ghost btn--sm" data-export-csv-modal>⬇ Export CSV</button>
            <button class="btn btn--primary btn--sm" data-auto-shortlist="${escape(jobId)}">✨ Auto-Shortlist Top 10</button>
            <button class="btn btn--icon btn--ghost" data-close>✕</button>
          </div>
        </div>

        ${apps.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Applicant</th>
                  <th>Match</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${apps.map(a => `
                  <tr>
                    <td>
                      <div style="display:flex;align-items:center;gap:.5rem">${avatarHtml({id:a.student_id,has_avatar:a.student_has_avatar,name:a.student_name},{size:32})}<div style="font-weight:600;color:var(--c-text)">${escape(a.student_name || `Student #${a.student_id}`)} ${verificationBadge(a.student_verification_status, "student")}</div></div>
                      <div class="text-xs text-muted" style="margin-top:.15rem">
                        ${a.student_city ? `📍 ${escape(a.student_city)}` : ""}
                        ${a.student_experience ? ` · ⏰ ${escape(a.student_experience)}` : ""}
                      </div>
                      ${a.interview_at ? `<div class="text-xs mt-1" style="color:var(--brand-700,#0f766e);font-weight:600">📅 Interview: ${escape(formatInterviewPKT(a.interview_at))}${a.interview_note ? `<div class="text-muted" style="font-weight:400;white-space:pre-wrap;word-break:break-word">${escape(a.interview_note)}</div>` : ""}</div>` : ""}
                    </td>
                    <td><span class="badge badge--brand">${escape(a.match_score)}%</span></td>
                    <td>
                      ${a.status === "withdrawn"
                        ? `<span class="badge badge--slate">withdrawn</span>`
                        : `<select class="select" data-status="${escape(a.id)}" style="padding:.35rem .5rem;font-size:.8rem">
                        ${["pending","shortlisted","rejected","hired"].map(s => `<option ${s === a.status ? "selected" : ""}>${s}</option>`).join("")}
                      </select>`}
                    </td>
                    <td>
                      ${a.status === "withdrawn"
                        ? `<span class="text-xs text-muted">Withdrawn by student</span>`
                        : `<div class="flex gap-2" style="flex-wrap:wrap">
                        <button class="btn btn--soft btn--sm" data-view-profile="${escape(a.id)}">Profile</button>
                        <button class="btn btn--ghost btn--sm" data-chat="${escape(a.id)}" data-name="${escape(a.student_name)}" data-job="${escape(job?.title || "")}">Message</button>
                        <span class="flex gap-2" style="flex-wrap:wrap" data-interview-actions="${escape(a.id)}">${interviewButtonsHTML(a)}</span>
                      </div>`}
                    </td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>` : `<div class="empty"><p>No applications yet.</p></div>`}
      </div>
    </div>`;

  const modalEl = currentModalEl();
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() {
    applicantsSeq++;
    if (isModalCurrent(modalEl)) root.innerHTML = "";
    clearApplicantsCache();
  }

  root.querySelector("[data-export-csv-modal]")?.addEventListener("click", (e) =>
    exportApplicantsCsv(e.currentTarget, jobId, job?.title || ""));

  const bindInterviewButtons = () => {
    root.querySelectorAll("[data-interview-schedule]").forEach(b => {
      if (b.dataset.bound === "1") return;
      b.dataset.bound = "1";
      b.addEventListener("click", () => {
        const a = currentApplicants.find(x => x.id === Number(b.dataset.interviewSchedule));
        if (a) openInterviewModal(a, jobId, jobs);
      });
    });
    root.querySelectorAll("[data-interview-cancel]").forEach(b => {
      if (b.dataset.bound === "1") return;
      b.dataset.bound = "1";
      b.addEventListener("click", async () => {
        if (b.disabled) return;
        const a = currentApplicants.find(x => x.id === Number(b.dataset.interviewCancel));
        if (!confirm(`Cancel the interview with ${a?.student_name || "this applicant"}? They will be notified.`)) return;
        b.disabled = true;
        const original = b.textContent;
        b.textContent = "Cancelling…";
        try {
          await employerVM.cancelInterview(Number(b.dataset.interviewCancel));
          toast.success("Interview cancelled.");
          if (isModalCurrent(modalEl)) { close(); openApplicants(jobId, jobs); }
        } catch (err) {
          toast.error(err.message || "Could not cancel the interview.");
          if (isModalCurrent(modalEl)) { b.disabled = false; b.textContent = original; }
        }
      });
    });
  };
  bindInterviewButtons();

  root.querySelector("[data-auto-shortlist]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "✨ Shortlisting…";

    try {
      const res = await employerVM.autoShortlist(jobId);
      toast.success(res?.message || `${res?.shortlisted ?? 0} new applicant(s) shortlisted.`);
      // Reopen refreshed list ONLY if this applicants modal is still open.
      if (isModalCurrent(modalEl)) { close(); openApplicants(jobId, jobs); }
    } catch (err) {
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        btn.disabled = false;
        btn.textContent = originalText;
      }
    }
  });

  root.querySelectorAll("[data-status]").forEach(sel => {
    sel.dataset.prevValue = sel.value;
    sel.addEventListener("change", async () => {
      if (sel.disabled) return;
      const prev = sel.dataset.prevValue;
      const next = sel.value;
      sel.disabled = true;
      try {
        await employerVM.setStatus(Number(sel.dataset.status), next);
        sel.dataset.prevValue = next;
        const cached = currentApplicants.find(x => x.id === Number(sel.dataset.status));
        if (cached) {
          cached.status = next;
          const holder = root.querySelector(`[data-interview-actions="${cached.id}"]`);
          if (holder) { holder.innerHTML = interviewButtonsHTML(cached); bindInterviewButtons(); }
        }
        toast.success("Status updated");
      } catch (e) {
        sel.value = prev; // UI must not lie about the saved status
        toast.error(e.message);
      } finally { sel.disabled = false; }
    });
  });

  root.querySelectorAll("[data-view-profile]").forEach(b => {
    b.addEventListener("click", () => {
      const a = currentApplicants.find(x => x.id === Number(b.dataset.viewProfile));
      if (a) openProfileModal(a);
    });
  });

  root.querySelectorAll("[data-chat]").forEach(b => {
    b.addEventListener("click", () => {
      const appId = Number(b.dataset.chat);
      const name = b.dataset.name;
      const job = b.dataset.job;
      close();
      openChatModal(appId, name, job);
    });
  });
}

// Schedule is offered for pending/shortlisted applicants; once an
// interview is set, reschedule/cancel stay available until withdrawn.
function interviewButtonsHTML(a) {
  if (a.status === "withdrawn") return "";
  if (a.interview_at) {
    return `<button class="btn btn--soft btn--sm" data-interview-schedule="${escape(a.id)}">📅 Reschedule interview</button>
            <button class="btn btn--ghost btn--sm" data-interview-cancel="${escape(a.id)}">Cancel interview</button>`;
  }
  if (a.status === "pending" || a.status === "shortlisted") {
    return `<button class="btn btn--soft btn--sm" data-interview-schedule="${escape(a.id)}">📅 Schedule interview</button>`;
  }
  return "";
}

// Local datetime-local value (browser timezone) for an ISO instant.
function toDatetimeLocalValue(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openInterviewModal(a, jobId, jobs) {
  applicantsSeq++; // the applicants list behind this modal is stale now
  const root = document.getElementById("modal-root");
  const rescheduling = !!a.interview_at;
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,520px)">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">${rescheduling ? "Reschedule interview" : "Schedule interview"}</h3>
            <div class="text-muted text-sm">${escape(a.student_name || `Student #${a.student_id}`)}</div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        ${rescheduling ? `<p class="text-sm">Current: <b>${escape(formatInterviewPKT(a.interview_at))}</b></p>` : ""}
        <form data-interview-form>
          <div class="field"><label>Date &amp; time <span style="color:var(--c-danger)">*</span></label>
            <input class="input" type="datetime-local" name="interview_at" required
              min="${escape(toDatetimeLocalValue())}"
              value="${escape(rescheduling ? toDatetimeLocalValue(a.interview_at) : "")}" />
            <div class="text-xs text-muted mt-1">Shown to the student in Pakistan time (PKT).</div>
          </div>
          <div class="field"><label>Note / location</label>
            <textarea class="textarea" name="interview_note" maxlength="500" rows="3"
              placeholder="e.g. Office address, or a video-call link">${escape(a.interview_note || "")}</textarea>
          </div>
          <div class="flex gap-2" style="justify-content:flex-end;flex-wrap:wrap">
            <button type="button" class="btn btn--ghost" data-close>Back to applicants</button>
            <button type="submit" class="btn btn--primary" data-interview-submit>${rescheduling ? "Save new time" : "Schedule interview"}</button>
          </div>
        </form>
      </div>
    </div>`;

  const modalEl = currentModalEl();
  let submitting = false;
  const backToApplicants = () => {
    if (submitting || !isModalCurrent(modalEl)) return;
    root.innerHTML = "";
    openApplicants(jobId, jobs); // refetch: interview state is fresh
  };
  root.querySelectorAll("button[data-close]").forEach(el =>
    el.addEventListener("click", backToApplicants));
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) backToApplicants(); // Escape lands here too
  });
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());

  root.querySelector("[data-interview-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (submitting) return; // double-submit guard
    const fd = new FormData(e.target);
    const when = new Date(String(fd.get("interview_at") || ""));
    if (Number.isNaN(when.getTime())) { toast.error("Pick an interview date and time."); return; }
    if (when.getTime() <= Date.now()) { toast.error("Interview time must be in the future."); return; }
    const note = String(fd.get("interview_note") || "").trim();
    submitting = true;
    const submitBtn = root.querySelector("[data-interview-submit]");
    const closeBtns = root.querySelectorAll("button[data-close]");
    submitBtn.disabled = true;
    submitBtn.textContent = "Saving…";
    closeBtns.forEach(x => { x.disabled = true; });
    try {
      await employerVM.scheduleInterview(a.id, when.toISOString(), note);
      toast.success(rescheduling ? "Interview rescheduled — student notified."
                                 : "Interview scheduled — student notified.");
      submitting = false;
      backToApplicants();
    } catch (err) {
      submitting = false;
      if (isModalCurrent(modalEl)) {
        toast.error(err.message || "Could not schedule the interview.");
        submitBtn.disabled = false;
        submitBtn.textContent = rescheduling ? "Save new time" : "Schedule interview";
        closeBtns.forEach(x => { x.disabled = false; });
      }
    }
  });
}

function openProfileModal(a) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,640px)">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">${escape(a.student_name || `Student #${a.student_id}`)}</h3>
            <div class="text-muted text-sm">
              Applied ${new Date(a.created_at).toLocaleDateString()} · Match ${escape(a.match_score)}%
            </div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <div class="grid grid--2" style="gap:.75rem">
          <div class="card" style="padding:1rem">
            <div class="stat__label">Email</div>
            <div style="margin-top:.25rem;font-size:.92rem;word-break:break-all">
              ${a.student_email ? `<a href="mailto:${escape(encodeURIComponent(a.student_email))}" style="color:var(--brand-600)">${escape(a.student_email)}</a>` : "—"}
            </div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">Phone</div>
            <div style="margin-top:.25rem;font-size:.92rem">
              ${a.student_phone ? `<a href="tel:${escape(encodeURIComponent(a.student_phone))}" style="color:var(--brand-600)">${escape(a.student_phone)}</a>` : "—"}
            </div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">City</div>
            <div style="margin-top:.25rem;font-size:.92rem">${escape(a.student_city || "—")}</div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">Experience</div>
            <div style="margin-top:.25rem;font-size:.92rem">${escape(a.student_experience || "—")}</div>
          </div>
        </div>

        <div class="card mt-4" style="padding:1rem">
          <div class="stat__label">Latest Education</div>
          <div style="margin-top:.25rem;font-size:.92rem">${escape(a.student_education || "—")}</div>
        </div>

        ${Array.isArray(a.student_skills) && a.student_skills.length ? `
          <h4 class="mt-6 mb-2" style="font-size:.95rem">Skills</h4>
          <div class="chip-list">
            ${a.student_skills.map(s => `<span class="chip">${escape(s)}</span>`).join("")}
          </div>
        ` : ""}

        ${a.student_bio ? `
          <h4 class="mt-6 mb-2" style="font-size:.95rem">About</h4>
          <p style="font-size:.9rem;white-space:pre-wrap;margin:0">${escape(a.student_bio)}</p>
        ` : ""}

        ${a.cover_note ? `
          <h4 class="mt-6 mb-2" style="font-size:.95rem">Cover note</h4>
          <div style="background:var(--c-bg-soft);border:1px solid var(--c-border);border-radius:var(--radius-md);padding:.85rem;font-size:.9rem;white-space:pre-wrap;color:var(--c-text-soft)">${escape(a.cover_note)}</div>
        ` : ""}

        <h4 class="mt-6 mb-2" style="font-size:.95rem">Resume / CV</h4>
        ${a.student_has_resume
          ? `<div class="flex gap-2" style="flex-wrap:wrap">
               <button type="button" class="btn btn--primary" data-open-resume="${escape(a.id)}" style="display:inline-flex">📄 Open Resume</button>
               <button type="button" class="btn btn--ghost" data-download-resume="${escape(a.id)}" style="display:inline-flex">⬇ Download CV</button>
             </div>`
          : `<div class="empty" style="padding:1.25rem"><p style="margin:0;font-size:.9rem">This applicant hasn't uploaded a resume yet.</p></div>`}

        <div class="flex gap-2 mt-6" style="justify-content:flex-end">
          <button class="btn btn--ghost" data-close>Close</button>
        </div>
      </div>
    </div>`;

  const modalEl = currentModalEl();
  const stillOpen = () => isModalCurrent(modalEl);
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() { if (stillOpen()) root.innerHTML = ""; clearApplicantsCache(); }

  // Resume opens through the guarded backend endpoint (employer must own
  // the job this student applied to). No storage link is ever shown.
  async function fetchResume(btn) {
    // Disable Open AND Download during the fetch: double-clicking both
    // must not fire two fetches / a tab plus a download.
    const btns = [root.querySelector("[data-open-resume]"),
                  root.querySelector("[data-download-resume]")].filter(Boolean);
    btns.forEach(x => { x.disabled = true; });
    try {
      return await api.blob(`/api/applications/${btn.dataset.openResume || btn.dataset.downloadResume}/resume`);
    } finally {
      btns.forEach(x => { x.disabled = false; });
    }
  }
  function downloadBlob(blob) {
    const isDocx = (blob.type || "").includes("wordprocessingml");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = isDocx ? "resume.docx" : "resume.pdf";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const resumeBtn = root.querySelector("[data-open-resume]");
  if (resumeBtn) {
    resumeBtn.addEventListener("click", async () => {
      const win = window.open("", "_blank");
      try {
        const blob = await fetchResume(resumeBtn);
        if (!stillOpen()) { if (win) win.close(); return; } // closed during fetch: cancel open/download
        if ((blob.type || "").includes("wordprocessingml")) {
          // Browsers cannot preview DOCX — download it instead of feeding
          // it to the PDF viewer (which fails to load).
          if (win) win.close();
          downloadBlob(blob);
          toast.success("CV is a Word file — downloaded instead");
          return;
        }
        const pdfBlob = blob.type === "application/pdf"
          ? blob : new Blob([blob], { type: "application/pdf" });
        const url = URL.createObjectURL(pdfBlob);
        if (win && !win.closed) {
          win.location.href = url;
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } else if (window.open(url, "_blank")) {
          setTimeout(() => URL.revokeObjectURL(url), 60000);
        } else {
          URL.revokeObjectURL(url);
          toast.error("Popup blocked — please allow popups for this site, or use Download CV instead.");
        }
      } catch (err) {
        if (win) win.close();
        if (stillOpen()) toast.error(err.message || "Could not open the resume");
      }
    });
  }
  const downloadBtn = root.querySelector("[data-download-resume]");
  if (downloadBtn) {
    downloadBtn.addEventListener("click", async () => {
      try {
        const blob = await fetchResume(downloadBtn);
        if (!stillOpen()) return; // closed during fetch: cancel download
        downloadBlob(blob);
      } catch (err) {
        if (stillOpen()) toast.error(err.message || "Could not download the resume");
      }
    });
  }
}

function redirectLogin() {
  setTimeout(() => { window.location.hash = "#/login"; }, 0);
  return `<div class="container section"><p>Redirecting…</p></div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
