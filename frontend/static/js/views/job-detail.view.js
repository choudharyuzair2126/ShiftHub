import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { studentVM } from "../viewmodels/employer.vm.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { api } from "../core/api.js";
import { toast } from "../core/toast.js";
import { currentModalEl, isModalCurrent, currentPath } from "../core/modal.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { scorePercent } from "../core/format.js";
import { jobCardHTML, deadlineHtml, isJobExpired, formatDeadline,
         shareJobButtonHTML, bindShareJobButtons, employerLinkHTML } from "./jobs.view.js";

function notFoundCTAs() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary mt-4">Go to account status</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary mt-4">Open Admin Panel</a>`;
  if (u) return `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a> <a href="#/dashboard" class="btn btn--ghost mt-4">Go to Dashboard</a>`;
  return `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a> <a href="#/" class="btn btn--ghost mt-4">Go home</a>`;
}

export async function jobDetailView(ctx) {
  const id = Number(ctx.params.id);
  if (!Number.isInteger(id) || id < 1) {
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
  const expired = isJobExpired(job);
  // Similar jobs load alongside applications/match; any failure just
  // hides the section.
  const similarPromise = jobsVM.similar(id).catch(() => []);
  const loggedIn = !!session.user;
  const verified = !!(session.user && session.user.is_verified);
  const canApply = loggedIn && verified && session.user.role === "student";
  // Match score in parallel with the applications paging below (only
  // for students who could apply; discarded if already applied).
  const matchPromise = canApply && !expired
    ? api.get(`/api/jobs/${id}/match`).catch(() => ({}))
    : Promise.resolve({});

  let alreadyApplied = false;
  if (canApply) {
    try {
      // Page through ALL applications: checking only the first 100
      // showed Apply for jobs already applied to beyond that page.
      for (let offset = 0; offset < 2000 && !alreadyApplied; offset += 100) {
        const { apps: myApps, hasMore } = await studentVM.myApplications(100, offset);
        alreadyApplied = myApps.some(a => Number(a.job_id) === id && a.status !== "withdrawn");
        if (!hasMore || !myApps.length) break;
      }
    } catch {
      alreadyApplied = false;
    }
  }

  let score = null;
  if (canApply && !alreadyApplied && !expired) {
    try {
      const data = await matchPromise; // started alongside applications paging
      score = scorePercent(data.score ?? data.match_score);
    } catch {}
  }

  const similar = (await similarPromise)
    .filter(j => Number(j.id) !== id).slice(0, 4);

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
            <div style="display:flex;gap:.6rem;align-items:center;flex-wrap:wrap">
              ${avatarHtml(job, { size: 40 })}
              <span class="text-muted">${employerLinkHTML(job)} · 📍 ${escape(job.city)}</span>
            </div>
            <div class="mt-2">${verificationBadge(job.employer_verification_status)}</div>
            ${deadlineHtml(job) ? `<div class="mt-2">${deadlineHtml(job)}</div>` : ""}
            ${moderationBanner}
            ${job.employer_verification_status !== "verified" ? `<p class="text-sm" style="color:var(--accent-600)">⚠ This employer is not verified by ShiftHub yet. Apply carefully and do not pay any fee to anyone.</p>` : ""}
          </div>
          ${score != null ? `<div class="match" style="--p:${escape(score)};--sz:78px;font-size:1.05rem">${escape(score)}</div>` : ""}
        </div>

        <div class="grid mt-6" style="gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(160px,1fr))">
          <div class="stat"><div class="stat__label">Pay</div><div class="stat__value" style="font-size:1.2rem">${escape(job.payLabel)}</div></div>
          <div class="stat"><div class="stat__label">Shift</div><div class="stat__value" style="font-size:1.2rem">${escape(job.shift || "Flexible")}</div></div>
          <div class="stat"><div class="stat__label">Category</div><div class="stat__value" style="font-size:1.2rem">${escape(job.category)}</div></div>
          ${formatDeadline(job) ? `<div class="stat"><div class="stat__label">Apply by</div><div class="stat__value" style="font-size:1.2rem">${escape(formatDeadline(job))}</div></div>` : ""}
        </div>

        <h3 class="mt-6">Job description</h3>
        <p style="white-space:pre-wrap">${escape(job.description)}</p>

        ${job.address ? `<h3 class="mt-6">Location</h3><p>${escape(job.address)}, ${escape(job.city)}</p>` : ""}

        ${job.skillsList.length ? `
          <h3 class="mt-6">Required skills</h3>
          <div class="chip-list">${job.skillsList.map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>
        ` : ""}

        <div class="mt-6 flex gap-2" style="align-items:flex-start;flex-wrap:wrap">
          <div id="apply-zone">
            ${renderApplyZone({ loggedIn, verified, canApply, alreadyApplied, expired, role: session.user?.role })}
          </div>
          ${saveJobButtonHTML(job, { size: "lg" })}
          ${shareJobButtonHTML(job, { size: "lg" })}
        </div>
        ${!isOwner && !isAdmin ? `<div class="mt-4"><button class="btn btn--ghost btn--sm" data-report-job>🚩 Report this job / employer</button></div>` : ""}
      </div>

      ${similar.length ? `
        <h2 class="mt-6">Similar jobs</h2>
        <div class="grid mt-4" style="grid-template-columns:repeat(auto-fit,minmax(240px,1fr))">
          ${similar.map(jobCardHTML).join("")}
        </div>` : ""}
    </div>
  </section>`;
}

function renderApplyZone({ loggedIn, verified, canApply, alreadyApplied, expired, role }) {
  if (expired && !alreadyApplied) {
    return `
      <button class="btn btn--lg" disabled
              style="background:var(--c-bg-muted);color:var(--c-text-muted);border:1px solid var(--c-border);cursor:not-allowed;opacity:1;font-weight:700">
        Applications closed
      </button>
      <div class="text-sm text-muted mt-2">This job's application deadline has passed.</div>
    `;
  }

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

  if (role !== "student") {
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
  bindSaveJobButtons(document);
  bindShareJobButtons(document);
  const reportBtn = document.querySelector("[data-report-job]");
  if (reportBtn && reportBtn.dataset.bound !== "1") {
    reportBtn.dataset.bound = "1";
    reportBtn.addEventListener("click", () => {
    try {
      sessionStorage.setItem("sh_contact_prefill", JSON.stringify({
        subject: "Report a job/employer",
        message: `I want to report the job "${job.title}" (job #${job.id}) by ${job.company_name || job.employer_name || "the employer"}. Reason: `,
      }));
    } catch {}
      window.location.hash = "#/contact";
    });
  }
  const btn = document.querySelector("[data-apply]");
  if (!btn || !btn.isConnected || alreadyApplied || btn.dataset.bound === "1") return;
  btn.dataset.bound = "1";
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
    const cap = captureSession();
    const fd = new FormData(e.target);
    const submitBtn = e.target.querySelector('button[type="submit"]');
    submitBtn.disabled = true;
    submitBtn.textContent = "Sending…";
    try {
      await studentVM.apply(job.id, fd.get("cover_note"));
      if (!isSessionCurrent(cap)) { isSubmitting = false; return; }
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
      if (isModalCurrent(modalEl) && isSessionCurrent(cap)) {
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