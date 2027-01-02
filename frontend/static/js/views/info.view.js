import { api } from "../core/api.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function pageShell(badge, title, intro, body) {
  return `
  <section class="section"><div class="container" style="max-width:820px">
    <div class="badge badge--brand">${badge}</div>
    <h1 class="mt-2">${title}</h1>
    <p class="text-muted">${intro}</p>
    ${body}
  </div></section>`;
}

function card(title, inner) {
  return `<div class="card mt-4"><div class="card__title">${title}</div>${inner}</div>`;
}

export function aboutView() {
  return pageShell("About ShiftHub", "Part-time jobs that fit student life",
    "ShiftHub is a city-based part-time job portal that connects students with trusted local businesses — cafes, shops, tuition centers and more — in Sahiwal and nearby cities.",
    `
    ${card("🎓 For students", `
      <p class="text-sm">Create a free account, add your skills, city and resume, and ShiftHub's AI matching ranks jobs by how well they fit you. Apply in one click with a cover note, chat with the employer inside ShiftHub, and track every application from your dashboard.</p>
      <p class="text-sm">Get identity-verified by uploading your student ID card or enrollment proof — verified students carry a <b>✓ Verified Student</b> badge that employers can see. No CNIC is ever required.</p>`)}
    ${card("🏪 For employers", `
      <p class="text-sm">Post a part-time job in minutes — AI Auto-Fill can draft the description, pick the category and suggest fair pay from the job title. See ranked applicants with match scores, auto-shortlist the best fits, open applicant resumes, and message candidates directly.</p>
      <p class="text-sm">Verify your business by uploading 2–5 photos of your shop or cafe (registration number optional — not every business is registered). Verified employers carry a <b>✓ Verified Employer</b> badge; unverified employers can still post, but students clearly see a <b>⚠ Not Verified</b> warning.</p>`)}
    ${card("🛡️ Verification & job approval", `
      <p class="text-sm">Every verification request is reviewed by a ShiftHub admin — only the admin can see the documents and business photos you upload. Every new job also goes to an admin first: it stays hidden until the admin checks it and publishes it, or rejects it with a reason the employer can fix and resubmit.</p>`)}
    ${card("⚠️ Safety tips", `
      <ul class="text-sm" style="margin:.4rem 0 0;padding-left:1.2rem;display:grid;gap:.35rem">
        <li>Never pay anyone a fee to get a job — real employers on ShiftHub do not charge applicants.</li>
        <li>Prefer employers with a ✓ Verified Employer badge, and be careful with ⚠ Not Verified ones.</li>
        <li>Meet at the business address in a public place, and tell a friend where you are going.</li>
        <li>Keep chat inside ShiftHub so there is a record if something goes wrong.</li>
        <li>See something suspicious? <a href="#/contact">Report it through the Contact page</a>.</li>
      </ul>`)}
    <div class="flex gap-2 mt-6" style="flex-wrap:wrap">
      ${session.user?.is_suspended
        ? `<a href="#/suspended" class="btn btn--primary">Go to account status</a>`
        : session.user?.role === "admin"
        ? `<a href="#/admin" class="btn btn--primary">Open Admin Panel</a>`
        : session.user
          ? `<a href="#/dashboard" class="btn btn--primary">Go to Dashboard</a>
             <a href="#/jobs" class="btn btn--ghost">Browse jobs →</a>`
          : `<a href="#/register" class="btn btn--primary">Create free account</a>
             <a href="#/jobs" class="btn btn--ghost">Browse jobs →</a>`}
    </div>`);
}

