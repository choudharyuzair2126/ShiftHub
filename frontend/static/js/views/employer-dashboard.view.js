import { cityDatalist } from "../core/cities.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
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
import { avatarSectionHTML, bindAvatarSection, emailChangeHTML, bindEmailChange, emailPrefsHTML, bindEmailPrefs, dangerZoneHTML, bindDangerZone, securitySectionHTML, bindSecuritySection } from "./account-sections.view.js";
import { formatDate, formatInterviewPKT, matchScoreLabel, todayPKT, addDaysDateStr, mailtoHref, telHref, safeLinkHtml } from "../core/format.js";
import { shiftPickerHTML, bindShiftPicker } from "./shift-picker.view.js";

// Mirror of backend.pay normalize_pay_value for blur display only;
// the server re-normalizes and is the authority on validity.
function normalizePayInput(raw) {
  const text = String(raw || "").trim().replace(/\s+/g, " ");
  if (!text) return "";
  if (/^negotiable$/i.test(text)) return "Negotiable";
  const m = text.match(/^(?:(?:give\s+)?(?:salary|pay|tankhwah|tankha|wages?)\s*(?:is|:|=)?\s*)?(?:rs\.?|pkr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|lakh|lac|hazar|thousand)?(?:\s*-\s*(?:rs\.?|pkr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|lakh|lac|hazar|thousand)?)?(?:\s*(?:\/\s*(hr|hour|day|week|month)|per\s+(hour|day|week|month)|(hourly|daily|weekly|monthly)))?$/i);
  if (!m) return "";
  const mult = { k: 1e3, thousand: 1e3, hazar: 1e3, lakh: 1e5, lac: 1e5 };
  const amounts = [[m[1], m[2]], ...(m[3] ? [[m[3], m[4]]] : [])]
    .map(([n, x]) => parseFloat(n.replace(/,/g, "")) * (x ? mult[x.toLowerCase()] : 1));
  if (amounts.length === 2 && !m[2] && m[4] && amounts[0] < 1000)
    amounts[0] *= mult[m[4].toLowerCase()];
  const unitWord = (m[5] || m[6] || m[7] || "").toLowerCase();
  const unit = { hr: "/hr", hour: "/hr", hourly: "/hr", day: "/day", daily: "/day",
    week: "/week", weekly: "/week", month: "/month", monthly: "/month" }[unitWord]
    || (/\b(salary|tankhwah|tankha|k|lakh|lac|hazar|thousand)\b/i.test(text)
      ? "/month" : amounts[0] < 2000 ? "/hr" : "/month");
  return `Rs ${amounts.map(a => Math.round(a)).join("-")}${unit}`;
}

let currentApplicants = []; // module-scoped: applicant PII never goes on window
export function clearApplicantsCache() {
  currentApplicants = [];
  applicantsSeq++; // in-flight applicants fetch must not pop a modal after logout/navigation
}
window.addEventListener("hashchange", clearApplicantsCache);
window.addEventListener("sh-session-expired", clearApplicantsCache);

