import { cityDatalist } from "../core/cities.js";
import { session } from "../core/store.js";
import { api } from "../core/api.js";
import { authVM } from "../viewmodels/auth.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { studentVM } from "../viewmodels/employer.vm.js";
import { toast } from "../core/toast.js";
import { openChatModal } from "./chat-modal.view.js";
import { verificationCardHTML, bindVerificationCard } from "./verification.view.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent, anyModalOpen } from "../core/modal.js";

const skillsText = (u) => (Array.isArray(u?.skills) ? u.skills : []).join(", ");

let dashboardSeq = 0;
let lastCtx = null;
const onDashboard = () => (window.location.hash.replace(/^#/, "").split("?")[0]) === "/dashboard";
const isCurrent = (seq) => seq === dashboardSeq && onDashboard();

export async function studentDashboardView(ctx) {
  if (!session.user) return redirectLogin();
  const seq = ++dashboardSeq;
  lastCtx = ctx;

  // Render the page instantly with loading skeletons
  setTimeout(() => {
    if (!isCurrent(seq)) return; // navigated away before bind
    bindProfileAction(); // H1: Edit profile works immediately, even if applications load slow/fail
    loadDashboardData(ctx, seq);
    bindVerificationCard();
  }, 0);

  return `
  <section class="section">
    <div class="container">
      <div class="flex justify-between items-center mb-6" style="flex-wrap:wrap;gap:1rem">
        <div>
          <div class="badge badge--brand">Student dashboard</div>
          <h1 class="mt-2">Hi, ${escape(session.user.full_name.split(" ")[0])} 👋</h1>
          <p class="text-muted">Here are jobs picked for you and your application status.</p>
        </div>
        <div class="flex gap-2">
          <button class="btn btn--ghost" data-profile>Edit profile</button>
          <a href="#/jobs" class="btn btn--primary">Browse all jobs</a>
        </div>
      </div>

      ${verificationCardHTML()}
      <div class="grid grid--3 mb-6">
        <div class="stat"><div class="stat__label">Applications</div><div class="stat__value" id="stat-apps">-</div></div>
        <div class="stat"><div class="stat__label">Recommended</div><div class="stat__value" id="stat-recs">-</div></div>
        <div class="stat"><div class="stat__label">Identity verification</div><div class="stat__value" id="stat-identity">${({verified:"Verified ✓",pending:"Pending ⏳",rejected:"Rejected"})[session.user.verification_status] || "Not verified"}</div></div>
      </div>

      <h2>Your applications</h2>
      <div id="applications-container">
        <div class="empty mt-2"><div class="text-muted">Loading your applications...</div></div>
      </div>

      <h2 class="mt-6">Recommended for you</h2>
      <div id="recommended-container" class="grid grid--3 mt-2">
        <!-- Skeleton Loaders for AI Recommendations -->
        ${Array(3).fill(`
          <div class="card">
            <div class="sk sk--line" style="width:60%"></div>
            <div class="sk sk--line short"></div>
            <div class="sk sk--line" style="margin-top:1rem;height:40px"></div>
            <div class="sk sk--line" style="width:80%"></div>
          </div>
        `).join("")}
        <div style="grid-column: 1 / -1; text-align:center; padding: 1rem;">
          <span class="text-sm text-brand" style="font-weight: 600; color: var(--brand-500);">✨ AI is finding your best matches...</span>
        </div>
      </div>
    </div>
  </section>`;
}

// ---------------------------------------------------------------------------
// Data Fetching & DOM Updating
// ---------------------------------------------------------------------------

async function loadDashboardData(ctx, seq = dashboardSeq) {
  // 1. Load Applications first (Fast)
  try {
    const apps = await studentVM.myApplications();
    if (!isCurrent(seq)) return; // stale load must not write into a newer page
    const appContainer = document.getElementById("applications-container");
    const statApps = document.getElementById("stat-apps");
    
    if (statApps) statApps.textContent = apps.length;
    
    if (appContainer) {
      if (!apps.length) {
        appContainer.innerHTML = `<div class="empty mt-2"><div class="empty__icon">📄</div><p>You haven't applied to any jobs yet.</p></div>`;
      } else {
        appContainer.innerHTML = `
          <div class="table-wrap mt-2">
            <table>
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Match</th>
                  <th>Status</th>
                  <th>Applied</th>
                  <th style="text-align:right">Actions</th>
                </tr>
              </thead>
              <tbody>
                ${apps.map(a => `
                  <tr>
                    <td>
                      <a href="#/jobs/${escape(a.job_id)}" style="font-weight:600;color:var(--c-text);text-decoration:none">
                        ${escape(a.job_title || `Job #${a.job_id}`)}
                      </a>
                      <div class="text-xs text-muted" style="margin-top:.15rem">
                        ${escape(a.company_name || a.employer_name || "—")}${a.job_city ? ` · 📍 ${escape(a.job_city)}` : ""}${a.job_pay ? ` · 💰 ${escape(a.job_pay)}` : ""}
                      </div>
                    </td>
                    <td><span class="badge badge--brand">${escape(a.match_score)}%</span></td>
                    <td><span class="badge ${escape(a.statusBadge)}">${escape(a.status)}</span></td>
                    <td>${new Date(a.created_at).toLocaleDateString()}</td>
                    <td style="text-align:right">
                      <button class="btn btn--primary btn--sm" data-chat="${escape(a.id)}" data-name="${escape(a.company_name || a.employer_name)}" data-job="${escape(a.job_title)}">
                        💬 Message
                      </button>
                    </td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>`;
      }
      bindActions();
    }

    // Auto-open chat if URL has ?chat=xxx (only if still on this dashboard).
    // Consume the param BEFORE opening so later reloads (e.g. CV-upload
    // reopen refreshing dashboard data) never retrigger it (M4), and never
    // overwrite a modal the user already opened (e.g. Edit profile).
    if (isCurrent(seq) && ctx && ctx.params && ctx.params.chat) {
      const appId = Number(ctx.params.chat);
      ctx.params.chat = null;
      if (lastCtx?.params) lastCtx.params.chat = null;
      const app = apps.find(a => a.id === appId);
      if (app && !anyModalOpen()) {
        openChatModal(appId, app.company_name || app.employer_name, app.job_title);
        window.history.replaceState(null, null, window.location.pathname + "#/dashboard");
      }
    }
  } catch (err) {
    if (!isCurrent(seq)) return;
    const c = document.getElementById("applications-container");
    if (c) c.innerHTML = `<p class="text-danger">Failed to load applications.</p>`;
  }

  // 2. Load AI Recommendations (Slow)
  try {
    const recs = await jobsVM.recommended();
    if (!isCurrent(seq)) return;
    const recContainer = document.getElementById("recommended-container");
    const statRecs = document.getElementById("stat-recs");
    
    if (statRecs) statRecs.textContent = recs.length;
    
    if (recContainer) {
      if (!recs.length) {
        recContainer.innerHTML = `
          <div class="empty" style="padding: 3rem 1rem; grid-column: 1 / -1;">
            <div class="empty__icon">🎯</div>
            <h3>No strong matches found</h3>
            <p style="max-width: 400px; margin: 0 auto;">We only show jobs where your match score is 50% or higher. Try adding more skills, your latest education, or your city in your profile to get better recommendations!</p>
            <button class="btn btn--primary mt-4" data-profile>Update Profile</button>
          </div>`;
        bindProfileAction();
      } else {
        recContainer.innerHTML = recs.slice(0, 6).map(r => `
          <a href="#/jobs/${escape(r.job.id)}" style="text-decoration:none;color:inherit">
            <div class="card card--hover" style="display:flex;flex-direction:column;height:100%">
              <div class="card__head">
                <div>
                  <div class="card__title">${escape(r.job.title)}</div>
                  <div class="text-muted text-sm">${escape(r.job.city)}</div>
                </div>
                <div class="match" style="--p:${escape(r.score)}">${escape(r.score)}</div>
              </div>
              
              ${r.job.match_reason ? `
                <div style="background:var(--c-bg-soft);padding:.6rem;border-radius:var(--radius-sm);font-size:.75rem;color:var(--c-text-soft);margin-top:.5rem;flex:1;">
                  <span style="color:var(--brand-500);font-weight:700">✨ AI Insight:</span> ${escape(r.job.match_reason)}
                </div>
              ` : ""}
              
              <div class="mt-2">${verificationBadge(r.job.employer_verification_status)}</div>
              <div class="card__meta mt-2"><span>💰 ${escape(r.job.payLabel)}</span></div>
            </div>
          </a>`).join("");
      }
    }
  } catch (err) {
    if (!isCurrent(seq)) return;
    const c = document.getElementById("recommended-container");
    if (c) c.innerHTML = `<p class="text-danger" style="grid-column: 1 / -1;">Failed to load AI recommendations.</p>`;
  }
}

// ---------------------------------------------------------------------------
// Event Bindings
// ---------------------------------------------------------------------------

function bindActions() {
  document.querySelectorAll("[data-chat]").forEach(b => {
    // Remove existing listeners to avoid duplicates if re-rendered
    b.replaceWith(b.cloneNode(true)); 
  });

  document.querySelectorAll("[data-chat]").forEach(b => {
    b.addEventListener("click", () => {
      openChatModal(Number(b.dataset.chat), b.dataset.name, b.dataset.job);
    });
  });
  
  bindProfileAction();
}

function bindProfileAction() {
  document.querySelectorAll("[data-profile]").forEach(btn => {
    btn.replaceWith(btn.cloneNode(true));
  });
  document.querySelectorAll("[data-profile]").forEach(btn => {
    btn.addEventListener("click", openProfile);
  });
}

// ---------------------------------------------------------------------------
// Profile Modal
// ---------------------------------------------------------------------------

function openProfile(preserved = {}) {
  const u = session.user;
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal>
        <div class="modal__head">
          <h3 style="margin:0">Edit profile</h3>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        
        <div style="background:rgba(99, 102, 241, 0.1);border:1px solid rgba(99, 102, 241, 0.2);color:var(--brand-700);padding:.75rem;border-radius:var(--radius-sm);font-size:.85rem;margin-bottom:1.25rem;display:flex;gap:.5rem;align-items:center;">
          <span style="font-size:1.2rem">💡</span>
          <span><b>Tip:</b> Upload your CV below to automatically extract and fill your profile details!</span>
        </div>

        <form data-profile-form>
          <div class="field"><label>Full name</label><input class="input" name="full_name" maxlength="120" value="${escape(u.full_name)}" /></div>
          <div class="field"><label>City</label><input class="input" name="city" required maxlength="80" value="${escape(u.city || "")}" list="city-suggestions" />${cityDatalist()}<div class="text-xs text-muted mt-1">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div></div>
          <div class="field"><label>Phone</label><input class="input" name="phone" maxlength="30" value="${escape(u.phone || "")}" /></div>
          <div class="field"><label>Latest Education / Degree</label><input class="input" name="education" maxlength="255" value="${escape(u.education || "")}" placeholder="e.g. BS Computer Science" /></div>
          <div class="field"><label>Total Experience</label><input class="input" name="experience" maxlength="255" value="${escape(u.experience || "")}" placeholder="e.g. 2 years" /></div>
          <div class="field"><label>Skills (comma-separated)</label><input class="input" name="skills" value="${escape(skillsText(u))}" /></div>
          <div class="field"><label>Bio</label><textarea class="textarea" name="bio" maxlength="2000">${escape(u.bio || "")}</textarea></div>
          
          <div class="field" style="margin-top:1.5rem; padding-top:1.5rem; border-top:1px dashed var(--c-border);">
            <label>Resume / CV</label>
            <input class="input" type="file" name="resume" accept=".pdf,.docx" />
            <div class="text-xs text-muted mt-1" id="cv-status-text">
              ${u.has_resume ? `Current resume uploaded. <button type="button" class="btn btn--ghost btn--sm" data-view-resume>📄 View resume</button> <button type="button" class="btn btn--ghost btn--sm" data-download-resume>⬇ Download CV</button>` : "Select a PDF or Word file to auto-fill your profile."}
            </div>
          </div>
          
          <div class="flex gap-2" style="justify-content:flex-end; margin-top:1.5rem;">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary" id="save-profile-btn">Save changes</button>
          </div>
        </form>
      </div>
    </div>`;

  // Restore fields the user had edited but not saved before a resume upload
  const profileForm = root.querySelector("[data-profile-form]");
  for (const [name, value] of Object.entries(preserved)) {
    const el = profileForm.elements.namedItem(name);
    if (el) el.value = value;
  }

  const modalEl = currentModalEl(); // identity: completions act only if THIS modal is still open
  let modalClosed = false;
  let isUploadingResume = false;
  let isSavingProfile = false;
  const stillOpen = () => !modalClosed && isModalCurrent(modalEl);
  // Dirty check shared by backdrop, ✕ and Cancel.
  const initialProfile = {};
  profileForm.querySelectorAll("input:not([type=file]), textarea").forEach(el => {
    if (el.name) initialProfile[el.name] = el.value;
  });
  const profileDirty = () =>
    [...profileForm.querySelectorAll('input[type="file"]')].some(i => i.files.length > 0)
    || [...profileForm.querySelectorAll("input:not([type=file]), textarea")]
      .some(el => el.name && el.value !== (initialProfile[el.name] ?? ""));
  function requestClose() {
    if (isUploadingResume || isSavingProfile) return; // never close mid-save/upload
    if (profileDirty() && !confirm("Discard your profile changes?")) return;
    close();
  }
  root.querySelectorAll("button[data-close]").forEach(el => el.addEventListener("click", requestClose));
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target !== e.currentTarget) return;
    requestClose();
  });
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() {
    if (isUploadingResume || isSavingProfile) return;
    modalClosed = true;
    if (isModalCurrent(modalEl)) root.innerHTML = "";
  }
  const setCloseDisabled = (disabled) =>
    root.querySelectorAll("button[data-close]").forEach(el => { el.disabled = disabled; });

  const fileInput = root.querySelector('input[name="resume"]');
  const saveBtn = root.querySelector("#save-profile-btn");
  const statusText = root.querySelector("#cv-status-text");
  const resumeBtns = () => [root.querySelector("[data-view-resume]"),
                             root.querySelector("[data-download-resume]")].filter(Boolean);
  function downloadResumeBlob(blob) {
    const isDocx = (blob.type || "").includes("wordprocessingml");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = isDocx ? "resume.docx" : "resume.pdf";
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  async function fetchOwnResume() {
    resumeBtns().forEach(x => { x.disabled = true; });
    try { return await api.blob("/api/users/me/resume-file"); }
    finally { resumeBtns().forEach(x => { x.disabled = false; }); }
  }
  root.querySelector("[data-view-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return; // double-click: one fetch, one tab
    const win = window.open("", "_blank");
    try {
      const blob = await fetchOwnResume();
      if (!stillOpen()) { if (win) win.close(); return; } // closed during fetch: cancel open
      if ((blob.type || "").includes("wordprocessingml")) {
        if (win) win.close();
        downloadResumeBlob(blob);
        toast.success("CV is a Word file — downloaded instead");
        return;
      }
      const pdfBlob = blob.type === "application/pdf"
        ? blob : new Blob([blob], { type: "application/pdf" });
      const url = URL.createObjectURL(pdfBlob);
      if (win && !win.closed) {
        win.location.href = url;
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } else if (window.open(url, "_blank")) {
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } else {
        URL.revokeObjectURL(url);
        toast.error("Popup blocked — please allow popups for this site to view your resume.");
      }
    } catch (err) {
      if (win) win.close();
      if (stillOpen()) toast.error(err.message || "Could not open your resume");
    }
  });
  root.querySelector("[data-download-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return;
    try {
      const blob = await fetchOwnResume();
      if (!stillOpen()) return; // closed during fetch: cancel download
      downloadResumeBlob(blob);
    } catch (err) {
      if (stillOpen()) toast.error(err.message || "Could not download your resume");
    }
  });

  fileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file || isUploadingResume || isSavingProfile) return; // ignore second selection while busy
    isUploadingResume = true;
    fileInput.disabled = true;
    setCloseDisabled(true);
    resumeBtns().forEach(x => { x.disabled = true; });

    // Capture unsaved edits (fields differing from the saved profile) so the
    // resume auto-fill reopen does not discard them.
    const saved = {
      full_name: u.full_name || "", city: u.city || "", phone: u.phone || "",
      education: u.education || "", experience: u.experience || "",
      skills: skillsText(u), bio: u.bio || "",
    };
    const preserved = {};
    for (const [name, savedValue] of Object.entries(saved)) {
      const el = profileForm.elements.namedItem(name);
      if (el && el.value !== savedValue) preserved[name] = el.value;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = "Processing CV...";
    statusText.innerHTML = `<span style="color:var(--brand-600);font-weight:600">⏳ AI is reading your resume...</span>`;

    try {
      await authVM.uploadResume(file);
      toast.success("CV processed! Profile updated automatically.");
      await authVM.loadMe();
      // Closed or navigated away during upload: never resurrect the modal.
      if (!stillOpen() || !onDashboard()) return;
      openProfile(preserved); // reopen with extracted data + unsaved edits kept
      // Refresh dashboard data behind the modal WITHOUT a fake hashchange
      // (that closed modal-root and instantly killed the reopened profile).
      // Chat auto-open param was consumed on first load, so this reload
      // cannot retrigger the chat modal over the profile.
      loadDashboardData(lastCtx, dashboardSeq);
    } catch (err) {
      toast.error(err.message || "Failed to process CV");
      if (stillOpen()) {
        statusText.innerHTML = `Current: <span style="color:var(--c-danger)">Failed to process.</span>`;
        saveBtn.disabled = false;
        saveBtn.textContent = "Save changes";
      }
    } finally {
      isUploadingResume = false;
      if (stillOpen()) {
        fileInput.disabled = false;
        fileInput.value = "";
        setCloseDisabled(false);
        resumeBtns().forEach(x => { x.disabled = false; });
      }
    }
  });

  root.querySelector("[data-profile-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSavingProfile || isUploadingResume) return;
    const cityInput = profileForm.querySelector('[name="city"]');
    cityInput.value = cityInput.value.trim();
    if (!cityInput.value) { toast.error("Please enter your city."); cityInput.focus(); return; }
    isSavingProfile = true;
    setCloseDisabled(true);
    fileInput.disabled = true; // M4: no CV upload racing the save
    resumeBtns().forEach(x => { x.disabled = true; });
    const fd = new FormData(e.target);

    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";

    try {
      await authVM.updateProfile({
        full_name: fd.get("full_name"),
        city: fd.get("city"),
        phone: fd.get("phone"),
        education: fd.get("education"),
        experience: fd.get("experience"),
        bio: fd.get("bio"),
        skills: (fd.get("skills") || "").split(",").map(s => s.trim()).filter(Boolean),
      });
      isSavingProfile = false; // allow close() past its mid-save guard
      const wasOpen = stillOpen();
      if (wasOpen) close(); // only close if this same modal is still open
      // Re-render only if still on the originating route (dashboard).
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      isSavingProfile = false;
      if (stillOpen()) {
        toast.error(err.message);
        setCloseDisabled(false);
        fileInput.disabled = false;
        resumeBtns().forEach(x => { x.disabled = false; });
        saveBtn.disabled = false;
        saveBtn.textContent = "Save changes";
      }
    }
  });
}

function redirectLogin() {
  setTimeout(() => { window.location.hash = "#/login"; }, 0);
  return `<div class="container section"><p>Redirecting…</p></div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}