export function privacyView() {
  return pageShell("Privacy Policy", "Your data, handled carefully",
    "This policy explains what ShiftHub collects, who can see it, and the services we use. It matches how the system actually works.",
    `
    ${card("What we collect", `
      <p class="text-sm">Account details (name, email, city, phone), your profile (bio, skills, education, experience, company name for employers), jobs you post, applications and cover notes, in-app messages, notifications, and messages you send through the Contact page. Passwords are stored only as secure bcrypt hashes — never as plain text.</p>`)}
    ${card("Your resume", `
      <p class="text-sm">Your resume is private. It can be opened only by you, by the employer of a job you applied to, and by a ShiftHub admin. Other employers and students cannot see it, and resume links are never shown publicly.</p>`)}
    ${card("Verification documents & business photos", `
      <p class="text-sm">Student ID / enrollment proof and employer business photos are stored privately and can be seen only by you and a ShiftHub admin reviewing your request. Photos are compressed and stripped of location (EXIF/GPS) data before storage. We never ask for a CNIC, and a business registration number is always optional.</p>`)}
    ${card("AI services", `
      <p class="text-sm">ShiftHub uses Google Gemini (with Groq as fallback) for AI job matching explanations, the AI assistant, job-description drafting, resume text parsing, and checking that a city name is real. The relevant text (for example your resume text or a job title) is sent to the AI provider only to produce that result.</p>`)}
    ${card("Other services we use", `
      <ul class="text-sm" style="margin:.4rem 0 0;padding-left:1.2rem;display:grid;gap:.35rem">
        <li><b>Cloudinary</b> — private storage for resumes and verification files.</li>
        <li><b>Brevo</b> — sending account emails (verification and password reset).</li>
        <li><b>Render & Vercel</b> — hosting the backend and website; the database is hosted PostgreSQL.</li>
      </ul>`)}
    ${card("Cookies & local storage", `
      <p class="text-sm">ShiftHub does not use advertising or tracking cookies. Your browser's local storage keeps only your login token (so you stay signed in) and your light/dark theme choice. Signing out removes the login token.</p>`)}
    ${card("What other users can see", `
      <p class="text-sm">Students see published jobs and the employer's name, company, city and verification badge. Employers see the profiles of students who applied to their jobs. Admins can see accounts, jobs, applications, verification files and contact messages in order to run and moderate the platform, and every admin action is recorded in an audit log.</p>`)}
    ${card("Questions or problems?", `
      <p class="text-sm">If you want your data corrected or removed, or you spot a privacy problem, <a href="#/contact">contact us</a> and we will help.</p>`)}`);
}

const CONTACT_SUBJECTS = ["General", "Job problem", "Verification help",
                          "Report a job/employer", "Other"];

export function contactView() {
  const u = session.user;
  let prefill = {};
  try {
    prefill = JSON.parse(sessionStorage.getItem("sh_contact_prefill") || "{}");
    sessionStorage.removeItem("sh_contact_prefill");
  } catch {}
  return pageShell("Contact Us", "Talk to the ShiftHub team",
    "Questions, a problem with a job, verification help, or a report — send us a message and we will get back to you by email.",
    `
    <div class="card mt-4" style="max-width:640px">
      <form id="contact-form" novalidate>
        <div class="field">
          <label>Your name</label>
          <input class="input" name="name" required maxlength="120" placeholder="Your full name"
                 value="${escape(u?.full_name || "")}" />
        </div>
        <div class="field">
          <label>Email</label>
          <input class="input" type="email" name="email" required maxlength="255" placeholder="you@example.com"
                 value="${escape(u?.email || "")}" />
        </div>
        <div class="field">
          <label>Subject</label>
          <select class="select" name="subject" required>
            ${CONTACT_SUBJECTS.map(s => `<option ${s === prefill.subject ? "selected" : ""}>${escape(s)}</option>`).join("")}
          </select>
        </div>
        <div class="field">
          <label>Message</label>
          <textarea class="textarea" name="message" required minlength="10" maxlength="2000"
                    placeholder="Write your message here (at least 10 characters)…">${escape(prefill.message || "")}</textarea>
          <div class="text-xs text-muted mt-1"><span id="contact-count">${escape((prefill.message || "").length)}</span> / 2000 characters</div>
        </div>
        <button class="btn btn--primary w-full mt-2" type="submit" data-contact-submit>Send message</button>
      </form>
    </div>
    <p class="text-sm text-muted mt-4">Sahiwal, Pakistan</p>`);
}

// In-flight flag survives navigating away and back (module state alone
// resets with the form): sessionStorage timestamp, stale after 2 minutes.
const CONTACT_SENDING_KEY = "sh_contact_sending";
function contactSendInFlight() {
  try {
    const t = Number(sessionStorage.getItem(CONTACT_SENDING_KEY) || 0);
    return t > 0 && Date.now() - t < 120000;
  } catch { return false; }
}
let contactSending = false;

export function bindContact() {
  const form = document.getElementById("contact-form");
  if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  const submitBtn = form.querySelector("[data-contact-submit]");
  if (contactSendInFlight() && submitBtn) {
    // A send from before navigation is still running: block duplicates
    // until it finishes (flag cleared) or goes stale.
    submitBtn.disabled = true;
    submitBtn.textContent = "Sending…";
    const timer = setInterval(() => {
      if (!submitBtn.isConnected) { clearInterval(timer); return; }
      if (!contactSendInFlight()) {
        clearInterval(timer);
        submitBtn.disabled = false;
        submitBtn.textContent = "Send message";
      }
    }, 1000);
  }
  const count = document.getElementById("contact-count");
  const messageEl = form.querySelector('[name="message"]');
  if (count && messageEl) count.textContent = String(messageEl.value.length); // prefill included
  messageEl?.addEventListener("input", () => {
    if (count) count.textContent = String(messageEl.value.length);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (contactSending || contactSendInFlight()) { // double-click / navigate-away duplicate
      toast.info("Your message is already sending — please wait a moment.");
      return;
    }
    const data = Object.fromEntries(new FormData(form));
    data.name = (data.name || "").trim();
    data.email = (data.email || "").trim();
    data.message = (data.message || "").trim();
    if (!data.name) { toast.error("Please enter your name."); form.querySelector('[name="name"]')?.focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) { toast.error("Please enter a valid email address."); form.querySelector('[name="email"]')?.focus(); return; }
    if (data.message.length < 10) { toast.error("Please write a message of at least 10 characters."); messageEl?.focus(); return; }
    const cap = captureSession();
    contactSending = true;
    try { sessionStorage.setItem(CONTACT_SENDING_KEY, String(Date.now())); } catch {}
    const btn = form.querySelector("[data-contact-submit]");
    const original = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
    try {
      const res = await api.post("/api/contact", data);
      if (!isSessionCurrent(cap)) return; // user switched meanwhile: no toast/refill
      toast.success(res?.message || "Thanks! Your message has been sent.");
      if (!form.isConnected) return;
      form.reset();
      // Keep the logged-in identity prefilled for a follow-up message.
      const u = session.user;
      if (u) {
        form.querySelector('[name="name"]').value = u.full_name || "";
        form.querySelector('[name="email"]').value = u.email || "";
      }
      if (count) count.textContent = "0";
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not send your message. Please try again.");
    } finally {
      contactSending = false;
      try { sessionStorage.removeItem(CONTACT_SENDING_KEY); } catch {}
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = original; }
    }
  });
}
