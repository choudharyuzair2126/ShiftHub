import { session } from "../core/store.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { jobCardHTML, bindShareJobButtons } from "./jobs.view.js";
import { icons } from "../core/icons.js";

// Public employer profile: #/employers/{id}
// GET /api/employers/{id} -> {id, company_name, full_name, city, bio,
// verification_status, member_since, has_avatar, jobs: [JobOut]}

function notFoundCTAs() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary mt-4">Go to account status</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary mt-4">Open Admin Panel</a>`;
  if (u) return `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a> <a href="#/dashboard" class="btn btn--ghost mt-4">Go to Dashboard</a>`;
  return `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a> <a href="#/" class="btn btn--ghost mt-4">Go home</a>`;
}

function emptyState(icon, title, message) {
  return `<div class="container section sh-profile"><div class="empty sh-empty"><div class="empty__icon">${icon}</div><h3>${escape(title)}</h3><p>${escape(message)}</p><div class="sh-empty__cta">${notFoundCTAs()}</div></div></div>`;
}

function memberSinceLabel(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ""));
  if (!m) return "";
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(d.getTime()) || d.getMonth() !== Number(m[2]) - 1) return "";
  return d.toLocaleDateString("en-GB", { month: "short", year: "numeric" }); // "Jan 2025"
}

export async function employerProfileView(ctx) {
  const id = Number(ctx.params.id);
  if (!id || Number.isNaN(id) || id < 1) {
    return emptyState(icons.search, "Employer not found", "The employer you're looking for doesn't exist.");
  }

  let employer;
  try {
    employer = await jobsVM.employer(id);
  } catch (e) {
    if (e.status === 404) {
      return emptyState(icons.search, "Employer not found", "The employer you're looking for doesn't exist.");
    }
    return emptyState(icons.alert, "Could not load this employer", e.message || "Please try again in a moment.");
  }

  const name = employer.company_name || employer.full_name || "Employer";
  const memberSince = memberSinceLabel(employer.member_since);
  const jobs = Array.isArray(employer.jobs) ? employer.jobs : [];
  const isAdmin = session.user?.role === "admin";

  setTimeout(() => {
    // Only bind if still on this profile (cards may have been replaced).
    const path = window.location.hash.replace(/^#/, "").split("?")[0];
    if (path !== `/employers/${id}`) return;
    bindSaveJobButtons(document);
    bindShareJobButtons(document);
  }, 0);

  const verified = employer.verification_status === "verified";
  const stat = (icon, label, value, cls = "") =>
    `<div class="sh-profile__stat ${cls}"><dt>${icon}${label}</dt><dd>${escape(value)}</dd></div>`;
  return `
  <section class="section sh-profile">
    <div class="container sh-profile__wrap">
      ${isAdmin ? `<a href="#/admin" class="sh-back">${icons.arrowRight} Back to Admin Panel</a>` : `<a href="#/jobs" class="sh-back">${icons.arrowRight} Back to jobs</a>`}

      <header class="sh-profile__head">
        <span class="sh-profile__avatar">${avatarHtml(employer, { size: 88 })}</span>
        <div class="sh-profile__id">
          <p class="sh-eyebrow">Employer</p>
          <h1>${escape(name)}</h1>
          ${employer.company_name && employer.full_name && employer.full_name !== employer.company_name
            ? `<p class="sh-profile__sub">${escape(employer.full_name)}</p>` : ""}
          <div class="sh-profile__badge">${verificationBadge(employer.verification_status)}</div>
        </div>
      </header>

      <dl class="sh-profile__stats">
        ${stat(icons.briefcase, "Jobs listed", String(jobs.length))}
        ${employer.city ? stat(icons.pin, "Location", employer.city) : ""}
        ${memberSince ? stat(icons.calendar, "On ShiftHub since", memberSince) : ""}
        ${stat(icons.shield, "Verification", verified ? "Verified" : "Not verified",
               verified ? "sh-profile__stat--verified" : "sh-profile__stat--unverified")}
      </dl>

      ${verified
        ? `<div class="pg-alert sh-alert sh-alert--verified">${icons.shield}<p><b>Verified employer.</b> This business sent photos of its premises and a ShiftHub admin reviewed them. Jobs below were also checked by an admin before they were published.</p></div>`
        : `<div class="pg-alert sh-alert">${icons.alert}<p><b>This employer is not verified by ShiftHub yet.</b> We have not reviewed photos of the business, although each job below was checked by an admin before it was published. Apply carefully, meet at the business address, and do not pay any fee to anyone.</p></div>`}

      ${employer.bio ? `<section class="sh-profile__about"><h2>${icons.building} About</h2><p>${escape(employer.bio)}</p></section>` : ""}

      <section class="sh-profile__jobs">
        <h2 class="sh-similar__head">Jobs from ${escape(name)}${jobs.length ? ` <span>${jobs.length} listed</span>` : ""}</h2>
        ${jobs.length
          ? `<div class="sh-job-list">${jobs.map(jobCardHTML).join("")}</div>`
          : `<div class="empty sh-empty"><div class="empty__icon sh-empty__icon">${icons.briefcase}</div><h3>No jobs listed right now</h3><p>Check back later${isAdmin ? "." : ", or browse other jobs."}</p><div class="sh-empty__cta">${isAdmin ? `<a href="#/admin" class="btn btn--primary">Open Admin Panel</a>` : `<a href="#/jobs" class="btn btn--primary">${icons.search} Browse jobs</a>`}</div></div>`}
      </section>
    </div>
  </section>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>\"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
