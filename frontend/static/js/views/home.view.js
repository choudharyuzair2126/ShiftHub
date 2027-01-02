import { api } from "../core/api.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { deadlineHtml, shareJobButtonHTML, bindShareJobButtons, employerLinkHTML } from "./jobs.view.js";
import { normalizePage } from "../core/format.js";

// Role-aware CTAs (M1): admin only uses the panel; signed-in users go to
// their dashboard; guests register.
function heroCTAs() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--lg">Go to account status</a>`;
  if (u?.is_deactivated) return `<a href="#/deactivated" class="btn btn--primary btn--lg">Reactivate account</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--lg">Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" class="btn btn--primary btn--lg">Post a job</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs →</a>`;
  if (u) return `<a href="#/dashboard" class="btn btn--primary btn--lg">Go to Dashboard</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs →</a>`;
  return `<a href="#/register" class="btn btn--primary btn--lg">Get started free</a>
          <a href="#/jobs" class="btn btn--ghost btn--lg">Browse jobs →</a>`;
}
function bottomCTAs() {
  const u = session.user;
  const primary = `class="btn btn--lg" style="background:#fff;color:var(--brand-700)"`;
  const ghost = `class="btn btn--lg" style="background:rgba(255,255,255,.15);color:#fff"`;
  if (u?.is_suspended) return `<a href="#/suspended" ${primary}>Go to account status</a>`;
  if (u?.is_deactivated) return `<a href="#/deactivated" ${primary}>Reactivate account</a>`;
  if (u?.role === "admin") return `<a href="#/admin" ${primary}>Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" ${primary}>Post a job</a>
          <a href="#/jobs" ${ghost}>Explore jobs</a>`;
  if (u) return `<a href="#/dashboard" ${primary}>Go to Dashboard</a>
          <a href="#/jobs" ${ghost}>Explore jobs</a>`;
  return `<a href="#/register" ${primary}>Create free account</a>
          <a href="#/jobs" ${ghost}>Explore jobs</a>`;
}
function postJobCTA() {
  const u = session.user;
  if (u?.is_suspended) return `<a href="#/suspended" class="btn btn--primary btn--sm mt-3">Go to account status</a>`;
  if (u?.role === "admin") return `<a href="#/admin" class="btn btn--primary btn--sm mt-3">Open Admin Panel</a>`;
  if (u?.role === "employer") return `<a href="#/dashboard" class="btn btn--primary btn--sm mt-3">Post a job</a>`;
  if (u) return `<a href="#/dashboard" class="btn btn--primary btn--sm mt-3">Go to Dashboard</a>`;
  return `<a href="#/register" class="btn btn--primary btn--sm mt-3">Post a job</a>`;
}

export function homeView() {
  setTimeout(loadRealJobs, 0);
  return `
  <section class="hero">
    <div class="container hero__grid">
      <div>
        <div class="hero__eyebrow"><span class="dot"></span> Now live in Sahiwal & nearby cities</div>
        <h1>Find <span class="grad">part-time jobs</span> that fit your student life.</h1>
        <p class="hero__lead">ShiftHub connects university and hostel students with trusted local businesses — cafes, shops, tuition centers — with AI-powered job matching and instant applications.</p>
        <div class="hero__cta">
          ${heroCTAs()}
        </div>
        <div class="hero__stats" id="home-stats">
          <div class="hero__stat"><b>—</b><span>Students ready to work</span></div>
          <div class="hero__stat"><b>—</b><span>Local employers</span></div>
          <div class="hero__stat"><b>—</b><span>Live jobs</span></div>
        </div>
      </div>
      <div class="hero__visual" id="home-jobs">
        <div class="mock-card"><div class="text-muted text-sm">Loading latest jobs…</div></div>
      </div>
    </div>
  </section>

  <section class="section">
    <div class="container">
      <div class="text-center mb-6">
        <div class="badge badge--brand">Why ShiftHub</div>
        <h2 class="mt-4">Built for students. Loved by employers.</h2>
        <p style="max-width:560px;margin:auto">Everything you need to find, apply, and land the right part-time job — with an AI assistant by your side.</p>
      </div>
      <div class="grid grid--3">
        ${feature("🎯", "AI Job Matching", "We calculate a real match score from your skills, city, and availability.")}
        ${feature("🤖", "Virtual Assistant", "Ask our Gemini-powered chatbot anything about jobs or applications.")}
        ${feature("📍", "City-Based Listings", "Only see jobs near you — no more scrolling through irrelevant posts.")}
        ${feature("📄", "Resume Upload", "Store your CV once and apply to any job in seconds.")}
        ${feature("✉️", "Email Verified", "Secure signups with email verification and password reset.")}
        ${feature("⚡", "Instant Apply", "One-click applications with a personalized cover note.")}
      </div>
    </div>
  </section>

  <section class="section" style="background:var(--c-bg-soft)">
    <div class="container">
      <div class="text-center mb-6">
        <div class="badge badge--mint">How it works</div>
        <h2 class="mt-4">Three steps to your next shift.</h2>
      </div>
      <div class="grid grid--3">
        ${step("01", "Create your profile", "Sign up as a student or employer. Verify your email and add your details.")}
        ${step("02", "Get matched", "Our AI ranks jobs based on your skills, city, and availability.")}
        ${step("03", "Apply & get hired", "Send instant applications and track their status from your dashboard.")}
      </div>
    </div>
  </section>

  <section class="section">
    <div class="container">
      <div class="card" style="background:var(--grad-hero);color:#fff;border:none;padding:3rem;text-align:center;box-shadow:var(--shadow-xl)">
        <h2 style="color:#fff">Ready to start earning?</h2>
        <p style="color:rgba(255,255,255,.9);max-width:520px;margin:auto auto 1.5rem">
          Join students already finding flexible work through ShiftHub.
        </p>
        <div class="flex gap-3" style="justify-content:center;flex-wrap:wrap">
          ${bottomCTAs()}
        </div>
      </div>
    </div>
  </section>
  `;
}

