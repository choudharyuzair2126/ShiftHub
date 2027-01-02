import { api } from "../core/api.js";
import { session } from "../core/store.js";
import { toast } from "../core/toast.js";
import { icons } from "../core/icons.js";

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// Readable editorial shell: ruled header, then a narrow prose column
// of numbered sections (about/privacy) or a split form layout (contact).
function pageShell(badge, title, intro, body, { wide = false } = {}) {
  return `
  <section class="section sh-info"><div class="container sh-info__wrap${wide ? " sh-info__wrap--wide" : ""}">
    <header class="sh-info__head">
      <p class="sh-eyebrow">${badge}</p>
      <h1>${title}</h1>
      <p class="sh-info__lead">${intro}</p>
    </header>
    ${body}
  </div></section>`;
}

let sectionNo = 0;
function card(title, inner) {
  sectionNo += 1;
  return `<section class="sh-info__section"><h2><span class="sh-info__num">${String(sectionNo).padStart(2, "0")}</span>${title}</h2><div class="sh-info__prose">${inner}</div></section>`;
}

export function aboutView() {
  sectionNo = 0;
  return pageShell("About ShiftHub", "Part-time work, in your own city",
    "ShiftHub is for two groups of people: students who need part-time work that fits around classes, and local businesses — cafes, shops, tuition centres, offices — that need someone for a few hours a day. Jobs are listed by city, with the shift and pay stated before you apply.",
    `
    ${card("For students", `
      <p>Create a free account, add your city, skills, availability and resume, and browse what is open near you. ShiftHub also ranks jobs by how well they match your skills, city and availability, so the closest fits come first. Apply with a short cover note, message the employer inside ShiftHub, and track every application from your dashboard.</p>
      <p>You can also verify who you are by uploading your student ID card or enrollment proof. Verified students carry a <b>Verified Student</b> badge that employers can see. No CNIC is ever required.</p>`)}
    ${card("For employers", `
      <p>Post a part-time job in a few minutes: the hours, the pay and what the work involves. AI Auto-Fill can draft the description, pick the category and suggest pay from the job title if you want a starting point. You can then see who applied, open their resumes, and message candidates directly.</p>
      <p>Verify your business by uploading 2–5 photos of your shop or cafe. A registration number is optional — not every business is registered. Verified employers carry a <b>Verified Employer</b> badge; unverified employers can still post, but students clearly see a <b>Not Verified</b> warning on every listing.</p>`)}
    ${card("Verification and job approval", `
      <p>Every verification request is reviewed by a ShiftHub admin, and only that admin can see the documents and business photos you upload. Every new or edited job also goes to an admin first: it stays hidden until the admin checks it and publishes it, or rejects it with a reason the employer can fix and resubmit.</p>`)}
    ${card("Safety tips", `
      <ul>
        <li>Never pay anyone a fee to get a job — real employers on ShiftHub do not charge applicants.</li>
        <li>Prefer employers with a Verified Employer badge, and be careful with Not Verified ones.</li>
        <li>Meet at the business address in a public place, and tell a friend where you are going.</li>
        <li>Keep chat inside ShiftHub so there is a record if something goes wrong.</li>
        <li>See something suspicious? <a href="#/contact">Report it through the Contact page</a>.</li>
      </ul>`)}
    <div class="sh-info__actions">
      ${session.user?.is_suspended
        ? `<a href="#/suspended" class="btn btn--primary">Go to account status</a>`
        : session.user?.role === "admin"
        ? `<a href="#/admin" class="btn btn--primary">Open Admin Panel</a>`
        : session.user
          ? `<a href="#/dashboard" class="btn btn--primary">Go to Dashboard</a>
             <a href="#/jobs" class="btn btn--ghost">Browse jobs</a>`
          : `<a href="#/register" class="btn btn--primary">Create free account</a>
             <a href="#/jobs" class="btn btn--ghost">Browse jobs</a>`}
    </div>`);
}

