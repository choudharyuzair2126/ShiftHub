import { api } from "../core/api.js";
import { session } from "../core/store.js";
import { icons } from "../core/icons.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { deadlineHtml, shareJobButtonHTML, bindShareJobButtons, employerLinkHTML } from "./jobs.view.js";
import { normalizePage } from "../core/format.js";

/* Home page, editorial marketplace layout:
   hero (copy + role CTAs + trust points | latest real jobs, offset)
   -> one stats band -> who it is for -> how it works
   -> verification/trust -> closing CTA.
   Numbers and job cards come only from the public API; nothing here
   is illustrative data. */

// Role-aware CTAs: admin only uses the panel; suspended/deactivated
// accounts go to their status page; signed-in users go to their
// dashboard; guests browse first, employers post.
function heroCTAs() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--lg">Go to account status</a>`;
  if (u?.is_deactivated) return `<a href="#/deactivated" class="btn btn--primary btn--lg">Reactivate account</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--lg">Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" class="btn btn--primary btn--lg">Post a job</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs</a>`;
  if (u) return `<a href="#/jobs" class="btn btn--primary btn--lg">Browse jobs</a>
          <a href="#/dashboard" class="btn btn--ghost btn--lg">Go to Dashboard</a>`;
  return `<a href="#/jobs" class="btn btn--primary btn--lg">Browse jobs</a>
          <a href="#/register" class="btn btn--ghost btn--lg">Post a job</a>`;
}
function bottomCTAs() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--lg">Go to account status</a>`;
  if (u?.is_deactivated) return `<a href="#/deactivated" class="btn btn--primary btn--lg">Reactivate account</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--lg">Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" class="btn btn--primary btn--lg">Post a job</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs</a>`;
  if (u) return `<a href="#/dashboard" class="btn btn--primary btn--lg">Go to Dashboard</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs</a>`;
  return `<a href="#/register" class="btn btn--primary btn--lg">Create a free account</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs first</a>`;
}
function postJobCTA() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--sm">Go to account status</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--sm">Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" class="btn btn--primary btn--sm">Post a job</a>`;
  if (u) return `<a href="#/dashboard" class="btn btn--primary btn--sm">Go to Dashboard</a>`;
  return `<a href="#/register" class="btn btn--primary btn--sm">Post a job</a>`;
}
function studentCTA() {
  const u = session.user;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--sm">Open Admin Panel</a>`;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--sm">Go to account status</a>`;
  return `<a href="#/jobs" class="btn btn--primary btn--sm">Browse jobs ${icons.arrowRight}</a>`;
}

// The one stats band. Values come only from /api/jobs/public-stats;
// until they arrive (or if they never do) the band shows dashes, and
// a failed fetch hides the band rather than inventing numbers.
function statsHTML(stats) {
  const v = stats
    ? [escapeHtml(stats.students), escapeHtml(stats.employers), escapeHtml(stats.active_jobs)]
    : ["—", "—", "—"];
  const item = (value, label) => `
    <div class="sh-stat">
      <span class="sh-stat__value">${value}</span>
      <span class="sh-stat__label">${label}</span>
    </div>`;
  return item(v[0], "Students ready to work")
    + item(v[1], "Local employers")
    + item(v[2], "Live jobs right now");
}

function sectionHead(kicker, title, lead = "") {
  return `
      <div class="sh-section__head">
        <p class="sh-kicker">${kicker}</p>
        <h2>${title}</h2>
        ${lead ? `<p class="sh-section__lead">${lead}</p>` : ""}
      </div>`;
}

export function homeView() {
  setTimeout(loadRealJobs, 0);
  const u = session.user;
  const latestLink = u?.role === "admin"
    ? `<a href="#/admin">Admin Panel</a>`
    : u?.is_suspended
      ? `<a href="#/suspended">Account status</a>`
      : `<a href="#/jobs">View all jobs ${icons.arrowRight}</a>`;
  return `
  <section class="sh-hero">
    <div class="container sh-hero__grid">
      <div class="sh-hero__copy">
        <p class="sh-kicker">Part-time jobs for students, in cities across Pakistan</p>
        <h1>Part-time work that fits around your classes.</h1>
        <p class="sh-hero__lead">ShiftHub lists part-time jobs from local businesses — cafes, shops, tuition centres, offices — in your own city, with the shift hours and pay stated up front. Every job is checked by an admin before it appears here, and employers who have verified their business carry a badge you can see before you apply.</p>
        <div class="sh-hero__cta">${heroCTAs()}</div>
        <ul class="sh-trustpoints">
          <li>${icons.shield}<span>Every job is admin-checked before it goes live</span></li>
          <li>${icons.clock}<span>Shift hours and pay are stated on the listing</span></li>
          <li>${icons.check}<span>Free for students — applying never costs a fee</span></li>
        </ul>
        <p class="sh-hero__note">If anyone asks you to pay for a job, report them.</p>
      </div>
      <aside class="sh-latest" aria-label="Latest jobs">
        <div class="sh-latest__head">
          <h2>Latest jobs</h2>
          ${latestLink}
        </div>
        <div id="home-jobs" aria-live="polite">
          <div class="sh-skeleton" aria-hidden="true">
            <span class="sh-skeleton__row"></span>
            <span class="sh-skeleton__row"></span>
            <span class="sh-skeleton__row"></span>
          </div>
          <p class="sh-latest__loading">Loading latest jobs…</p>
        </div>
      </aside>
    </div>
  </section>

  <section class="sh-stats-band" aria-label="ShiftHub in numbers">
    <div class="container">
      <div class="sh-stats" id="home-stats">${statsHTML(null)}</div>
    </div>
  </section>

  <section class="sh-section">
    <div class="container">
      ${sectionHead("Who ShiftHub is for", "One board, two sides of the counter")}
      <div class="sh-audiences">
        <article class="sh-audience">
          <p class="sh-audience__kicker">${icons.users} For students</p>
          <h3>See what is open near you before you spend a bus fare</h3>
          <p>Most part-time work is found by walking shop to shop or through word of mouth. Here the openings, shift times and pay are listed in one place, so you can judge a job before you travel to it.</p>
          <ul class="sh-checklist">
            <li>${icons.pin}<span>Filter by your city, shift time, category and minimum pay.</span></li>
            <li>${icons.clock}<span>Morning, evening, weekend and flexible shifts, stated on every listing.</span></li>
            <li>${icons.doc}<span>Keep your resume on your profile and apply without re-uploading it each time.</span></li>
            <li>${icons.bookmark}<span>Save jobs you like and come back to them before the deadline.</span></li>
          </ul>
          <div class="sh-audience__cta">${studentCTA()}</div>
        </article>
        <article class="sh-audience">
          <p class="sh-audience__kicker">${icons.building} For local businesses</p>
          <h3>Post the shift once, instead of a notice in the window</h3>
          <p>Cafes, shops and tuition centres often need someone for a few hours a day, and students nearby are looking for exactly that.</p>
          <dl class="sh-facts">
            <div><dt>2–5 photos</dt><dd>of your shop or cafe verify your business — a registration number is optional</dd></div>
            <div><dt>One post</dt><dd>written in plain words: hours, pay and what the work involves</dd></div>
            <div><dt>No CNIC</dt><dd>ever asked of you, or of the students who apply</dd></div>
            <div><dt>Admin-checked</dt><dd>before your job goes live, usually with nothing to change</dd></div>
          </dl>
          <p class="sh-audience__foot">${icons.chat}<span>See who applied, open their resume, and message them inside ShiftHub.</span></p>
          <div class="sh-audience__cta">${postJobCTA()}</div>
        </article>
      </div>
    </div>
  </section>

  <section class="sh-section sh-section--ruled">
    <div class="container">
      ${sectionHead("How it works", "From sign-up to your first shift",
        "Three steps, with a human check in the middle — so what you apply to is real.")}
      <ol class="sh-steps">
        ${step(1, "Make a profile",
          "Students add their city, skills, availability and resume. Employers add their business details. Either side can verify who they are — a student ID card for students, photos of the business for employers. No CNIC is ever asked for.")}
        ${step(2, "Jobs are checked first",
          "A new job does not go live straight away. An admin reads it first and publishes it, or sends it back to the employer with a reason to fix. What you see on the jobs page has passed that check.")}
        ${step(3, "Apply and talk here",
          "Apply with a short cover note and track the reply from your dashboard. Messages with the employer stay inside ShiftHub, so there is a record of what was agreed.")}
      </ol>
    </div>
  </section>

  <section class="sh-section sh-section--ruled">
    <div class="container sh-verify">
      <div class="sh-verify__intro">
        <p class="sh-kicker">Verification</p>
        <h2>How you know a job is real</h2>
        <p>Anyone can claim to be hiring. ShiftHub puts two checks between a job post and a student: the employer's identity, and an admin reading the job before it is published.</p>
        <p class="sh-verify__more"><a href="#/about">Read how verification and safety work ${icons.arrowRight}</a></p>
      </div>
      <ul class="sh-verify__list">
        <li>${icons.shield}<div><h3>Verified Employer badge</h3>
          <p>The business sent photos of its premises and an admin reviewed them. Students who verify with a student ID or enrollment proof carry a Verified Student badge the same way.</p></div></li>
        <li>${icons.alert}<div><h3>Not Verified means exactly that</h3>
          <p>Unverified employers can still post, but every listing shows a clear Not Verified warning. Apply carefully, meet at the business address, and never pay a fee to anyone.</p></div></li>
        <li>${icons.check}<div><h3>Admin approval before a job goes live</h3>
          <p>New and edited jobs stay hidden until an admin publishes them. Jobs that look wrong are rejected with a reason the employer has to fix first.</p></div></li>
        <li>${icons.doc}<div><h3>Your documents stay private</h3>
          <p>Student IDs and business photos are visible only to you and the admin reviewing them. Resumes are visible only to employers whose jobs you applied to.</p></div></li>
      </ul>
    </div>
  </section>

  <section class="sh-section">
    <div class="container">
      <div class="sh-cta">
        <div class="sh-cta__copy">
          <h2>Looking for work, or for someone to hire?</h2>
          <p>Browse what is open in your city, or create an account and post a shift. It takes a few minutes either way.</p>
        </div>
        <div class="sh-cta__actions">${bottomCTAs()}</div>
      </div>
    </div>
  </section>
  `;
}

function step(n, title, desc) {
  return `
  <li class="sh-step">
    <span class="sh-step__n" aria-hidden="true">${n}</span>
    <h3>${title}</h3>
    <p>${desc}</p>
  </li>`;
}

function jobCardHTML(j, isAdmin) {
  return `
      <article class="sh-job">
        <div class="sh-job__main">
          ${avatarHtml(j, { size: 42 })}
          <div class="sh-job__body">
            <h3 class="sh-job__title">${isAdmin ? escapeHtml(j.title) : `<a href="#/jobs/${escapeHtml(j.id)}">${escapeHtml(j.title)}</a>`}</h3>
            <p class="sh-job__employer">${employerLinkHTML(j)}</p>
            <p class="sh-job__facts">
              <span>${icons.pin}${escapeHtml(j.city)}</span>
              ${j.shift ? `<span>${icons.clock}${escapeHtml(j.shift)}</span>` : ""}
            </p>
            <p class="sh-job__badge">${verificationBadge(j.employer_verification_status)}</p>
          </div>
          ${j.pay ? `<p class="sh-job__pay">${escapeHtml(j.pay)}</p>` : ""}
        </div>
        <div class="sh-job__foot">
          <span class="sh-job__foot-left">${deadlineHtml(j)}<span class="badge badge--brand">${escapeHtml(j.category || "General")}</span></span>
          <span class="sh-job__actions">${saveJobButtonHTML(j)}${shareJobButtonHTML(j)}</span>
        </div>
      </article>`;
}

function loadRealJobs() {
  const jobsEl = document.getElementById("home-jobs");
  const statsEl = document.getElementById("home-stats");
  if (!jobsEl && !statsEl) return;
  // Stats and jobs paint independently as each settles: a slow or
  // broken endpoint must not hold up / blank the other. Captured elements
  // are checked isConnected so a stale home render never paints over a
  // newer page.
  if (statsEl) {
    api.get("/api/jobs/public-stats").then(stats => {
      if (!stats) return;
      if (statsEl.isConnected) statsEl.innerHTML = statsHTML(stats);
    }).catch(() => {
      if (statsEl.isConnected) statsEl.closest(".sh-stats-band")?.style.setProperty("display", "none");
    });
  }
  if (jobsEl) {
    api.get("/api/jobs?limit=3").then(data => {
      const jobs = normalizePage(data, { keys: ["jobs"], limit: 3 }).rows;
      if (!jobsEl.isConnected) return;
      const isAdmin = session.user?.role === "admin";
      jobsEl.innerHTML = jobs.length
        ? jobs.map(j => jobCardHTML(j, isAdmin)).join("")
        : `<div class="empty sh-latest__empty">
             <div class="empty__icon">${icons.briefcase}</div>
             <h3>No jobs posted yet</h3>
             <p>Employers: post the first job and students will see it here after admin approval.</p>
             <div class="mt-3">${postJobCTA()}</div>
           </div>`;
      bindSaveJobButtons(jobsEl);
      bindShareJobButtons(jobsEl);
    }).catch(() => {
      if (jobsEl.isConnected) jobsEl.innerHTML = `<p class="sh-latest__error">Could not load jobs right now. ${session.user?.role === "admin" ? `<a href="#/admin">Open Admin Panel</a>` : session.user?.is_suspended ? `<a href="#/suspended">Go to account status</a>` : `<a href="#/jobs">Browse jobs</a>`}</p>`;
    });
  }
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
