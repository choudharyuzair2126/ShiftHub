import { api } from "../core/api.js";
import { session } from "../core/store.js";
import { icons } from "../core/icons.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { deadlineHtml, shareJobButtonHTML, bindShareJobButtons, employerLinkHTML } from "./jobs.view.js";
import { normalizePage } from "../core/format.js";

// Role-aware CTAs (M1): admin only uses the panel; signed-in users go to
// their dashboard; guests browse first, employers post.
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
  const primary = `class="btn btn--lg btn--cta-primary"`;
  const ghost = `class="btn btn--lg btn--cta-ghost"`;
  if (u?.is_suspended) return `<a href="#/suspended" ${primary}>Go to account status</a>`;
  if (u?.is_deactivated) return `<a href="#/deactivated" ${primary}>Reactivate account</a>`;
  if (u?.role === "admin") return `<a href="#/admin" ${primary}>Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" ${primary}>Post a job</a>
          <a href="#/jobs" ${ghost}>Browse jobs</a>`;
  if (u) return `<a href="#/dashboard" ${primary}>Go to Dashboard</a>
          <a href="#/jobs" ${ghost}>Browse jobs</a>`;
  return `<a href="#/register" ${primary}>Create a free account</a>
          <a href="#/jobs" ${ghost}>Browse jobs first</a>`;
}
function postJobCTA() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--sm mt-3">Go to account status</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--sm mt-3">Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" class="btn btn--primary btn--sm mt-3">Post a job</a>`;
  if (u) return `<a href="#/dashboard" class="btn btn--primary btn--sm mt-3">Go to Dashboard</a>`;
  return `<a href="#/register" class="btn btn--primary btn--sm mt-3">Post a job</a>`;
}

