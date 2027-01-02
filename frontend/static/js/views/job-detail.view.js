import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { studentVM } from "../viewmodels/employer.vm.js";
import { session } from "../core/store.js";
import { api } from "../core/api.js";
import { toast } from "../core/toast.js";
import { currentModalEl, isModalCurrent, currentPath } from "../core/modal.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { scorePercent } from "../core/format.js";
import { icons } from "../core/icons.js";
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
  if (!id || Number.isNaN(id)) {
    return `<div class="container section detail-page"><div class="empty detail-empty"><div class="empty__icon">${icons.search}</div><h3>Invalid job</h3><p>The job you're looking for doesn't exist.</p><div class="flex gap-2" style="justify-content:center;flex-wrap:wrap">${notFoundCTAs()}</div></div></div>`;
  }

  let job;
  try {
    job = await jobsVM.get(id);
  } catch (e) {
    return `<div class="container section detail-page"><div class="empty detail-empty"><div class="empty__icon">${icons.search}</div><h3>Job not found</h3><p>${escape(e.message)}</p><div class="flex gap-2" style="justify-content:center;flex-wrap:wrap">${notFoundCTAs()}</div></div></div>`;
  }

  const isOwner = !!(session.user && Number(job.employer_id) === Number(session.user.id));
  const isAdmin = !!(session.user && session.user.role === "admin");
  const moderationBanner = (isOwner || isAdmin) && job.moderation_status === "pending"
    ? `<div class="pg-alert pg-alert--pending">${icons.clock}<p>This job is pending admin approval — students cannot see it yet.</p></div>`
    : (isOwner || isAdmin) && job.moderation_status === "rejected"
      ? `<div class="pg-alert pg-alert--danger">${icons.alert}<p>This job was not approved${job.rejection_reason ? `: ${escape(job.rejection_reason)}` : ""}. Students cannot see it.</p></div>`
      : "";
  const expired = isJobExpired(job);
  // Similar jobs load alongside applications/match; any failure just
  // hides the section.
  const similarPromise = jobsVM.similar(id).catch(() => []);
  const loggedIn = !!session.user;
  const verified = !!(session.user && session.user.is_verified);
  const canApply = loggedIn && verified && session.user.role === "student";

  let alreadyApplied = false;
  if (canApply) {
    try {
      const { apps: myApps } = await studentVM.myApplications(100, 0);
      alreadyApplied = myApps.some(a => Number(a.job_id) === id && a.status !== "withdrawn");
    } catch {
      alreadyApplied = false;
    }
  }

  let score = null;
  if (canApply && !alreadyApplied && !expired) {
    try {
      const data = await api.get(`/api/jobs/${id}/match`); // timeout + 401 handling included
      score = scorePercent(data.score ?? data.match_score);
    } catch {}
  }

  const similar = (await similarPromise)
    .filter(j => Number(j.id) !== id).slice(0, 4);

  setTimeout(() => bind(job, alreadyApplied, id), 0);

  const employerName = job.company_name || job.employer_name || "Employer";
  const employerVerified = job.employer_verification_status === "verified";
  const categorySlug = String(job.category || "general").toLowerCase().replace(/[^a-z]/g, "") || "general";
  return `
  <section class="section detail-page">
    <div class="container detail-wrap">
      ${isAdmin ? `<a href="#/admin" class="text-sm pg-back">← Back to Admin Panel</a>` : `<a href="#/jobs" class="text-sm pg-back">← Back to jobs</a>`}
      <div class="card detail-card">
        <div class="detail-hero" data-category="${escape(categorySlug)}">
          <div class="detail-head">
            <div style="min-width:0">
              <div class="detail-tags">
                <span class="badge badge--brand">${escape(job.job_type)}</span>
                ${job.category ? `<span class="badge badge--cat">${escape(job.category)}</span>` : ""}
                ${verificationBadge(job.employer_verification_status)}
              </div>
              <h1>${escape(job.title)}</h1>
              <div class="detail-employer">
                <span class="detail-employer__avatar">${avatarHtml(job, { size: 52 })}</span>
                <span>${employerLinkHTML(job)}</span>
                <span class="detail-employer__city">${icons.pin} ${escape(job.city)}</span>
              </div>
              ${deadlineHtml(job) ? `<div>${deadlineHtml(job)}</div>` : ""}
            </div>
            ${score != null ? `<div class="detail-match"><div class="match" style="--p:${escape(score)};--sz:78px;font-size:1.05rem">${escape(score)}</div><span>Your match</span></div>` : ""}
          </div>
        </div>

        <div class="job-summary">
          <div class="job-summary__item job-summary__item--pay"><div class="job-summary__label">${icons.wallet} Pay</div><div class="job-summary__value">${escape(job.payLabel)}</div></div>
          <div class="job-summary__item job-summary__item--shift"><div class="job-summary__label">${icons.clock} Shift</div><div class="job-summary__value">${escape(job.shift || "Flexible")}</div></div>
          <div class="job-summary__item job-summary__item--city"><div class="job-summary__label">${icons.pin} City</div><div class="job-summary__value">${escape(job.city)}</div></div>
          <div class="job-summary__item job-summary__item--cat"><div class="job-summary__label">${icons.briefcase} Category</div><div class="job-summary__value">${escape(job.category)}</div></div>
          ${formatDeadline(job) ? `<div class="job-summary__item job-summary__item--deadline"><div class="job-summary__label">${icons.calendar} Apply by</div><div class="job-summary__value">${escape(formatDeadline(job))}</div></div>` : ""}
        </div>

        ${(moderationBanner || !employerVerified) ? `<div class="detail-alerts">
          ${moderationBanner}
          ${!employerVerified ? `<div class="pg-alert">${icons.alert}<p><b>This employer is not verified by ShiftHub yet.</b> That does not mean the job is fake, but take care: meet at the business address, tell someone where you are going, and do not pay any fee to anyone.</p></div>` : ""}
        </div>` : ""}

        <div class="detail-body">
          <div class="detail-panel detail-panel--about">
            <h2>${icons.doc} About this job</h2>
            <p>${escape(job.description)}</p>
          </div>

          ${job.address ? `<div class="detail-panel detail-panel--location"><h3>${icons.pin} Location</h3><p>${escape(job.address)}, ${escape(job.city)}</p></div>` : ""}

          ${job.skillsList.length ? `
            <div class="detail-panel detail-panel--skills">
              <h3>${icons.star} Skills they are looking for</h3>
              <div class="chip-list">${job.skillsList.map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>
            </div>
          ` : ""}
        </div>

        <div class="job-apply-bar">
          <div id="apply-zone">
            ${renderApplyZone({ loggedIn, verified, canApply, alreadyApplied, expired })}
          </div>
          ${saveJobButtonHTML(job, { size: "lg" })}
          ${shareJobButtonHTML(job, { size: "lg" })}
        </div>
        ${!isOwner && !isAdmin ? `<div class="detail-report"><button class="btn btn--ghost btn--sm" data-report-job>${icons.flag} Report this job / employer</button></div>` : ""}
      </div>

      <div class="card employer-card${employerVerified ? " employer-card--verified" : " employer-card--unverified"}">
        <h2>${employerVerified ? icons.shield : icons.alert} About the employer</h2>
        <div class="employer-card__who">
          <span class="employer-card__avatar">${avatarHtml(job, { size: 56 })}</span>
          <span>${employerLinkHTML(job)}</span>
          ${verificationBadge(job.employer_verification_status)}
        </div>
        ${employerVerified
          ? `<p>${escape(employerName)} verified this business with ShiftHub: photos of the premises were sent in and reviewed by an admin. That confirms the business is real — still read the job details carefully and agree the hours and pay before you start.</p>`
          : `<p>${escape(employerName)} has not verified this business with ShiftHub yet, so we have not reviewed photos of the premises. The job itself was still checked by an admin before it was published. If anything feels wrong — especially being asked to pay a fee — report it below instead of going ahead.</p>`}
      </div>

      ${similar.length ? `
        <h2 class="similar-head">Similar jobs <span class="similar-head__count">${similar.length} more to explore</span></h2>
        <div class="job-grid">
          ${similar.map(jobCardHTML).join("")}
        </div>` : ""}
    </div>
  </section>`;
}