function feature(icon, title, desc) {
  return `
  <div class="card card--hover">
    <div style="font-size:1.8rem;margin-bottom:.6rem">${icon}</div>
    <div class="card__title">${title}</div>
    <p style="margin:.35rem 0 0;font-size:.9rem">${desc}</p>
  </div>`;
}

function step(n, title, desc) {
  return `
  <div class="card">
    <div style="font-family:var(--font-display);font-weight:800;font-size:2rem;background:var(--grad-hero);-webkit-background-clip:text;background-clip:text;color:transparent">${n}</div>
    <div class="card__title mt-2">${title}</div>
    <p style="margin:.35rem 0 0;font-size:.9rem">${desc}</p>
  </div>`;
}
function loadRealJobs() {
  const jobsEl = document.getElementById("home-jobs");
  const statsEl = document.getElementById("home-stats");
  if (!jobsEl && !statsEl) return;
  // Stats and jobs paint independently as each settles (M7): a slow or
  // broken endpoint must not hold up / blank the other. Captured elements
  // are checked isConnected so a stale home render never paints over a
  // newer page.
  if (statsEl) {
    api.get("/api/jobs/public-stats").then(stats => {
      if (!statsEl.isConnected || !stats) return;
      statsEl.innerHTML = `
        <div class="hero__stat"><b>${escapeHtml(stats.students)}</b><span>Students ready to work</span></div>
        <div class="hero__stat"><b>${escapeHtml(stats.employers)}</b><span>Local employers</span></div>
        <div class="hero__stat"><b>${escapeHtml(stats.active_jobs)}</b><span>Live jobs</span></div>`;
    }).catch(() => { if (statsEl.isConnected) statsEl.style.display = "none"; });
  }
  if (jobsEl) {
    const cap = captureSession(); // is_saved is per-user: never paint a previous session's state
    api.get("/api/jobs?limit=3").then(data => {
      const jobs = normalizePage(data, { keys: ["jobs"], limit: 3 }).rows;
      if (!jobsEl.isConnected || !isSessionCurrent(cap)) return;
      const isAdmin = session.user?.role === "admin";
      jobsEl.innerHTML = jobs.length ? jobs.map(j => `
      <div class="mock-card" style="display:block">
        <div class="mock-row">
          <div style="display:flex;gap:.6rem;align-items:flex-start;min-width:0">
            ${avatarHtml(j, { size: 36 })}
            <div style="min-width:0">
              <div style="font-weight:700;font-family:var(--font-display)">${isAdmin ? escapeHtml(j.title) : `<a href="#/jobs/${escapeHtml(j.id)}" style="color:inherit;text-decoration:none">${escapeHtml(j.title)}</a>`}</div>
              <div class="text-muted text-sm">${employerLinkHTML(j)} · ${escapeHtml(j.city)}${j.pay ? ` · ${escapeHtml(j.pay)}` : ""}</div>
              <div class="mt-1">${verificationBadge(j.employer_verification_status)}</div>
              ${deadlineHtml(j) ? `<div class="mt-1">${deadlineHtml(j)}</div>` : ""}
            </div>
          </div>
          <div class="flex gap-2" style="align-items:center;flex-wrap:wrap;justify-content:flex-end">
            <span class="badge badge--brand">${escapeHtml(j.category || "General")}</span>
            ${saveJobButtonHTML(j)}
            ${shareJobButtonHTML(j)}
          </div>
        </div>
      </div>`).join("")
      : `<div class="mock-card">
           <div style="font-weight:700;font-family:var(--font-display)">No jobs posted yet</div>
           <div class="text-muted text-sm mt-1">Employers: post the first job and students will see it here after admin approval.</div>
           ${postJobCTA()}
         </div>`;
      bindSaveJobButtons(jobsEl);
      bindShareJobButtons(jobsEl);
    }).catch(() => {
      if (jobsEl.isConnected && isSessionCurrent(cap)) jobsEl.innerHTML = `<div class="mock-card"><div class="text-muted text-sm">Could not load jobs right now. ${session.user?.role === "admin" ? `<a href="#/admin">Open Admin Panel →</a>` : session.user?.is_suspended ? `<a href="#/suspended">Go to account status →</a>` : `<a href="#/jobs">Browse jobs →</a>`}</div></div>`;
    });
  }
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