// Real-stats band card (numbers come only from /api/jobs/public-stats).
function statCard(cls, icon, value, label) {
  return `<div class="vh-stat vh-stat--${cls}">
      <span class="vh-stat__disc" aria-hidden="true">${icon}</span>
      <span class="vh-stat__text"><b>${value}</b><span>${label}</span></span>
    </div>`;
}
function statsHTML(stats) {
  const v = stats
    ? [escapeHtml(stats.students), escapeHtml(stats.employers), escapeHtml(stats.active_jobs)]
    : ["—", "—", "—"];
  return statCard("indigo", icons.users, v[0], "Students ready to work")
    + statCard("teal", icons.building, v[1], "Local employers")
    + statCard("orange", icons.briefcase, v[2], "Live jobs right now");
}
// Compact stat chips floating on the hero visual — same real numbers.
function statChipsHTML(stats) {
  return `<span class="vh-chip vh-chip--indigo">${icons.users}<b>${escapeHtml(stats.students)}</b> students</span>
    <span class="vh-chip vh-chip--teal">${icons.building}<b>${escapeHtml(stats.employers)}</b> employers</span>
    <span class="vh-chip vh-chip--orange">${icons.briefcase}<b>${escapeHtml(stats.active_jobs)}</b> live jobs</span>`;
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
  <section class="hero home-hero">
    <div class="container hero__grid">
      <div class="vh-hero__copy">
        <div class="pg-eyebrow vh-eyebrow">${icons.pin} Part-time work for students</div>
        <h1>Work that fits around your <span class="hl">classes</span>.</h1>
        <p class="hero__lead">ShiftHub lists part-time jobs from local businesses — cafes, shops, tuition centres, offices — in your own city, with the shift hours and pay stated up front. Every job is checked by an admin before it appears here, and employers who have verified their business carry a badge you can see before you apply.</p>
        <div class="hero__cta">
          ${heroCTAs()}
        </div>
        <ul class="vh-trustpoints">
          <li>${icons.shield}<span>Every job admin-checked before it goes live</span></li>
          <li>${icons.clock}<span>Shift hours &amp; pay stated up front</span></li>
          <li>${icons.check}<span>Free for students — applying never costs a fee</span></li>
        </ul>
        <p class="home-hero__note">If anyone asks you to pay for a job, report them.</p>
      </div>
      <div class="vh-visual">
        <span class="vh-blob vh-blob--a" aria-hidden="true"></span>
        <span class="vh-blob vh-blob--b" aria-hidden="true"></span>
        <span class="vh-ring" aria-hidden="true"></span>
        <span class="vh-float vh-float--shield" aria-hidden="true">${icons.shield}<span>Admin-checked jobs</span></span>
        <aside class="home-latest" aria-label="Latest jobs">
          <div class="home-latest__head">
            <h2>${icons.briefcase} Latest jobs</h2>
            ${latestLink}
          </div>
          <div id="home-jobs">
            <p class="text-muted text-sm" style="padding:1rem 0">Loading latest jobs…</p>
          </div>
        </aside>
        <div class="vh-chips" id="home-stats-chips" aria-label="ShiftHub in numbers"></div>
      </div>
    </div>
  </section>

  <section class="vh-band" aria-label="ShiftHub in numbers">
    <div class="container">
      <div class="vh-stats" id="home-stats">${statsHTML(null)}</div>
    </div>
  </section>

  <section class="home-section vh-how">
    <div class="container">
      <div class="home-section__head vh-head">
        <div class="pg-eyebrow vh-eyebrow">${icons.arrowRight} How it works</div>
        <h2>From sign-up to your <span class="hl">first shift</span></h2>
        <p>Three steps, with a human check in the middle — so what you apply to is real.</p>
      </div>
      <ol class="home-steps">
        ${step("Step 1", "Make a profile", icons.users, "indigo",
          "Students add their city, skills, availability and resume. Employers add their business details. Either side can verify who they are — a student ID card for students, photos of the business for employers. No CNIC is ever asked for.")}
        ${step("Step 2", "Jobs are checked first", icons.shield, "teal",
          "A new job does not go live straight away. An admin reads it first and publishes it, or sends it back to the employer with a reason to fix. What you see on the jobs page has passed that check.")}
        ${step("Step 3", "Apply and talk here", icons.chat, "orange",
          "Apply with a short cover note and track the reply from your dashboard. Messages with the employer stay inside ShiftHub, so there is a record of what was agreed.")}
      </ol>
    </div>
  </section>

  <section class="home-section home-section--soft vh-audiences-sec">
    <div class="container">
      <div class="home-section__head vh-head">
        <div class="pg-eyebrow vh-eyebrow">${icons.users} Who ShiftHub is for</div>
        <h2>Built for both sides of the <span class="hl">counter</span></h2>
      </div>
      <div class="home-audiences">
        <div class="home-audience home-audience--student">
          <div class="home-audience__disc" aria-hidden="true">${icons.users}</div>
          <h3>If you are a student</h3>
          <p>Most part-time work is found by walking shop to shop or through word of mouth. Here you can see what is actually open near you, and when the shifts are, before you spend a bus fare.</p>
          <ul class="vh-checklist">
            <li>${icons.pin}<span>Filter by your city, shift time, category and minimum pay.</span></li>
            <li>${icons.clock}<span>Morning, evening, weekend and flexible shifts, stated on every listing.</span></li>
            <li>${icons.doc}<span>Keep your resume on your profile and apply without re-uploading it each time.</span></li>
            <li>${icons.bookmark}<span>Save jobs you like and come back to them before the deadline.</span></li>
          </ul>
          ${u?.role === "admin"
            ? `<a href="#/admin" class="btn btn--primary btn--sm">Open Admin Panel</a>`
            : u?.is_suspended
              ? `<a href="#/suspended" class="btn btn--primary btn--sm">Go to account status</a>`
              : `<a href="#/jobs" class="btn btn--primary btn--sm">Browse jobs ${icons.arrowRight}</a>`}
        </div>
        <div class="home-audience home-audience--business">
          <div class="home-audience__disc" aria-hidden="true">${icons.building}</div>
          <h3>If you run a local business</h3>
          <p>Cafes, shops and tuition centres often need someone for a few hours a day, and students nearby are looking for exactly that. Post the shift once instead of putting a notice in the window.</p>
          <ul class="vh-metrics">
            <li><b>2–5</b><span>photos of your shop or cafe verify your business — a registration number is optional</span></li>
            <li><b>1 post</b><span>written in plain words: hours, pay and what the work involves</span></li>
            <li><b>0 CNIC</b><span>ever asked of you or of the students who apply</span></li>
            <li><b>Checked</b><span>by an admin before your job goes live, usually with nothing to change</span></li>
          </ul>
          <p class="vh-audience__foot">${icons.chat}<span>See who applied, open their resume, and message them inside ShiftHub.</span></p>
          ${postJobCTA()}
        </div>
      </div>
    </div>
  </section>

  <section class="home-section vh-trust-sec">
    <div class="container home-trust">
      <div class="vh-trust__intro">
        <div class="pg-eyebrow vh-eyebrow">${icons.shield} Verification</div>
        <h2>How you know a job is <span class="hl">real</span></h2>
        <p>Anyone can claim to be hiring. ShiftHub puts two checks between a job post and a student: the employer's identity, and an admin reading the job before it is published.</p>
        <div class="vh-shield-visual" aria-hidden="true">
          <span class="vh-shield-visual__ring"></span>
          <span class="vh-shield-visual__disc">${icons.shield}</span>
          <span class="vh-shield-visual__tag vh-shield-visual__tag--a">${icons.check} Verified Employer</span>
          <span class="vh-shield-visual__tag vh-shield-visual__tag--b">${icons.check} Verified Student</span>
        </div>
        <p><a href="#/about">Read how verification and safety work ${icons.arrowRight}</a></p>
      </div>
      <ul class="home-trust__list">
        <li class="vh-trust-card vh-trust-card--indigo">${icons.shield}<div><b>Verified Employer badge</b>
          <span>The business sent photos of its premises and an admin reviewed them. Students who verify with a student ID or enrollment proof carry a Verified Student badge the same way.</span></div></li>
        <li class="vh-trust-card vh-trust-card--orange">${icons.alert}<div><b>Not Verified means exactly that</b>
          <span>Unverified employers can still post, but every listing shows a clear Not Verified warning. Apply carefully, meet at the business address, and never pay a fee to anyone.</span></div></li>
        <li class="vh-trust-card vh-trust-card--teal">${icons.check}<div><b>Admin approval before a job goes live</b>
          <span>New and edited jobs stay hidden until an admin publishes them. Jobs that look wrong are rejected with a reason the employer has to fix first.</span></div></li>
        <li class="vh-trust-card vh-trust-card--violet">${icons.doc}<div><b>Your documents stay private</b>
          <span>Student IDs and business photos are visible only to you and the admin reviewing them. Resumes are visible only to employers whose jobs you applied to.</span></div></li>
      </ul>
    </div>
  </section>

  <section class="home-section vh-cta-sec">
    <div class="container">
      <div class="home-cta">
        <span class="vh-cta__ring vh-cta__ring--a" aria-hidden="true"></span>
        <span class="vh-cta__ring vh-cta__ring--b" aria-hidden="true"></span>
        <div>
          <h2>Looking for work, or for someone to hire?</h2>
          <p>Browse what is open in your city, or create an account and post a shift. It takes a few minutes either way.</p>
        </div>
        <div class="home-cta__actions">
          ${bottomCTAs()}
        </div>
      </div>
    </div>
  </section>
  `;
}

function step(n, title, icon, cls, desc) {
  return `
  <li class="home-step home-step--${cls}">
    <div class="home-step__top">
      <div class="home-step__n" aria-label="${n}">${n.replace("Step ","")}</div>
      <span class="home-step__icon" aria-hidden="true">${icon}</span>
    </div>
    <h3>${title}</h3>
    <p>${desc}</p>
  </li>`;
}
function loadRealJobs() {
  const jobsEl = document.getElementById("home-jobs");
  const statsEl = document.getElementById("home-stats");
  const chipsEl = document.getElementById("home-stats-chips");
  if (!jobsEl && !statsEl) return;
  // Stats and jobs paint independently as each settles (M7): a slow or
  // broken endpoint must not hold up / blank the other. Captured elements
  // are checked isConnected so a stale home render never paints over a
  // newer page.
  if (statsEl) {
    api.get("/api/jobs/public-stats").then(stats => {
      if (!stats) return;
      if (statsEl.isConnected) statsEl.innerHTML = statsHTML(stats);
      if (chipsEl?.isConnected) chipsEl.innerHTML = statChipsHTML(stats);
    }).catch(() => {
      if (statsEl.isConnected) statsEl.closest(".vh-band")?.style.setProperty("display", "none");
    });
  }
  if (jobsEl) {
    api.get("/api/jobs?limit=3").then(data => {
      const jobs = normalizePage(data, { keys: ["jobs"], limit: 3 }).rows;
      if (!jobsEl.isConnected) return;
      const isAdmin = session.user?.role === "admin";
      const accents = ["indigo", "teal", "orange"];
      jobsEl.innerHTML = jobs.length ? jobs.map((j, i) => `
      <article class="home-job home-job--${accents[i % accents.length]}">
        <div class="home-job__top">
          ${avatarHtml(j, { size: 42 })}
          <div style="min-width:0">
            <div class="home-job__title">${isAdmin ? escapeHtml(j.title) : `<a href="#/jobs/${escapeHtml(j.id)}">${escapeHtml(j.title)}</a>`}</div>
            <div class="home-job__meta">${employerLinkHTML(j)}</div>
            <div class="home-job__facts">
              <span>${icons.pin}${escapeHtml(j.city)}</span>
              ${j.shift ? `<span>${icons.clock}${escapeHtml(j.shift)}</span>` : ""}
            </div>
            <div class="mt-2">${verificationBadge(j.employer_verification_status)}</div>
          </div>
          ${j.pay ? `<div class="home-job__pay">${escapeHtml(j.pay)}</div>` : ""}
        </div>
        <div class="home-job__row">
          <span class="home-job__row-left">${deadlineHtml(j)}<span class="badge badge--brand">${escapeHtml(j.category || "General")}</span></span>
          ${saveJobButtonHTML(j)}
          ${shareJobButtonHTML(j)}
        </div>
      </article>`).join("")
      : `<div class="home-latest__empty">
           <div class="vh-empty-art" aria-hidden="true">
             <span class="vh-empty-art__ring"></span>
             <span class="vh-empty-art__disc vh-empty-art__disc--main">${icons.briefcase}</span>
             <span class="vh-empty-art__disc vh-empty-art__disc--a">${icons.users}</span>
             <span class="vh-empty-art__disc vh-empty-art__disc--b">${icons.shield}</span>
             <span class="vh-empty-art__disc vh-empty-art__disc--c">${icons.pin}</span>
           </div>
           <h3>No jobs posted yet</h3>
           <p class="text-muted text-sm">Employers: post the first job and students will see it here after admin approval.</p>
           ${postJobCTA()}
         </div>`;
      bindSaveJobButtons(jobsEl);
      bindShareJobButtons(jobsEl);
    }).catch(() => {
      if (jobsEl.isConnected) jobsEl.innerHTML = `<p class="text-muted text-sm" style="padding:1rem 0">Could not load jobs right now. ${session.user?.role === "admin" ? `<a href="#/admin">Open Admin Panel</a>` : session.user?.is_suspended ? `<a href="#/suspended">Go to account status</a>` : `<a href="#/jobs">Browse jobs</a>`}</p>`;
    });
  }
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