let dashboardSeq = 0;
const POSTINGS_PAGE_SIZE = 20;
let postingsState = { jobs: [], offset: 0, hasMore: false, total: null, loadingMore: false };
const onDashboard = () => (window.location.hash.replace(/^#/, "").split("?")[0]) === "/dashboard";

export async function employerDashboardView(ctx) {
  if (!session.user) return redirectLogin();
  const seq = ++dashboardSeq;
  let jobs = [];
  let loadError = "";
  try {
    const page = await jobsVM.mine(POSTINGS_PAGE_SIZE, 0);
    jobs = page.jobs;
    if (seq === dashboardSeq) {
      postingsState = { jobs: [...jobs], offset: jobs.length, hasMore: page.hasMore,
                        total: page.total, loadingMore: false };
    }
  } catch (e) {
    if (seq === dashboardSeq) loadError = e.message || "Could not load your jobs.";
  }

  setTimeout(() => {
    if (seq !== dashboardSeq || !onDashboard()) return; // navigated away meanwhile
    bind(jobs);
    bindVerificationCard();
    if (ctx && ctx.params && ctx.params.chat) {
      const appId = Number(ctx.params.chat);
      ctx.params.chat = null;
      window.history.replaceState(null, null, window.location.pathname + "#/dashboard");
      if (Number.isInteger(appId) && appId > 0 && !anyModalOpen()) openChatModal(appId);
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
          <a href="#/messages" class="btn btn--ghost">Messages</a>
          <button class="btn btn--primary" data-new-job>+ Post a job</button>
        </div>
      </div>

      ${verificationCardHTML()}
      ${loadError ? `<div class="empty"><div class="empty__icon">⚠️</div><h3>Could not load your jobs</h3><p>${escape(loadError)}</p><button class="btn btn--primary mt-4" data-retry-jobs>Try again</button></div>` : jobs.length ? `
        <p class="text-muted text-sm mb-4" data-postings-count>${postingsCountLabel()}</p>
        <div class="grid grid--2" data-postings-grid>
          ${jobs.map(postingCardHTML).join("")}
        </div>
        ${postingsState.hasMore ? `<div class="text-center mt-6"><button class="btn btn--ghost" data-postings-load-more>Load more postings</button></div>` : ""}`
        : `<div class="empty"><div class="empty__icon">📢</div><h3>No jobs yet</h3><p>Post your first job to start receiving applications.</p></div>`}
    </div>
  </section>`;
}


function postingsCountLabel() {
  return postingsState.total != null
    ? `Showing ${postingsState.jobs.length} of ${postingsState.total} postings`
    : `Showing ${postingsState.jobs.length} posting${postingsState.jobs.length === 1 ? "" : "s"}${postingsState.hasMore ? "+" : ""}`;
}
function postingCardHTML(j) {
  const applicants = j.applicant_count ?? j.applications_count ?? j.applicants_count;
  const views = j.view_count ?? j.views ?? j.views_count;
  return `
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
        ${applicants != null ? `<span>👥 ${escape(applicants)} applicant${Number(applicants) === 1 ? "" : "s"}</span>` : ""}
        ${views != null ? `<span>👁 ${escape(views)} view${Number(views) === 1 ? "" : "s"}</span>` : ""}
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
    </div>`;
}

function bind(jobs) {
  const once = (el, fn) => {
    if (!el || el.dataset.bound === "1") return;
    el.dataset.bound = "1";
    el.addEventListener("click", fn);
  };
  once(document.querySelector("[data-new-job]"), () => openPostModal());
  once(document.querySelector("[data-edit-profile]"), () => openEmployerProfile());
  once(document.querySelector("[data-postings-load-more]"), async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled || postingsState.loadingMore || !postingsState.hasMore) return;
    const stateAtStart = postingsState;
    const cap = captureSession();
    postingsState.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    const requestedOffset = postingsState.offset;
    try {
      const page = await jobsVM.mine(POSTINGS_PAGE_SIZE, requestedOffset);
      if (!onDashboard() || !btn.isConnected || postingsState !== stateAtStart
          || !isSessionCurrent(cap)) return;
      const seen = new Set(postingsState.jobs.map(j => String(j.id)));
      const fresh = page.jobs.filter(j => !seen.has(String(j.id)));
      postingsState.jobs = [...postingsState.jobs, ...fresh];
      postingsState.offset = requestedOffset + page.jobs.length;
      postingsState.total = page.total ?? postingsState.total;
      postingsState.hasMore = page.hasMore && fresh.length > 0;
      document.querySelector("[data-postings-grid]")
        ?.insertAdjacentHTML("beforeend", fresh.map(postingCardHTML).join(""));
      const count = document.querySelector("[data-postings-count]");
      if (count) count.textContent = postingsCountLabel();
      bind(postingsState.jobs);
      if (!postingsState.hasMore) btn.remove();
      else { btn.disabled = false; btn.textContent = "Load more postings"; }
    } catch (err) {
      if (onDashboard() && isSessionCurrent(cap)) toast.error(err.message || "Could not load more postings.");
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more postings"; }
    } finally { if (postingsState === stateAtStart) postingsState.loadingMore = false; }
  });
  document.querySelectorAll("[data-duplicate-job]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.duplicateJob));
      if (job) openPostModal(job, true);
    });
  });
  document.querySelectorAll("[data-edit-job]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.editJob));
      if (!job) return;
      if (job.moderation_status === "approved"
          && !confirm("Editing a published job sends it back for admin approval — students will not see it until it is approved again. Continue?")) return;
      openPostModal(job);
    });
  });
  document.querySelector("[data-retry-jobs]")?.addEventListener("click", () => {
    if (onDashboard()) window.dispatchEvent(new Event("hashchange")); // re-render dashboard
  });
  
  document.querySelectorAll("[data-del-job]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", async () => {
    if (b.disabled) return;
    if (!confirm("Delete this job? This cannot be undone.")) return;
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Deleting…";
    const cap = captureSession();
    try {
      await jobsVM.remove(Number(b.dataset.delJob));
      if (!isSessionCurrent(cap)) return;
      toast.success("Job deleted");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
    });
  });

  document.querySelectorAll("[data-toggle-job]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", async () => {
    if (b.disabled) return; // double-click would toggle twice and cancel itself
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Updating…";
    const cap = captureSession();
    try {
      await jobsVM.toggleStatus(Number(b.dataset.toggleJob));
      if (!isSessionCurrent(cap)) return;
      toast.success("Job status updated");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
    });
  });

  document.querySelectorAll("[data-resubmit-job]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", async () => {
    if (b.disabled) return;
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Resubmitting…";
    const cap = captureSession();
    try {
      await jobsVM.resubmit(Number(b.dataset.resubmitJob));
      if (!isSessionCurrent(cap)) return;
      toast.success("Job resubmitted — it will go live after admin approval.");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      if (!isSessionCurrent(cap)) return;
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
    });
  });

  document.querySelectorAll("[data-extend-job]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.extendJob));
      if (!job) return;
      if (job.moderation_status === "approved"
          && !confirm("Extending the deadline edits the job, which sends it back for admin approval — students will not see it until it is approved again. Continue?")) return;
      openPostModal(job); // deadline field is prefilled; pick a new date there
    });
  });
  document.querySelectorAll("[data-export-csv]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", () => exportApplicantsCsv(b, Number(b.dataset.exportCsv), b.dataset.jobTitle || ""));
  });
  document.querySelectorAll("[data-view-apps]").forEach(b => {
    if (b.dataset.bound === "1") return; b.dataset.bound = "1";
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      b.disabled = true;
      try { await openApplicants(Number(b.dataset.viewApps), jobs); }
      finally { b.disabled = false; }
    });
  });
}

// ---------------------------------------------------------------------------
// Deadline + applicants CSV helpers
// ---------------------------------------------------------------------------

// is_expired is authoritative; fall back to comparing the deadline
// date (a job stays open through its deadline day).
function jobExpired(j) {
  if (typeof j?.is_expired === "boolean") return j.is_expired;
  const d = String(j?.deadline || "").slice(0, 10);
  return !!d && d < todayPKT();
}
function formatDeadline(deadline) {
  const d = new Date(`${String(deadline).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? "—"
    : d.toLocaleDateString("en-PK", { day: "numeric", month: "short", year: "numeric" });
}

async function exportApplicantsCsv(btn, jobId, jobTitle) {
  if (btn.disabled) return; // double-submit guard
  const cap = captureSession();
  const modalEl = btn.closest(".modal-backdrop");
  const stillOpen = () => isSessionCurrent(cap)
    && (!modalEl || modalEl.isConnected)
    && (modalEl ? isModalCurrent(modalEl) : onDashboard());
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Exporting…";
  try {
    const { blob, filename } = await employerVM.exportApplicantsCsv(jobId);
    if (!stillOpen()) return; // logged out / modal closed: no download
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
    // 401/suspended already went through the api layer's
    // session-expired / limited-access flow: no raw second toast.
    const authHandled = e.status === 401
      || (e.status === 403 && /suspended/i.test(e.message || ""));
    if (!authHandled && isSessionCurrent(cap)) {
      toast.error(e.message || "Could not export applicants.");
    }
  } finally {
    if (btn.isConnected) { btn.disabled = false; btn.textContent = original; }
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
  // Optional application deadline: today (PKT) .. +90 days, clearable,
  // prefilled on edit/duplicate. An already-expired deadline is NOT
  // prefilled (it would block saving any other edit): the field
  // starts empty with a note, so the employer picks a new future
  // date or leaves it clear.
  const deadlineMin = todayPKT();
  const deadlineMax = addDaysDateStr(deadlineMin, 90);
  const rawEditDeadline = String(editJob?.deadline || "").slice(0, 10);
  const editDeadlineExpired = !!rawEditDeadline && rawEditDeadline < deadlineMin;
  const editDeadline = editDeadlineExpired ? "" : rawEditDeadline;
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal>
        <div class="modal__head">
          <h3 style="margin:0">${isEdit ? "Edit job" : duplicate ? "Duplicate job" : "Post a new job"}</h3>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <!-- AI DRAFT BUTTON BANNER -->
        <div style="background:rgba(99, 102, 241, 0.1);border:1px solid rgba(99, 102, 241, 0.2);color:var(--c-brand-text);padding:.75rem;border-radius:var(--radius-sm);font-size:.85rem;margin-bottom:1.25rem;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem;">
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
            <div class="field"><label>Pay</label><input class="input" name="pay" maxlength="60" placeholder="Rs 300/hr or 30k/month" value="${escape(editJob?.pay || "")}" /><div class="text-xs text-muted mt-1">Write it your way — "30k/month", "Rs 400/hr" and "Negotiable" all work</div></div>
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
              <div class="text-xs text-muted mt-1">${editDeadlineExpired
                ? `⚠ The previous deadline (${escape(formatDeadline(rawEditDeadline))}) has passed and was cleared — pick a new future date, or leave empty for no deadline.`
                : "Applications close after this date. Leave empty for no deadline."}</div>
            </div>
          </div>
          
          <div class="field"><label>Required skills (comma-separated)</label><input class="input" name="required_skills" maxlength="1000" placeholder="Communication, POS" value="${escape(editSkills)}" /></div>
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
  // Show the employer the canonical pay on blur ("30k/month" ->
  // "Rs 30000/month"), mirroring backend.pay; unparseable text is
  // left alone for the server's error message to explain.
  form.querySelector('[name="pay"]')?.addEventListener("blur", (e) => {
    const v = normalizePayInput(e.target.value);
    if (v) e.target.value = v;
  });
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
      let truncated = false;
      const setCapped = (el, value) => {
        const max = el.maxLength > 0 ? el.maxLength : 10000;
        const text = String(value || "");
        if (text.length > max) truncated = true;
        el.value = text.slice(0, max); // programmatic set ignores maxlength: enforce it
      };
      if (descUntouched && (overwrite || !descEl.value.trim())) setCapped(descEl, draft.description || "");
      if (skillsUntouched && (overwrite || !skillsEl.value.trim())) {
        const skills = (Array.isArray(draft.required_skills) ? draft.required_skills : [])
          .map(x => String(x).trim().slice(0, 60)).filter(Boolean).slice(0, 30);
        setCapped(skillsEl, skills.join(", "));
      }
      // Never overwrite an employer-chosen non-General category; an
      // invalid draft category is ignored (never blanks the select).
      const validCategories = [...categoryEl.options].map(o => o.value);
      if (draft.category && validCategories.includes(draft.category)
          && categoryEl.value === snap.category
          && snap.category === "General") categoryEl.value = draft.category;
      if (draft.pay && payEl.value === snap.pay && !snap.pay.trim()) setCapped(payEl, draft.pay);
      // Backend falls back to the employer's profile city for the draft;
      // show it in the field so the description never names a hidden city.
      if (draft.city && cityEl.value === snap.city && !snap.city.trim()) setCapped(cityEl, draft.city);
      if (truncated) toast.info("AI draft was longer than the field limit and was trimmed — please review it.");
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
    const deadlineValue = String(form.querySelector('[name="deadline"]')?.value || "").slice(0, 10);
    if (deadlineValue && deadlineValue < todayPKT()) {
      toast.error("That deadline has passed — pick a future date, or clear the deadline.");
      form.querySelector('[name="deadline"]')?.focus();
      return;
    }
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

    const cap = captureSession();
    try {
      if (isEdit) {
        await jobsVM.update(editJob.id, payload); // PATCH /api/jobs/{id}
        if (isSessionCurrent(cap)) toast.success("Job updated — it will go live after admin approval.");
      } else {
        await jobsVM.create(payload);
        if (isSessionCurrent(cap)) toast.success("Job submitted! It will go live after admin approval.");
      }
      isPosting = false;
      if (!isSessionCurrent(cap)) return;
      if (isModalCurrent(modalEl)) close(true); // only close if same modal still open
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      isPosting = false;            // allow retry only after a real failure
      if (isModalCurrent(modalEl) && isSessionCurrent(cap)) {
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
  if (!u) return;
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
        ${securitySectionHTML()}
        ${dangerZoneHTML()}
      </div>
    </div>`;
  const modalEl = currentModalEl();
  bindAvatarSection(root);
  bindChangePassword(root);
  bindEmailChange(root);
  bindEmailPrefs(root);
  bindSecuritySection(root);
  bindDangerZone(root);
  let saving = false;
  const profileForm = root.querySelector("[data-employer-profile-form]");
  const initialValues = {};
  profileForm.querySelectorAll("input, textarea, select").forEach(el => {
    if (el.name) initialValues[el.name] = el.value;
  });
  const isDirty = () =>
    [...profileForm.querySelectorAll("input, textarea, select")]
      .some(el => el.name && el.value !== (initialValues[el.name] ?? ""))
    || [...root.querySelectorAll("[data-cp-current], [data-cp-new], [data-email-new], [data-email-password], [data-delete-password], [data-delete-confirm], [data-deactivate-password]")]
      .some(el => el.value !== "")
    || [...root.querySelectorAll("[data-avatar-file]")].some(i => i.files.length > 0);
  const close = () => { if (!saving && isModalCurrent(modalEl)) root.innerHTML = ""; };
  const requestClose = () => {
    if (saving) return;
    if (isDirty() && !confirm("Discard your profile changes?")) return;
    close();
  };
  root.querySelectorAll("[data-close]").forEach(el =>
    el.addEventListener("click", (e) => {
      if (e.target !== e.currentTarget && el.classList.contains("modal-backdrop")) return;
      requestClose();
    }));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  root.querySelector("[data-employer-profile-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (saving) return;
    const fd = new FormData(e.target);
    const city = String(fd.get("city") || "").trim();
    if (!city) { toast.error("Please enter your city."); return; }
    const cap = captureSession();
    saving = true;
    const btn = root.querySelector("[data-save-employer-profile]");
    btn.disabled = true; btn.textContent = "Saving…";
    try {
      const savedProfile = await authVM.updateProfile({
        full_name: fd.get("full_name"), company_name: fd.get("company_name"),
        city, phone: fd.get("phone"), bio: fd.get("bio"),
      });
      saving = false;
      if (!savedProfile || !isSessionCurrent(cap)) return;
      close();
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      saving = false;
      if (!isSessionCurrent(cap)) return;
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
const APPLICANTS_PAGE_SIZE = 20;
let applicantsState = { offset: 0, hasMore: false, total: null, loadingMore: false };

function applicantRowHTML(a, job) {
  const location = a.interview_location || a.location || "";
  const response = a.interview_response || a.interview_status || "";
  return `
    <tr data-applicant-row="${escape(a.id)}">
      <td>${a.status === "withdrawn" ? "" : `<input type="checkbox" data-bulk-select="${escape(a.id)}" aria-label="Select applicant" />`}</td>
      <td>
        <div style="display:flex;align-items:center;gap:.5rem">${avatarHtml({id:a.student_id,has_avatar:a.student_has_avatar,name:a.student_name},{size:32})}<div style="font-weight:600;color:var(--c-text)">${escape(a.student_name || `Student #${a.student_id}`)} ${verificationBadge(a.student_verification_status, "student")}</div></div>
        <div class="text-xs text-muted" style="margin-top:.15rem">
          ${a.student_city ? `📍 ${escape(a.student_city)}` : ""}
          ${a.student_experience ? ` · ⏰ ${escape(a.student_experience)}` : ""}
        </div>
        ${a.interview_at && a.status !== "rejected" && a.status !== "withdrawn" ? `<div class="text-xs mt-1" style="color:var(--c-brand-text);font-weight:600">📅 Interview: ${escape(formatInterviewPKT(a.interview_at))}${location ? `<div class="text-muted" style="font-weight:400">📍 ${safeLinkHtml(location, escape)}</div>` : ""}${a.interview_note ? `<div class="text-muted" style="font-weight:400;white-space:pre-wrap;word-break:break-word">${escape(a.interview_note)}</div>` : ""}${response ? `<div class="text-muted" style="font-weight:400">Response: ${escape(String(response).replace(/_/g, " "))}</div>` : ""}</div>` : ""}
      </td>
      <td><span class="badge badge--brand">${escape(matchScoreLabel(a.match_score))}</span></td>
      <td>
        ${a.status === "withdrawn"
          ? `<span class="badge badge--slate">withdrawn</span>`
          : `<select class="select" data-status="${escape(a.id)}" aria-label="Application status for ${escape(a.student_name || "applicant")}" style="padding:.35rem .5rem;font-size:.8rem">
          ${["pending","shortlisted","rejected","hired"].map(st => `<option ${st === a.status ? "selected" : ""}>${st}</option>`).join("")}
        </select>`}
      </td>
      <td>
        ${a.status === "withdrawn"
          ? `<span class="text-xs text-muted">Withdrawn by student</span>`
          : `<div class="flex gap-2" style="flex-wrap:wrap">
          <button class="btn btn--soft btn--sm" data-view-profile="${escape(a.id)}">Profile</button>
          ${a.status !== "rejected" ? `<button class="btn btn--ghost btn--sm" data-chat="${escape(a.id)}" data-name="${escape(a.student_name)}" data-job="${escape(job?.title || "")}">Message</button>` : ""}
          <span class="flex gap-2" style="flex-wrap:wrap" data-interview-actions="${escape(a.id)}">${interviewButtonsHTML(a)}</span>
        </div>`}
      </td>
    </tr>`;
}

async function openApplicants(jobId, jobs) {
  const seq = ++applicantsSeq;
  const job = jobs.find(j => j.id === jobId);
  let page;
  try {
    page = await employerVM.applicants(jobId, APPLICANTS_PAGE_SIZE, 0);
  } catch (e) {
    if (seq === applicantsSeq) toast.error(e.message || "Could not load applicants");
    return;
  }
  if (seq !== applicantsSeq) return;
  if (!onDashboard()) return;
  if (anyModalOpen()) {
    toast.info("Applicants are ready — close the current dialog and tap View applicants again.");
    return;
  }
  const root = document.getElementById("modal-root");
  const apps = page.apps;
  currentApplicants = apps;
  applicantsState = { offset: apps.length, hasMore: page.hasMore, total: page.total, loadingMore: false };
  const totalLabel = page.total != null ? page.total
    : `${apps.filter(a => a.status !== "withdrawn").length}${page.hasMore ? "+" : ""}`;

  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,900px)">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">Applicants (<span data-applicants-count>${escape(totalLabel)}</span>)</h3>
            <div class="text-muted text-sm">${escape(job?.title || "")}</div>
          </div>
          <div class="flex gap-2" style="flex-wrap:wrap">
            <button class="btn btn--ghost btn--sm" data-export-csv-modal>⬇ Export CSV</button>
            <button class="btn btn--ghost btn--sm" data-resumes-zip>⬇ Resumes ZIP</button>
            <button class="btn btn--primary btn--sm" data-auto-shortlist="${escape(jobId)}">✨ Auto-Shortlist Top 10</button>
            <button class="btn btn--icon btn--ghost" data-close>✕</button>
          </div>
        </div>
        ${apps.length ? `
          <div class="flex gap-2 mb-3" style="flex-wrap:wrap;align-items:center">
            <input class="input" data-applicant-search placeholder="Search name, city, skill…" style="max-width:260px" />
            <select class="select" data-applicant-status-filter aria-label="Filter applicants by status" style="max-width:180px">
              <option value="">All statuses</option>
              ${["pending","shortlisted","rejected","hired","withdrawn"].map(st => `<option>${st}</option>`).join("")}
            </select>
            <span class="flex gap-2" style="flex-wrap:wrap;align-items:center">
              <button class="btn btn--soft btn--sm" data-bulk-shortlist disabled>Shortlist selected</button>
              <button class="btn btn--ghost btn--sm" data-bulk-reject disabled>Reject selected</button>
              <span class="text-xs text-muted" data-bulk-count></span>
            </span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr>
                <th><input type="checkbox" data-bulk-select-all aria-label="Select all applicants" /></th>
                <th>Applicant</th><th>Match</th><th>Status</th><th>Actions</th>
              </tr></thead>
              <tbody data-applicants-tbody>${apps.map(a => applicantRowHTML(a, job)).join("")}</tbody>
            </table>
          </div>
          <p class="text-muted text-sm mt-3" data-applicants-showing></p>
          <div class="text-center mt-3" data-applicants-more-wrap></div>`
          : `<div class="empty"><p>No applications yet.</p></div>`}
      </div>
    </div>`;

  const modalEl = currentModalEl();
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() {
    applicantsSeq++;
    clearTimeout(searchTimer); // pending debounced search must not fire after close
    if (isModalCurrent(modalEl)) root.innerHTML = "";
    clearApplicantsCache();
  }
  const showingLabel = () => {
    const el = root.querySelector("[data-applicants-showing]");
    if (el) el.textContent = applicantsState.total != null
      ? `Showing ${currentApplicants.length} of ${applicantsState.total} applicants`
      : `Showing ${currentApplicants.length} applicant${currentApplicants.length === 1 ? "" : "s"}${applicantsState.hasMore ? "+" : ""}`;
  };
  showingLabel();

  root.querySelector("[data-export-csv-modal]")?.addEventListener("click", (e) =>
    exportApplicantsCsv(e.currentTarget, jobId, job?.title || ""));
  root.querySelector("[data-resumes-zip]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const cap = captureSession();
    const stillOpen = () => isSessionCurrent(cap) && isModalCurrent(modalEl);
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = "Preparing ZIP…";
    try {
      const blob = await api.blob(`/api/applications/job/${jobId}/resumes.zip`);
      if (!stillOpen()) return; // closed/logged out: no download
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "applicant-resumes.zip";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast.success("Resumes ZIP downloaded.");
    } catch (err) {
      const authHandled = err.status === 401
        || (err.status === 403 && /suspended/i.test(err.message || ""));
      if (!authHandled && stillOpen()) toast.error(err.message || "Could not download resumes ZIP.");
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = original; }
    }
  });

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
        const cap = captureSession();
        try {
          await employerVM.cancelInterview(Number(b.dataset.interviewCancel));
          if (!isSessionCurrent(cap)) return;
          toast.success("Interview cancelled.");
          if (isModalCurrent(modalEl)) { close(); openApplicants(jobId, jobs); }
        } catch (err) {
          if (!isSessionCurrent(cap)) return;
          toast.error(err.message || "Could not cancel the interview.");
          if (isModalCurrent(modalEl)) { b.disabled = false; b.textContent = original; }
        }
      });
    });
  };

  // Only checked AND visible rows: a row hidden by a filter must
  // never be bulk-acted on sight-unseen.
  const selectedIds = () =>
    [...root.querySelectorAll("[data-bulk-select]:checked")]
      .filter(el => el.closest("[data-applicant-row]")?.style.display !== "none")
      .map(el => Number(el.dataset.bulkSelect));
  const syncBulk = () => {
    const n = selectedIds().length;
    root.querySelectorAll("[data-bulk-shortlist], [data-bulk-reject]")
      .forEach(b => { b.disabled = n === 0; });
    const label = root.querySelector("[data-bulk-count]");
    if (label) label.textContent = n ? `${n} selected` : "";
  };
  // Search/status go to the SERVER (q + status params, debounced):
  // filtering only the loaded page hid matching applicants on later
  // pages. Reload replaces the list from offset 0.
  const applicantQuery = { q: "", status: "" };
  let reloadSeq = 0;
  let reloading = false;
  let searchTimer = null;
  const paintLoadMore = () => {
    const wrap = root.querySelector("[data-applicants-more-wrap]");
    if (!wrap) return;
    wrap.innerHTML = applicantsState.hasMore
      ? `<button class="btn btn--ghost btn--sm" data-applicants-load-more>Load more applicants</button>` : "";
    wrap.querySelector("[data-applicants-load-more]")
      ?.addEventListener("click", loadMoreApplicants);
  };
  const reloadApplicants = async () => {
    const myReload = ++reloadSeq;
    reloading = true;
    const cap = captureSession();
    try {
      const next = await employerVM.applicants(jobId, APPLICANTS_PAGE_SIZE, 0, applicantQuery);
      if (myReload !== reloadSeq || !isModalCurrent(modalEl) || !isSessionCurrent(cap)) return;
      currentApplicants = next.apps;
      applicantsState = { offset: next.apps.length, hasMore: next.hasMore,
                          total: next.total, loadingMore: false };
      const tbody = root.querySelector("[data-applicants-tbody]");
      if (tbody) tbody.innerHTML = next.apps.length
        ? next.apps.map(a => applicantRowHTML(a, job)).join("")
        : `<tr><td colspan="5"><div class="empty"><p>No applicants match your search.</p></div></td></tr>`;
      const countEl = root.querySelector("[data-applicants-count]");
      if (countEl) countEl.textContent = String(next.total ?? `${next.apps.length}${next.hasMore ? "+" : ""}`);
      const selectAll = root.querySelector("[data-bulk-select-all]");
      if (selectAll) selectAll.checked = false;
      bindRows();
      syncBulk();
      showingLabel();
      paintLoadMore();
    } catch (err) {
      if (myReload === reloadSeq && isModalCurrent(modalEl) && isSessionCurrent(cap)) {
        toast.error(err.message || "Could not search applicants.");
      }
    } finally {
      if (myReload === reloadSeq) reloading = false;
    }
  };
  root.querySelector("[data-applicant-search]")?.addEventListener("input", (e) => {
    applicantQuery.q = e.currentTarget.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(reloadApplicants, 300);
  });
  root.querySelector("[data-applicant-status-filter]")?.addEventListener("change", (e) => {
    applicantQuery.status = e.currentTarget.value || "";
    reloadApplicants();
  });
  root.querySelector("[data-bulk-select-all]")?.addEventListener("change", (e) => {
    root.querySelectorAll("[data-applicant-row]").forEach(row => {
      if (row.style.display === "none") return; // only visible rows
      const box = row.querySelector("[data-bulk-select]");
      if (box) box.checked = e.currentTarget.checked;
    });
    syncBulk();
  });
  const bulkAction = async (status, btn) => {
    const ids = selectedIds();
    if (!ids.length || btn.disabled) return;
    if (!confirm(`${status === "shortlisted" ? "Shortlist" : "Reject"} ${ids.length} selected applicant${ids.length === 1 ? "" : "s"}?`)) return;
    const cap = captureSession();
    root.querySelectorAll("[data-bulk-shortlist], [data-bulk-reject]")
      .forEach(b => { b.disabled = true; });
    try {
      // Bulk endpoint, chunked to its 100-id contract maximum (a
      // selection spanning several loaded pages can exceed it).
      const acted = [];
      const skipped = [];
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100);
        const res = await employerVM.bulkStatus(jobId, chunk, status);
        if (!isModalCurrent(modalEl) || !isSessionCurrent(cap)) return;
        const actedRaw = res?.acted ?? res?.updated ?? res?.application_ids;
        acted.push(...(Array.isArray(actedRaw) ? actedRaw.map(Number)
          : (res?.ok ? chunk : [])));
        if (Array.isArray(res?.skipped)) skipped.push(...res.skipped);
      }
      acted.forEach(id => {
        const cached = currentApplicants.find(x => x.id === id);
        if (cached) cached.status = status;
        const row = root.querySelector(`[data-applicant-row="${id}"]`);
        if (row && cached) row.outerHTML = applicantRowHTML(cached, job);
      });
      bindRows();
      syncBulk();
      if (acted.length) toast.success(`${acted.length} applicant${acted.length === 1 ? "" : "s"} ${status}.`);
      if (skipped.length) {
        const reason = skipped[0]?.reason ? ` (${skipped[0].reason})` : "";
        toast.error(`${skipped.length} skipped${reason}.`);
      }
      if (!acted.length && !skipped.length) toast.error("No applicants were updated.");
      // With a status/search filter active, acted rows may no longer
      // belong in the list — reload so the list tells the truth.
      if (acted.length && (applicantQuery.status || applicantQuery.q)) reloadApplicants();
    } catch (err) {
      if (isModalCurrent(modalEl) && isSessionCurrent(cap)) {
        toast.error(err.message || "Bulk update failed — please retry.");
      }
      syncBulk();
    }
  };
  root.querySelector("[data-bulk-shortlist]")?.addEventListener("click", (e) => bulkAction("shortlisted", e.currentTarget));
  root.querySelector("[data-bulk-reject]")?.addEventListener("click", (e) => bulkAction("rejected", e.currentTarget));

  const bindRows = () => {
    bindInterviewButtons();
    root.querySelectorAll("[data-bulk-select]").forEach(box => {
      if (box.dataset.bound === "1") return;
      box.dataset.bound = "1";
      box.addEventListener("change", syncBulk);
    });
    root.querySelectorAll("[data-status]").forEach(sel => {
      if (sel.dataset.bound === "1") return;
      sel.dataset.bound = "1";
      sel.dataset.prevValue = sel.value;
      sel.addEventListener("change", async () => {
        if (sel.disabled) return;
        const prev = sel.dataset.prevValue;
        const next = sel.value;
        sel.disabled = true;
        const cap = captureSession();
        try {
          await employerVM.setStatus(Number(sel.dataset.status), next);
          if (!isSessionCurrent(cap) || !isModalCurrent(modalEl)) return;
          sel.dataset.prevValue = next;
          const cached = currentApplicants.find(x => x.id === Number(sel.dataset.status));
          if (cached) {
            cached.status = next;
            const row = root.querySelector(`[data-applicant-row="${cached.id}"]`);
            if (row) row.outerHTML = applicantRowHTML(cached, job);
            bindRows();
          }
          toast.success("Status updated");
        } catch (e) {
          sel.value = prev;
          if (isSessionCurrent(cap) && isModalCurrent(modalEl)) toast.error(e.message);
        } finally { sel.disabled = false; }
      });
    });
    root.querySelectorAll("[data-view-profile]").forEach(b => {
      if (b.dataset.bound === "1") return;
      b.dataset.bound = "1";
      b.addEventListener("click", () => {
        const a = currentApplicants.find(x => x.id === Number(b.dataset.viewProfile));
        if (a) openProfileModal(a);
      });
    });
    root.querySelectorAll("[data-chat]").forEach(b => {
      if (b.dataset.bound === "1") return;
      b.dataset.bound = "1";
      b.addEventListener("click", () => {
        const appId = Number(b.dataset.chat);
        const name = b.dataset.name;
        const jobTitle = b.dataset.job;
        close();
        openChatModal(appId, name, jobTitle);
      });
    });
  };
  bindRows();

  async function loadMoreApplicants(e) {
    const btn = e.currentTarget;
    if (btn.disabled || applicantsState.loadingMore || !applicantsState.hasMore
        || reloading) return;
    const stateAtStart = applicantsState;
    const seqAtStart = reloadSeq; // a search/status reload supersedes this page
    const queryAtStart = { ...applicantQuery };
    applicantsState.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    const requestedOffset = applicantsState.offset;
    const cap = captureSession();
    try {
      const next = await employerVM.applicants(jobId, APPLICANTS_PAGE_SIZE, requestedOffset, queryAtStart);
      if (!isModalCurrent(modalEl) || !isSessionCurrent(cap)
          || seqAtStart !== reloadSeq || applicantsState !== stateAtStart) return;
      const seen = new Set(currentApplicants.map(a => String(a.id)));
      const fresh = next.apps.filter(a => !seen.has(String(a.id)));
      currentApplicants = [...currentApplicants, ...fresh];
      applicantsState.offset = requestedOffset + next.apps.length;
      applicantsState.total = next.total ?? applicantsState.total;
      applicantsState.hasMore = next.hasMore && fresh.length > 0;
      root.querySelector("[data-applicants-tbody]")
        ?.insertAdjacentHTML("beforeend", fresh.map(a => applicantRowHTML(a, job)).join(""));
      bindRows();
      showingLabel();
      paintLoadMore();
    } catch (err) {
      if (isModalCurrent(modalEl) && isSessionCurrent(cap) && seqAtStart === reloadSeq) {
        toast.error(err.message || "Could not load more applicants.");
      }
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more applicants"; }
    } finally { if (applicantsState === stateAtStart) applicantsState.loadingMore = false; }
  }
  paintLoadMore();

  root.querySelector("[data-auto-shortlist]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "✨ Shortlisting…";
    const cap = captureSession();
    try {
      const res = await employerVM.autoShortlist(jobId);
      if (!isSessionCurrent(cap) || !isModalCurrent(modalEl)) return;
      toast.success(res?.message || `${res?.shortlisted ?? 0} new applicant(s) shortlisted.`);
      if (isModalCurrent(modalEl)) { close(); openApplicants(jobId, jobs); }
    } catch (err) {
      if (isModalCurrent(modalEl) && isSessionCurrent(cap)) {
        toast.error(err.message);
        btn.disabled = false;
        btn.textContent = originalText;
      }
    }
  });
}

