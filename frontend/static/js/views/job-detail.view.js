import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { studentVM } from "../viewmodels/employer.vm.js";
import { session } from "../core/store.js";
import { api } from "../core/api.js";
import { toast } from "../core/toast.js";
import { currentModalEl, isModalCurrent, currentPath } from "../core/modal.js";

function notFoundCTAs() {
  const u = session.user;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary mt-4">Open Admin Panel</a>`;
  if (u) return `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a> <a href="#/dashboard" class="btn btn--ghost mt-4">Go to Dashboard</a>`;
  return `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a> <a href="#/" class="btn btn--ghost mt-4">Go home</a>`;
}

export async function jobDetailView(ctx) {
  const id = Number(ctx.params.id);
  if (!id || Number.isNaN(id)) {
    return `<div class="container section"><div class="empty"><div class="empty__icon">🔍</div><h3>Invalid job</h3><p>The job you're looking for doesn't exist.</p><div class="flex gap-2" style="justify-content:center;flex-wrap:wrap">${notFoundCTAs()}</div></div></div>`;
  }

  let job;
  try {
    job = await jobsVM.get(id);
  } catch (e) {
    return `<div class="container section"><div class="empty"><div class="empty__icon">🔍</div><h3>Job not found</h3><p>${escape(e.message)}</p><div class="flex gap-2" style="justify-content:center;flex-wrap:wrap">${notFoundCTAs()}</div></div></div>`;
  }

  const isOwner = !!(session.user && Number(job.employer_id) === Number(session.user.id));
  const isAdmin = !!(session.user && session.user.role === "admin");
  const moderationBanner = (isOwner || isAdmin) && job.moderation_status === "pending"
    ? `<p class="text-sm mt-2" style="color:var(--accent-600)">⏳ This job is pending admin approval — students cannot see it yet.</p>`
    : (isOwner || isAdmin) && job.moderation_status === "rejected"
      ? `<p class="text-sm mt-2" style="color:var(--c-danger)">❌ This job was not approved${job.rejection_reason ? `: ${escape(job.rejection_reason)}` : ""}. Students cannot see it.</p>`
      : "";
  const loggedIn = !!session.user;
  const verified = !!(session.user && session.user.is_verified);
  const canApply = loggedIn && verified && session.user.role === "student";

  let alreadyApplied = false;
  if (canApply) {
    try {
      const myApps = await studentVM.myApplications();
      alreadyApplied = myApps.some(a => Number(a.job_id) === id);
    } catch {
      alreadyApplied = false;
    }
  }

  let score = null;
  if (canApply && !alreadyApplied) {
    try {
      const data = await api.get(`/api/jobs/${id}/match`); // timeout + 401 handling included
      score = data.score;
    } catch {}
  }

  setTimeout(() => bind(job, alreadyApplied, id), 0);

  return `
  <section class="section">
    <div class="container" style="max-width:960px">
      ${isAdmin ? `<a href="#/admin" class="text-sm">← Back to Admin Panel</a>` : `<a href="#/jobs" class="text-sm">← Back to jobs</a>`}
      <div class="card mt-4" style="padding:2rem">
        <div class="card__head">
          <div>
            <div class="badge badge--brand mb-2">${escape(job.job_type)}</div>
            <h1 style="margin:.25rem 0">${escape(job.title)}</h1>
            <div class="text-muted">${escape(job.company_name || job.employer_name || "Employer")} · 📍 ${escape(job.city)}</div>
            <div class="mt-2">${verificationBadge(job.employer_verification_status)}</div>
            ${moderationBanner}
            ${job.employer_verification_status !== "verified" ? `<p class="text-sm" style="color:var(--accent-600)">⚠ This employer is not verified by ShiftHub yet. Apply carefully and do not pay any fee to anyone.</p>` : ""}
          </div>
          ${score != null ? `<div class="match" style="--p:${escape(score)};--sz:78px;font-size:1.05rem">${escape(score)}</div>` : ""}
        </div>

        <div class="grid grid--3 mt-6" style="gap:.75rem">
          <div class="stat"><div class="stat__label">Pay</div><div class="stat__value" style="font-size:1.2rem">${escape(job.payLabel)}</div></div>
          <div class="stat"><div class="stat__label">Shift</div><div class="stat__value" style="font-size:1.2rem">${escape(job.shift || "Flexible")}</div></div>
          <div class="stat"><div class="stat__label">Category</div><div class="stat__value" style="font-size:1.2rem">${escape(job.category)}</div></div>
        </div>

        <h3 class="mt-6">Job description</h3>
        <p style="white-space:pre-wrap">${escape(job.description)}</p>

        ${job.address ? `<h3 class="mt-6">Location</h3><p>${escape(job.address)}, ${escape(job.city)}</p>` : ""}

        ${job.skillsList.length ? `
          <h3 class="mt-6">Required skills</h3>
          <div class="chip-list">${job.skillsList.map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>
        ` : ""}

        <div class="mt-6" id="apply-zone">
          ${renderApplyZone({ loggedIn, verified, canApply, alreadyApplied })}
        </div>
      </div>
    </div>
  </section>`;
}

function renderApplyZone({ loggedIn, verified, canApply, alreadyApplied }) {
  // Logged in but email not verified
  if (loggedIn && !verified) {
    return `
      <a href="#/verify-pending" class="btn btn--primary btn--lg">Verify email to apply</a>
      <div class="text-sm text-muted mt-2">Please verify your email before applying to jobs.</div>
    `;
  }

  if (!loggedIn) {
    return `<a href="#/login" class="btn btn--primary btn--lg">Sign in to apply</a>`;
  }

  if (session.user.role !== "student") {
    return `<div class="badge badge--slate">Only students can apply</div>`;
  }

  if (alreadyApplied) {
    return `
      <button class="btn btn--lg" disabled
              style="background:var(--c-bg-muted);color:var(--mint-500);border:1px solid var(--c-border);cursor:not-allowed;opacity:1;font-weight:700">
        ✓ Already Applied
      </button>
      <div class="text-sm text-muted mt-2">You've already submitted an application for this job.</div>
    `;
  }

  return `<button class="btn btn--primary btn--lg" data-apply>Apply now</button>`;
}

function bind(job, alreadyApplied, id) {
  // Navigated job->job within the tick: don't attach this job's handler
  // to the new page's Apply button.
  const path = window.location.hash.replace(/^#/, "").split("?")[0];
  if (path !== `/jobs/${id}`) return;
  const btn = document.querySelector("[data-apply]");
  if (!btn || !btn.isConnected || alreadyApplied) return;
  btn.addEventListener("click", () => openApplyModal(job));
}

function openApplyModal(job) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal>
        <div class="modal__head">
          <div>
            <h3 style="margin:0">Apply to ${escape(job.title)}</h3>
            <div class="text-muted text-sm">at ${escape(job.company_name || job.employer_name || "Employer")}</div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        <form data-apply-form>
          <div class="field">
            <label>Cover note (optional)</label>
            <textarea class="textarea" name="cover_note" maxlength="2000" placeholder="Tell them why you're a great fit…"></textarea>
          </div>
          <div class="flex gap-2" style="justify-content:flex-end">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary">Send application</button>
          </div>
        </form>
      </div>
    </div>`;

  let isSubmitting = false;
  const modalEl = currentModalEl();
  const applyForm = root.querySelector("[data-apply-form]");
  function requestClose() {
    if (isSubmitting) return; // never close mid-submit
    const note = applyForm.querySelector('[name="cover_note"]')?.value.trim();
    if (note && !confirm("Discard your cover note?")) return;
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

  applyForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    isSubmitting = true;
    const fd = new FormData(e.target);
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = "Sending…";
    try {
      await studentVM.apply(job.id, fd.get("cover_note"));
      toast.success("Application sent!");
      const zone = currentPath() === `/jobs/${job.id}`
        ? document.getElementById("apply-zone") : null;
      if (zone) {
        zone.innerHTML = `
          <button class="btn btn--lg" disabled
                  style="background:var(--c-bg-muted);color:var(--mint-500);border:1px solid var(--c-border);cursor:not-allowed;opacity:1;font-weight:700">
            ✓ Already Applied
          </button>
          <div class="text-sm text-muted mt-2">You've already submitted an application for this job.</div>
        `;
      }
      isSubmitting = false;
      if (isModalCurrent(modalEl)) close(true);
    } catch (err) {
      isSubmitting = false;
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        submitBtn.disabled = false;
        submitBtn.textContent = "Send application";
      }
    }
  });
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}