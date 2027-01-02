import { session } from "../core/store.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { jobCardHTML, bindShareJobButtons } from "./jobs.view.js";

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
  return `<div class="container section"><div class="empty"><div class="empty__icon">${icon}</div><h3>${escape(title)}</h3><p>${escape(message)}</p><div class="flex gap-2" style="justify-content:center;flex-wrap:wrap">${notFoundCTAs()}</div></div></div>`;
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
  if (!Number.isInteger(id) || id < 1) {
    return emptyState("🔍", "Employer not found", "The employer you're looking for doesn't exist.");
  }

  let employer;
  try {
    employer = await jobsVM.employer(id);
  } catch (e) {
    if (e.status === 404) {
      return emptyState("🔍", "Employer not found", "The employer you're looking for doesn't exist.");
    }
    return emptyState("⚠️", "Could not load this employer", e.message || "Please try again in a moment.");
  }

  const name = employer.company_name || employer.full_name || "Employer";
  const memberSince = memberSinceLabel(employer.member_since);
  const jobs = Array.isArray(employer.jobs) ? employer.jobs : [];
  // Backend pages jobs (default 50) and reports jobs_total/has_more:
  // label with the real total, note when only the first page shows.
  const jobsTotal = employer.jobs_total != null
      && Number.isFinite(Number(employer.jobs_total))
    ? Number(employer.jobs_total) : jobs.length;
  const isAdmin = session.user?.role === "admin";

  setTimeout(() => {
    // Only bind if still on this profile (cards may have been replaced).
    const path = window.location.hash.replace(/^#/, "").split("?")[0];
    if (path !== `/employers/${id}`) return;
    bindSaveJobButtons(document);
    bindShareJobButtons(document);
  }, 0);

  return `
  <section class="section">
    <div class="container" style="max-width:960px">
      ${isAdmin ? `<a href="#/admin" class="text-sm">← Back to Admin Panel</a>` : `<a href="#/jobs" class="text-sm">← Back to jobs</a>`}
      <div class="card mt-4" style="padding:2rem">
        <div style="display:flex;gap:1.25rem;align-items:flex-start;flex-wrap:wrap">
          ${avatarHtml(employer, { size: 84 })}
          <div style="flex:1;min-width:220px">
            <h1 style="margin:.25rem 0">${escape(name)}</h1>
            ${employer.company_name && employer.full_name && employer.full_name !== employer.company_name
              ? `<div class="text-muted">${escape(employer.full_name)}</div>` : ""}
            <div class="mt-2">${verificationBadge(employer.verification_status)}</div>
            <div class="card__meta mt-2">
              ${employer.city ? `<span>📍 ${escape(employer.city)}</span>` : ""}
              ${memberSince ? `<span>🗓 Member since ${escape(memberSince)}</span>` : ""}
              <span>💼 ${jobsTotal} ${jobsTotal === 1 ? "job" : "jobs"} listed${jobsTotal > jobs.length ? ` (showing first ${jobs.length})` : ""}</span>
            </div>
            ${employer.verification_status !== "verified" ? `<p class="text-sm mt-2" style="color:var(--accent-600)">⚠ This employer is not verified by ShiftHub yet. Apply carefully and do not pay any fee to anyone.</p>` : ""}
          </div>
        </div>
        ${employer.bio ? `<h3 class="mt-6">About</h3><p style="white-space:pre-wrap">${escape(employer.bio)}</p>` : ""}
      </div>

      <h2 class="mt-6">Jobs from ${escape(name)}</h2>
      ${jobs.length
        ? `<div class="grid grid--3 mt-4">${jobs.map(jobCardHTML).join("")}</div>`
        : `<div class="empty mt-4"><div class="empty__icon">📭</div><h3>No jobs listed right now</h3><p>Check back later${isAdmin ? "." : ", or browse other jobs."}</p>${isAdmin ? `<a href="#/admin" class="btn btn--primary mt-4">Open Admin Panel</a>` : `<a href="#/jobs" class="btn btn--primary mt-4">Browse jobs</a>`}</div>`}
    </div>
  </section>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>\"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