// Schedule is offered for pending/shortlisted applicants; once an
// interview is set, reschedule/cancel stay available until withdrawn.
function interviewButtonsHTML(a) {
  if (a.status === "withdrawn" || a.status === "rejected" || a.status === "hired") return "";
  if (a.interview_at) {
    return `<button class="btn btn--soft btn--sm" data-interview-schedule="${escape(a.id)}">📅 Reschedule interview</button>
            <button class="btn btn--ghost btn--sm" data-interview-cancel="${escape(a.id)}">Cancel interview</button>`;
  }
  if (a.status === "pending" || a.status === "shortlisted") {
    return `<button class="btn btn--soft btn--sm" data-interview-schedule="${escape(a.id)}">📅 Schedule interview</button>`;
  }
  return "";
}

// The interview picker is labelled and interpreted in Pakistan time
// (PKT) regardless of the browser timezone: the datetime-local value
// is PKT wall time, converted to the correct UTC instant on submit.
function pktWallValue(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d);
  const get = (t) => parts.find(x => x.type === t)?.value || "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hour}:${get("minute")}`;
}
function pktWallToDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ""));
  if (!m) return null;
  // PKT is UTC+5 year-round (no DST).
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]),
    Number(m[4]) - 5, Number(m[5]));
  const d = new Date(utc);
  return Number.isNaN(d.getTime()) ? null : d;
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
          <div class="field"><label>Date &amp; time (Pakistan time, PKT) <span style="color:var(--c-danger)">*</span></label>
            <input class="input" type="datetime-local" name="interview_at" required
              min="${escape(pktWallValue())}"
              value="${escape(rescheduling ? pktWallValue(a.interview_at) : "")}" />
            <div class="text-xs text-muted mt-1" data-interview-tz-note></div>
            <div class="text-xs mt-1" data-interview-preview style="font-weight:600"></div>
          </div>
          <div class="field"><label>Interview location / link</label>
            <input class="input" name="interview_location" maxlength="300"
              placeholder="e.g. Office address, or a video-call link"
              value="${escape(a.interview_location || a.location || "")}" />
          </div>
          <div class="field"><label>Note for the student</label>
            <textarea class="textarea" name="interview_note" maxlength="500" rows="3"
              placeholder="e.g. Bring your student ID">${escape(a.interview_note || "")}</textarea>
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

  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "local time";
  const tzNote = root.querySelector("[data-interview-tz-note]");
  if (tzNote) {
    tzNote.textContent = browserTz === "Asia/Karachi"
      ? "Enter the time in Pakistan time (PKT) — the student sees it in PKT."
      : `Your browser timezone is ${browserTz}, but the time above is treated as Pakistan time (PKT), exactly as the student will see it.`;
  }
  const whenInput = root.querySelector('[name="interview_at"]');
  const preview = root.querySelector("[data-interview-preview]");
  const syncPreview = () => {
    const when = pktWallToDate(whenInput.value);
    if (preview) preview.textContent = when
      ? `Student will see: ${formatInterviewPKT(when.toISOString())}` : "";
  };
  whenInput?.addEventListener("input", syncPreview);
  syncPreview();

  root.querySelector("[data-interview-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (submitting) return; // double-submit guard
    const fd = new FormData(e.target);
    const when = pktWallToDate(String(fd.get("interview_at") || ""));
    if (!when) { toast.error("Pick an interview date and time (PKT)."); return; }
    if (when.getTime() <= Date.now()) { toast.error("Interview time must be in the future (PKT)."); return; }
    const note = String(fd.get("interview_note") || "").trim();
    const location = String(fd.get("interview_location") || "").trim();
    submitting = true;
    const cap = captureSession();
    const submitBtn = root.querySelector("[data-interview-submit]");
    const closeBtns = root.querySelectorAll("button[data-close]");
    submitBtn.disabled = true;
    submitBtn.textContent = "Saving…";
    closeBtns.forEach(x => { x.disabled = true; });
    try {
      await employerVM.scheduleInterview(a.id, when.toISOString(), note, location);
      submitting = false;
      if (!isSessionCurrent(cap) || !isModalCurrent(modalEl)) return;
      toast.success(rescheduling ? "Interview rescheduled — student notified."
                                 : "Interview scheduled — student notified.");
      backToApplicants();
    } catch (err) {
      submitting = false;
      if (isModalCurrent(modalEl) && isSessionCurrent(cap)) {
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
              Applied ${escape(formatDate(a.created_at))} · Match ${escape(matchScoreLabel(a.match_score))}
            </div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <div class="grid grid--2" style="gap:.75rem">
          <div class="card" style="padding:1rem">
            <div class="stat__label">Email</div>
            <div style="margin-top:.25rem;font-size:.92rem;word-break:break-all">
              ${a.student_email ? `<a href="${escape(mailtoHref(a.student_email))}" style="color:var(--c-brand-text)">${escape(a.student_email)}</a>` : "—"}
            </div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">Phone</div>
            <div style="margin-top:.25rem;font-size:.92rem">
              ${a.student_phone ? `<a href="${escape(telHref(a.student_phone))}" style="color:var(--c-brand-text)">${escape(a.student_phone)}</a>` : "—"}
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
      if (win) win.opener = null;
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
        } else if (window.open(url, "_blank", "noopener")) {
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