export function privacyView() {
  sectionNo = 0;
  return pageShell("Privacy Policy", "Your data, handled carefully",
    "What ShiftHub collects, who can see it, and which outside services are involved. This page describes how the system actually works, not a template.",
    `
    ${card("What we collect", `
      <p>Account details (name, email, city, phone), your profile (bio, skills, education, experience, company name for employers), jobs you post, applications and cover notes, in-app messages, notifications, and messages you send through the Contact page. Passwords are stored only as secure bcrypt hashes — never as plain text.</p>`)}
    ${card("Your resume", `
      <p>Your resume is private. It can be opened only by you, by the employer of a job you applied to, and by a ShiftHub admin. Other employers and students cannot see it, and resume links are never shown publicly.</p>`)}
    ${card("Verification documents and business photos", `
      <p>Student ID / enrollment proof and employer business photos are stored privately and can be seen only by you and a ShiftHub admin reviewing your request. Photos are compressed and stripped of location (EXIF/GPS) data before storage. We never ask for a CNIC, and a business registration number is always optional.</p>`)}
    ${card("AI services", `
      <p>ShiftHub uses Google Gemini (with Groq as fallback) for AI job matching explanations, the AI assistant, job-description drafting, resume text parsing, and checking that a city name is real. The relevant text (for example your resume text or a job title) is sent to the AI provider only to produce that result.</p>`)}
    ${card("Other services we use", `
      <ul>
        <li><b>Cloudinary</b> — private storage for resumes and verification files.</li>
        <li><b>Brevo</b> — sending account emails (verification and password reset).</li>
        <li><b>Render & Vercel</b> — hosting the backend and website; the database is hosted PostgreSQL.</li>
      </ul>`)}
    ${card("Cookies and local storage", `
      <p>ShiftHub does not use advertising or tracking cookies. Your browser's local storage keeps only your login token (so you stay signed in) and your light/dark theme choice. Signing out removes the login token.</p>`)}
    ${card("What other users can see", `
      <p>Students see published jobs and the employer's name, company, city and verification badge. Employers see the profiles of students who applied to their jobs. Admins can see accounts, jobs, applications, verification files and contact messages in order to run and moderate the platform, and every admin action is recorded in an audit log.</p>`)}
    ${card("Questions or problems?", `
      <p>If you want your data corrected or removed, or you spot a privacy problem, <a href="#/contact">contact us</a> and we will help.</p>`)}`);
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
  return pageShell("Contact", "Talk to the ShiftHub team",
    "A question, a problem with a job, help with verification, or a report about an employer — send a message here and we will reply to your email.",
    `
    <div class="sh-contact">
      <aside class="sh-contact__aside">
        <h2>Before you write</h2>
        <ul class="sh-contact__points">
          <li>${icons.flag}<span><b>Reporting a job?</b> Include the job title and the business name so we can find it quickly.</span></li>
          <li>${icons.shield}<span><b>Never pay a fee</b> to get a job. If someone asked, tell us here.</span></li>
          <li>${icons.pin}<span>ShiftHub is based in <b>Sahiwal, Pakistan</b>, and works in all cities in Pakistan.</span></li>
          <li>${icons.doc}<span>Messages go to the admin team — they are <b>not shown publicly</b>.</span></li>
        </ul>
      </aside>
      <div class="sh-contact__card">
        <form id="contact-form" novalidate>
          <div class="sh-contact__row">
            <div class="field">
              <label for="contact-name">Your name</label>
              <input class="input" id="contact-name" name="name" autocomplete="name" required maxlength="120" placeholder="Your full name"
                     value="${escape(u?.full_name || "")}" />
            </div>
            <div class="field">
              <label for="contact-email">Email</label>
              <input class="input" id="contact-email" type="email" name="email" autocomplete="email" required maxlength="255" placeholder="you@example.com"
                     value="${escape(u?.email || "")}" />
            </div>
          </div>
          <div class="field">
            <label for="contact-subject">Subject</label>
            <select class="select" id="contact-subject" name="subject" required>
              ${CONTACT_SUBJECTS.map(s => `<option ${s === prefill.subject ? "selected" : ""}>${escape(s)}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="contact-message">Message</label>
            <textarea class="textarea" id="contact-message" name="message" required minlength="10" maxlength="2000"
                      placeholder="Write your message here (at least 10 characters). For a report, say what happened and when.">${escape(prefill.message || "")}</textarea>
            <div class="sh-contact__count"><span id="contact-count">${escape((prefill.message || "").length)}</span> / 2000 characters</div>
          </div>
          <button class="btn btn--primary w-full" type="submit" data-contact-submit>Send message</button>
        </form>
      </div>
    </div>`, { wide: true });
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
    contactSending = true;
    try { sessionStorage.setItem(CONTACT_SENDING_KEY, String(Date.now())); } catch {}
    const btn = form.querySelector("[data-contact-submit]");
    const original = btn?.textContent;
    if (btn) { btn.disabled = true; btn.textContent = "Sending…"; }
    try {
      const res = await api.post("/api/contact", data);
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
      toast.error(err.message || "Could not send your message. Please try again.");
    } finally {
      contactSending = false;
      try { sessionStorage.removeItem(CONTACT_SENDING_KEY); } catch {}
      if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = original; }
    }
  });
}