function renderApplyZone({ loggedIn, verified, canApply, alreadyApplied, expired }) {
  if (expired && !alreadyApplied) {
    return `
      <button class="btn btn--lg btn--closed" disabled>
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

  if (session.user.role !== "student") {
    return `<div class="badge badge--slate">Only students can apply</div>`;
  }

  if (alreadyApplied) {
    return `
      <button class="btn btn--lg btn--applied" disabled>
        ${icons.check} Already applied
      </button>
      <div class="text-sm text-muted mt-2">You've already submitted an application for this job.</div>
    `;
  }

  return `<button class="btn btn--primary btn--lg" data-apply>Apply now ${icons.arrowRight}</button>`;
}

function bind(job, alreadyApplied, id) {
  // Navigated job->job within the tick: don't attach this job's handler
  // to the new page's Apply button.
  const path = window.location.hash.replace(/^#/, "").split("?")[0];
  if (path !== `/jobs/${id}`) return;
  bindSaveJobButtons(document);
  bindShareJobButtons(document);
  document.querySelector("[data-report-job]")?.addEventListener("click", () => {
    try {
      sessionStorage.setItem("sh_contact_prefill", JSON.stringify({
        subject: "Report a job/employer",
        message: `I want to report the job "${job.title}" (job #${job.id}) by ${job.company_name || job.employer_name || "the employer"}. Reason: `,
      }));
    } catch {}
    window.location.hash = "#/contact";
  });
  const btn = document.querySelector("[data-apply]");
  if (!btn || !btn.isConnected || alreadyApplied) return;
  btn.addEventListener("click", () => openApplyModal(job));
}

function openApplyModal(job) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal apply-modal" data-modal>
        <div class="modal__head">
          <div>
            <h3 style="margin:0">Apply to ${escape(job.title)}</h3>
            <div class="text-muted text-sm">at ${escape(job.company_name || job.employer_name || "Employer")} — the employer will see your profile and resume with this application.</div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close aria-label="Close">${icons.x}</button>
        </div>
        <form data-apply-form>
          <div class="field">
            <label>Cover note (optional)</label>
            <textarea class="textarea" name="cover_note" maxlength="2000" placeholder="A few lines is enough — your availability, any similar work, and when you can start."></textarea>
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
          <button class="btn btn--lg btn--applied" disabled>
            ${icons.check} Already applied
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