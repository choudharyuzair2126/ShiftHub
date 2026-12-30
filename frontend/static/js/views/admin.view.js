import { session } from "../core/store.js";
import { toast } from "../core/toast.js";
import { formatBytes } from "../core/image-compress.js";
import { adminVM } from "../viewmodels/admin.vm.js";
import { verificationVM, verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent } from "../core/modal.js";
import { changePasswordHTML, bindChangePassword } from "./change-password.view.js";
import { emailChangeHTML, bindEmailChange } from "./account-sections.view.js";
import { avatarHtml } from "./avatar.view.js";

let activeTab = "verifications";
let adminSeq = 0; // bumped per tab/filter/search load; stale responses are dropped
let userSearch = { q: "", role: "" }; // preserved across suspend/verify reloads
let thumbnailUrls = [];
function revokeThumbnails() {
  thumbnailUrls.forEach(u => URL.revokeObjectURL(u));
  thumbnailUrls = [];
}
export function clearAdminState() {
  adminSeq++; statsSeq++; profileSeq++;
  activeTab = "verifications";
  verificationFilter = "pending";
  jobStatusFilter = "pending";
  jobSearchQuery = "";
  userSearch = { q: "", role: "" };
  revokeThumbnails();
}
window.addEventListener("hashchange", () => {
  const path = window.location.hash.replace(/^#/, "").split("?")[0];
  if (path !== "/admin") revokeThumbnails(); // private photo URLs die on leaving admin
});
function disableRowButtons(btn) {
  const row = btn.closest(".card, tr") || btn.parentElement;
  const btns = row ? [...row.querySelectorAll("button")] : [btn];
  btns.forEach(x => { x.disabled = true; });
  return () => btns.forEach(x => { x.disabled = false; });
}
async function openPrivateFile(fileId) {
  const win = window.open("", "_blank"); // synchronously: popup-blocker safe
  if (win) { try { win.document.write("<p style='font-family:sans-serif'>Loading…</p>"); } catch {} }
  try {
    const url = await verificationVM.fileObjectUrl(fileId);
    if (win) {
      win.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } else {
      URL.revokeObjectURL(url);
      toast.error("Popup blocked — please allow popups for this site");
    }
  } catch (e) {
    if (win) win.close();
    toast.error(e.message);
  }
}

export async function adminDashboardView() {
  if (!session.user) { setTimeout(() => { window.location.hash = "#/login"; }, 0); return `<div class="container section"><p>Redirecting…</p></div>`; }
  if (session.user.role !== "admin") {
    return `<div class="container section"><div class="empty"><div class="empty__icon">🔒</div><h3>Admin only</h3><p>This panel is only for ShiftHub admins.</p><div class="flex gap-2 mt-4" style="justify-content:center;flex-wrap:wrap"><a href="#/dashboard" class="btn btn--primary">Go to Dashboard</a><a href="#/jobs" class="btn btn--ghost">Browse jobs</a></div></div></div>`;
  }
  setTimeout(loadAdmin, 0);
  return `
  <section class="section"><div class="container">
    <div class="badge badge--brand">Admin panel</div>
    <h1 class="mt-2">ShiftHub Admin</h1>
    <p class="text-muted">Review verification requests, manage users and jobs. Every action is recorded in the audit log.</p>
    <div id="admin-stats" class="grid grid--3 mb-6"><p class="text-muted">Loading stats…</p></div>
    <div class="flex gap-2 mb-6" style="flex-wrap:wrap" id="admin-tabs">
      ${[["verifications", "Verification queue"], ["users", "Users"], ["jobs", "Jobs"], ["contact", "Contact Messages"], ["applications", "Applications"], ["audit", "Audit log"], ["account", "Account"]]
        .map(([key, label]) => `<button class="btn btn--sm ${key === activeTab ? "btn--primary" : "btn--ghost"}" data-admin-tab="${key}">${label}</button>`).join("")}
    </div>
    <div id="admin-content"><p class="text-muted">Loading…</p></div>
  </div></section>`;
}

async function loadAdmin() {
  document.querySelectorAll("[data-admin-tab]").forEach(btn => {
    if (btn.dataset.bound === "1") return; // loadAdmin refresh must not stack listeners
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      revokeThumbnails(); // verification photos from previous tab are released
      activeTab = btn.dataset.adminTab;
      document.querySelectorAll("[data-admin-tab]").forEach(b =>
        b.className = `btn btn--sm ${b.dataset.adminTab === activeTab ? "btn--primary" : "btn--ghost"}`);
      loadTab();
    });
  });
  loadStats();
  loadTab();
}

let statsSeq = 0;
async function loadStats() {
  const seq = ++statsSeq;
  const el = document.getElementById("admin-stats");
  try {
    const s = await adminVM.stats();
    if (seq !== statsSeq) return;
    const target = document.getElementById("admin-stats");
    if (target) target.innerHTML = [
      ["Pending verifications", s.pending_verifications],
      ["Jobs pending approval", s.pending_jobs ?? 0],
      ["Students", s.students], ["Employers", s.employers],
      ["Verified users", s.verified_users], ["Active jobs", `${s.active_jobs} / ${s.total_jobs}`],
      ["Applications", s.total_applications],
      ["Unread contact messages", s.unread_contact_messages ?? 0],
    ].map(([label, value]) => `<div class="stat"><div class="stat__label">${escape(label)}</div><div class="stat__value">${escape(value)}</div></div>`).join("");
    const contactTab = document.querySelector('[data-admin-tab="contact"]');
    if (contactTab) {
      const unread = Number(s.unread_contact_messages ?? 0);
      contactTab.textContent = unread > 0 ? `Contact Messages (${unread})` : "Contact Messages";
    }
  } catch (e) {
    if (seq !== statsSeq) return;
    const target = document.getElementById("admin-stats");
    if (target) {
      target.innerHTML = `<div class="empty"><p class="text-danger">Could not load stats: ${escape(e.message)}</p>
        <button class="btn btn--primary btn--sm mt-2" data-stats-retry>Try again</button></div>`;
      target.querySelector("[data-stats-retry]")?.addEventListener("click", loadStats);
    }
  }
}

function loadTab() {
  ({ verifications: loadVerifications, users: loadUsers, jobs: loadJobs,
     contact: loadContactMessages, account: loadAccount,
     applications: loadApplications, audit: loadAudit }[activeTab] || loadVerifications)();
}

function content(html) {
  const el = document.getElementById("admin-content");
  if (el) el.innerHTML = html;
  return el;
}

// ---------------------------------------------------------------- account
// Admin's own account settings: change password + change email (the
// same shared components/endpoints as the student/employer profile
// modals; no danger zone — admin self-delete is refused server-side).
function loadAccount() {
  adminSeq++; // invalidate any in-flight tab load
  const u = session.user || {};
  const el = content(`
    <div class="card" style="max-width:560px">
      <div class="card__title">Account settings</div>
      <p class="text-muted text-sm">Signed in as <b>${escape(u.full_name || "")}</b>
        (${escape(u.email || "")}) · admin</p>
      ${changePasswordHTML()}
      ${emailChangeHTML()}
    </div>`);
  if (el) { bindChangePassword(el); bindEmailChange(el); }
}

// ---------------------------------------------------------------- verifications
let verificationFilter = "pending";
async function loadVerifications() {
  adminSeq++; // invalidate any in-flight tab load
  if (!content(`<div class="flex gap-2 mb-4">
      ${["pending", "approved", "rejected", "all"].map(s =>
        `<button class="btn btn--sm ${verificationFilter === s ? "btn--primary" : "btn--ghost"}" data-vfilter="${s}">${s}</button>`).join("")}
    </div><div id="v-list"><p class="text-muted">Loading requests…</p></div>`)) return; // navigated away
  document.querySelectorAll("[data-vfilter]").forEach(b =>
    b.addEventListener("click", () => {
      verificationFilter = b.dataset.vfilter;
      document.querySelectorAll("[data-vfilter]").forEach(x =>
        x.className = `btn btn--sm ${x.dataset.vfilter === verificationFilter ? "btn--primary" : "btn--ghost"}`);
      renderVerifications(verificationFilter);
    }));
  renderVerifications(verificationFilter);
}

async function renderVerifications(status) {
  const list = document.getElementById("v-list");
  if (!list) return; // absent (tab switched): do not bump seq / kill new tab's load
  const seq = ++adminSeq;
  revokeThumbnails();
  try {
    const rows = await adminVM.verifications(status);
    if (seq !== adminSeq || !list.isConnected) return; // tab/filter changed
    if (!rows.length) { list.innerHTML = `<div class="empty"><p>No ${status} verification requests.</p></div>`; return; }
    list.innerHTML = rows.map(r => `
      <div class="card mb-4">
        <div class="card__head">
          <div>
            <div class="card__title">${escape(r.organization || "—")} ${verificationBadge(r.status === "approved" ? "verified" : r.status, r.role)}</div>
            <div class="text-muted text-sm">${escape(r.user_name || "")} · ${escape(r.role)} · ${escape(r.user_email || "")}${r.user_phone ? ` · ${escape(r.user_phone)}` : ""}${r.user_city ? ` · 📍 ${escape(r.user_city)}` : ""}</div>
          </div>
          <span class="badge badge--slate">${escape(r.status)}</span>
        </div>
        <div class="text-sm">
          ${r.business_type ? `<div><b>Business type:</b> ${escape(r.business_type)}</div>` : ""}
          ${r.address ? `<div><b>Address:</b> ${escape(r.address)}</div>` : ""}
          <div><b>Registration number:</b> ${r.registration_number ? escape(r.registration_number) : "<span class='text-muted'>not provided (optional)</span>"}</div>
          ${r.document_type ? `<div><b>Document type:</b> ${escape(r.document_type)}</div>` : ""}
          ${r.note ? `<div><b>Note:</b> ${escape(r.note)}</div>` : ""}
          ${r.rejection_reason ? `<div class="text-danger"><b>Rejection reason:</b> ${escape(r.rejection_reason)}</div>` : ""}
          <div class="text-muted text-xs mt-2">Submitted ${new Date(r.created_at).toLocaleString()}</div>
        </div>
        <div class="flex gap-2 mt-4" style="flex-wrap:wrap" data-gallery="${escape(r.id)}">
          ${(r.files || []).map(f => `
            <figure style="margin:0;text-align:center">
              ${(f.content_type || "").startsWith("image/")
                ? `<img data-private-file="${escape(f.id)}" alt="${escape(f.kind)}" style="width:150px;height:110px;object-fit:cover;border-radius:10px;border:1px solid var(--c-border);cursor:pointer" />`
                : `<button class="btn btn--soft btn--sm" data-open-file="${escape(f.id)}">📄 Open document</button>`}
              <figcaption class="text-xs text-muted">${f.kind === "business_photo" ? "Business photo" : "Document"} · ${formatBytes(f.size_bytes)}${f.original_size_bytes > f.size_bytes ? ` (was ${formatBytes(f.original_size_bytes)})` : ""}</figcaption>
            </figure>`).join("")}
        </div>
        ${r.status === "pending" ? `
        <div class="flex gap-2 mt-4">
          <button class="btn btn--primary btn--sm" data-approve="${escape(r.id)}">✓ Approve</button>
          <button class="btn btn--danger btn--sm" data-reject="${escape(r.id)}">✕ Reject</button>
        </div>` : ""}
      </div>`).join("");

    // Load private photos through the authenticated endpoint (admin only).
    list.querySelectorAll("[data-private-file]").forEach(async (img) => {
      try {
        const url = await verificationVM.fileObjectUrl(img.dataset.privateFile);
        if (seq !== adminSeq || !img.isConnected) { URL.revokeObjectURL(url); return; }
        thumbnailUrls.push(url);
        img.src = url;
        img.addEventListener("click", () => openPrivateFile(img.dataset.privateFile));
      } catch { img.alt = "Could not load photo"; }
    });
    list.querySelectorAll("[data-open-file]").forEach(btn =>
      btn.addEventListener("click", () => openPrivateFile(btn.dataset.openFile)));
    list.querySelectorAll("[data-approve]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const reenable = disableRowButtons(btn); // approve AND reject
        try { await adminVM.approve(Number(btn.dataset.approve)); toast.success("Verification approved"); loadStats(); if (activeTab === "verifications") loadVerifications(); }
        catch (e) { toast.error(e.message); reenable(); }
      }));
    list.querySelectorAll("[data-reject]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const reason = prompt("Reason for rejection (the user will see this, at least 3 characters):");
        if (reason === null) return; // cancelled
        if (reason.trim().length < 3) { toast.error("Please enter a rejection reason of at least 3 characters."); return; }
        const reenable = disableRowButtons(btn);
        try { await adminVM.reject(Number(btn.dataset.reject), reason.trim()); toast.success("Verification rejected"); loadStats(); if (activeTab === "verifications") loadVerifications(); }
        catch (e) { toast.error(e.message); reenable(); }
      }));
  } catch (e) {
    if (seq === adminSeq && list.isConnected) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
  }
}

// ---------------------------------------------------------------- users
async function loadUsers() {
  adminSeq++; // invalidate any in-flight tab load
  if (!content(`<div class="flex gap-2 mb-4" style="flex-wrap:wrap">
      <input class="input" id="user-q" placeholder="Search name, email, company…" style="max-width:320px" value="${escape(userSearch.q)}" />
      <select class="select" id="user-role" style="max-width:180px">
        <option value="" ${userSearch.role === "" ? "selected" : ""}>All roles</option>
        ${["student", "employer", "admin"].map(r => `<option ${userSearch.role === r ? "selected" : ""}>${r}</option>`).join("")}
      </select>
      <button class="btn btn--primary btn--sm" id="user-search">Search</button>
    </div><div id="user-list"><p class="text-muted">Loading users…</p></div>`)) return; // navigated away
  const run = () => {
    userSearch = {
      q: document.getElementById("user-q")?.value.trim() || "",
      role: document.getElementById("user-role")?.value || "",
    };
    renderUsers(userSearch.q, userSearch.role);
  };
  document.getElementById("user-search")?.addEventListener("click", run);
  document.getElementById("user-q")?.addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
  renderUsers(userSearch.q, userSearch.role);
}

async function renderUsers(q, role) {
  const list = document.getElementById("user-list");
  if (!list) return; // absent (tab switched): do not bump seq / kill new tab's load
  const seq = ++adminSeq;
  try {
    const rows = await adminVM.users(q, role);
    if (seq !== adminSeq || !list.isConnected) return;
    list.innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>User</th><th>Role</th><th>Verification</th><th>Jobs / Apps</th><th>Actions</th></tr></thead>
      <tbody>${rows.map(u => `<tr>
        <td><div class="flex gap-2" style="align-items:center">
          <span style="display:inline-flex;line-height:0;flex:none">${avatarHtml({ id: u.id, has_avatar: !!u.has_avatar, name: u.full_name || "", company: u.company_name || "" })}</span>
          <span><b>${escape(u.full_name)}</b><div class="text-xs text-muted">${escape(u.email)}${u.company_name ? ` · ${escape(u.company_name)}` : ""}${u.is_suspended ? ` · <span class="text-danger">SUSPENDED</span>` : ""}</div>${u.is_suspended && u.suspension_reason ? `<div class="text-xs text-danger" style="white-space:pre-wrap;word-break:break-word">Reason: ${escape(u.suspension_reason)}</div>` : ""}</span></div></td>
        <td>${escape(u.role)}</td>
        <td>${verificationBadge(u.verification_status, u.role === "student" ? "student" : "employer")}</td>
        <td>${escape(u.jobs_count)} / ${escape(u.applications_count)}</td>
        <td><div class="flex gap-2" style="flex-wrap:wrap">
          <button class="btn btn--soft btn--sm" data-user-view="${escape(u.id)}">👁 View profile</button>
          ${u.role !== "admin" ? `
            <button class="btn btn--ghost btn--sm" data-suspend="${escape(u.id)}" data-state="${u.is_suspended}">${u.is_suspended ? "Reactivate" : "Suspend"}</button>
            <button class="btn btn--soft btn--sm" data-verify-toggle="${escape(u.id)}" data-state="${u.verification_status}">${u.verification_status === "verified" ? "Unverify" : "Verify"}</button>
            <button class="btn btn--danger btn--sm" data-user-delete="${escape(u.id)}" data-name="${escape(u.full_name)}" data-email="${escape(u.email)}">🗑 Delete user</button>` : ""}
        </div></td></tr>`).join("")}
      </tbody></table></div>` : `<div class="empty"><p>No users found.</p></div>`;

    list.querySelectorAll("[data-user-view]").forEach(btn =>
      btn.addEventListener("click", () => openAdminUserModal(Number(btn.dataset.userView))));
    list.querySelectorAll("[data-suspend]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const suspend = btn.dataset.state !== "true";
        let reason = "";
        if (suspend) {
          // Reason is required: it is emailed to the user and shown at
          // login, so they know why. Cancel = no action at all.
          let input = prompt("Reason for suspension (required, 5–500 characters).\nThis reason will be emailed to the user:");
          if (input === null) return;
          reason = input.trim();
          while (reason.length < 5 || reason.length > 500) {
            input = prompt(reason.length > 500
              ? "Reason is too long — maximum 500 characters. Please shorten it:"
              : "A reason of at least 5 characters is required — it is emailed to the user:", reason);
            if (input === null) return;
            reason = input.trim();
          }
        }
        if (!confirm(suspend
          ? "Suspend this user? They will only have limited access (appeal + verification), and the reason will be emailed to them."
          : "Reactivate this user? They will be emailed that they can log in again.")) return;
        const reenable = disableRowButtons(btn);
        try { await adminVM.suspend(Number(btn.dataset.suspend), suspend, reason); toast.success(suspend ? "User suspended — reason emailed to them" : "User reactivated — email sent"); if (activeTab === "users") renderUsers(q, role); } // keep search/filter; only if tab still active
        catch (e) { toast.error(e.message); reenable(); }
      }));
    list.querySelectorAll("[data-verify-toggle]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const next = btn.dataset.state === "verified" ? "unverified" : "verified";
        const reenable = disableRowButtons(btn);
        try { await adminVM.setVerification(Number(btn.dataset.verifyToggle), next); toast.success("Verification updated"); if (activeTab === "users") renderUsers(q, role); }
        catch (e) { toast.error(e.message); reenable(); }
      }));
    list.querySelectorAll("[data-user-delete]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const who = `${btn.dataset.name || "this user"} (${btn.dataset.email || ""})`;
        if (!confirm(`Permanently DELETE the account of ${who}?\n\nTheir jobs, applications, messages, saved jobs and verification records will all be deleted. This cannot be undone.\n\n(Use Suspend instead if this might be temporary.)`)) return;
        // Optional reason: audit-logged and emailed to the deleted
        // user. Cancelling this prompt aborts the deletion entirely.
        let input = prompt("Reason for deletion (optional, max 500 characters).\nIt is recorded in the audit log and emailed to the user.\nLeave empty for no reason:");
        if (input === null) return;
        let reason = input.trim();
        while (reason.length > 500) {
          input = prompt("Reason is too long — maximum 500 characters. Please shorten it:", reason);
          if (input === null) return;
          reason = input.trim();
        }
        const reenable = disableRowButtons(btn); // whole row, double-click guard
        const original = btn.textContent;
        btn.textContent = "Deleting…";
        try {
          const res = await adminVM.deleteUser(Number(btn.dataset.userDelete), reason);
          toast.success(res.message || "User account deleted.");
          loadStats();
          if (activeTab === "users") renderUsers(q, role); // refresh list, keep search/filter
        } catch (e) {
          toast.error(e.message);
          btn.textContent = original;
          reenable();
        }
      }));
  } catch (e) { if (seq === adminSeq && list.isConnected) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`; }
}


// Complete user profile modal (admin only). Sequence-guarded: clicking
// two users fast can never show the first user's profile over the second.
let profileSeq = 0;
async function openAdminUserModal(userId) {
  const seq = ++profileSeq;
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,720px);max-height:90vh;overflow:auto;text-align:left">
        <div class="modal__head"><h3 style="margin:0">User profile</h3>
          <button class="btn btn--icon btn--ghost" data-close>✕</button></div>
        <p class="text-muted">Loading profile…</p>
      </div>
    </div>`;
  let modalEl = currentModalEl();
  const close = () => { profileSeq++; if (isModalCurrent(modalEl)) root.innerHTML = ""; };
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  let u;
  try {
    u = await adminVM.userDetail(userId);
  } catch (e) {
    if (seq === profileSeq && isModalCurrent(modalEl)) { toast.error(e.message); close(); }
    return;
  }
  if (seq !== profileSeq || !isModalCurrent(modalEl)) return; // superseded/closed/replaced
  const row = (label, value) =>
    `<div><b>${escape(label)}:</b> ${value ? escape(value) : "—"}</div>`;
  const lv = u.latest_verification;
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,720px);max-height:90vh;overflow:auto;text-align:left">
        <div class="modal__head">
          <div class="flex gap-2" style="align-items:center">
            <span style="display:inline-flex;line-height:0;flex:none">${avatarHtml({ id: u.id, has_avatar: !!u.has_avatar, name: u.full_name || "", company: u.company_name || "" })}</span>
            <div>
            <h3 style="margin:0">${escape(u.full_name)}</h3>
            <div class="mt-2 flex gap-2" style="flex-wrap:wrap">
              <span class="badge badge--slate">${escape(u.role)}</span>
              ${verificationBadge(u.verification_status, u.role === "student" ? "student" : "employer")}
              <span class="badge ${u.email_verified ? "badge--mint" : "badge--amber"}">${u.email_verified ? "Email verified" : "Email not verified"}</span>
              ${u.is_suspended ? `<span class="badge badge--rose">SUSPENDED</span>` : ""}
            </div>
            </div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        <div class="text-sm" style="display:grid;gap:.4rem">
          ${u.is_suspended ? `<div class="text-danger" style="white-space:pre-wrap;word-break:break-word"><b>Suspension reason:</b> ${u.suspension_reason ? escape(u.suspension_reason) : "—"}${u.suspended_at ? `\n<b>Suspended at:</b> ${escape(new Date(u.suspended_at).toLocaleString())}` : ""}</div>` : ""}
          ${row("Email", u.email)}
          ${row("Phone", u.phone)}
          ${row("City", u.city)}
          ${u.role === "employer" ? row("Company", u.company_name) : ""}
          ${row("Education", u.education)}
          ${row("Experience", u.experience)}
          ${row("Skills", (Array.isArray(u.skills) ? u.skills : []).join(", "))}
          <div><b>Bio:</b> ${u.bio ? `<span style="white-space:pre-wrap">${escape(u.bio)}</span>` : "—"}</div>
          ${u.role === "student" ? `<div><b>Applications:</b> ${escape(u.applications_count ?? 0)}</div>` : ""}
          ${u.role === "employer" ? `<div><b>Jobs:</b> ${escape(u.jobs_count ?? 0)} total · ${escape(u.jobs_approved ?? 0)} published · ${escape(u.jobs_pending ?? 0)} pending · ${escape(u.jobs_rejected ?? 0)} rejected</div>` : ""}
          ${lv ? `<div><b>Latest verification:</b> ${escape(lv.status)}${lv.organization ? ` · ${escape(lv.organization)}` : ""}${lv.document_type ? ` · ${escape(lv.document_type)}` : ""}${lv.submitted_at ? ` · submitted ${escape(new Date(lv.submitted_at).toLocaleString())}` : ""}</div>`
               : `<div><b>Latest verification:</b> —</div>`}
          <div><b>Joined:</b> ${escape(new Date(u.created_at).toLocaleString())}</div>
          <div><b>Resume:</b> ${u.has_resume ? "Uploaded" : "—"}</div>
        </div>
        <div class="flex gap-2 mt-4" style="flex-wrap:wrap">
          ${u.has_resume ? `
            <button class="btn btn--primary btn--sm" data-profile-open-resume>📄 Open Resume</button>
            <button class="btn btn--ghost btn--sm" data-profile-download-resume>⬇ Download CV</button>` : ""}
          <button class="btn btn--ghost btn--sm" data-close>Close</button>
        </div>
      </div>
    </div>`;
  modalEl = currentModalEl();
  const stillOpen = () => isModalCurrent(modalEl);
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());

  // Same guarded resume flow as the employer dashboard: authenticated
  // blob, both buttons disabled during fetch, DOCX downloads, popup
  // blocking reported instead of silently failing.
  async function fetchProfileResume() {
    const btns = [root.querySelector("[data-profile-open-resume]"),
                  root.querySelector("[data-profile-download-resume]")].filter(Boolean);
    btns.forEach(x => { x.disabled = true; });
    try { return await adminVM.userResumeBlob(u.id); }
    finally { btns.forEach(x => { x.disabled = false; }); }
  }
  function downloadProfileBlob(blob) {
    const isDocx = (blob.type || "").includes("wordprocessingml");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = isDocx ? "resume.docx" : "resume.pdf";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  root.querySelector("[data-profile-open-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return;
    const win = window.open("", "_blank");
    try {
      const blob = await fetchProfileResume();
      if (!stillOpen()) { if (win) win.close(); return; } // closed during fetch: cancel open/download
      if ((blob.type || "").includes("wordprocessingml")) {
        if (win) win.close();
        downloadProfileBlob(blob);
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
        toast.error("Popup blocked — please allow popups for this site, or use Download CV instead.");
      }
    } catch (err) {
      if (win) win.close();
      if (stillOpen()) toast.error(err.message || "Could not open the resume");
    }
  });
  root.querySelector("[data-profile-download-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return;
    try {
      const blob = await fetchProfileResume();
      if (!stillOpen()) return; // closed during fetch: cancel download
      downloadProfileBlob(blob);
    }
    catch (err) { if (stillOpen()) toast.error(err.message || "Could not download the resume"); }
  });
}

// ---------------------------------------------------------------- jobs
let jobStatusFilter = "pending";
let jobSearchQuery = ""; // preserved across filter clicks and action reloads
const currentJobQuery = () =>
  document.getElementById("job-q")?.value.trim() ?? jobSearchQuery;
async function loadJobs() {
  adminSeq++; // invalidate any in-flight tab load
  if (!content(`<div class="flex gap-2 mb-4" style="flex-wrap:wrap;align-items:center">
      ${[["pending", "⏳ Pending approval"], ["approved", "Published"], ["rejected", "Rejected"], ["", "All jobs"]]
        .map(([v, label]) => `<button class="btn btn--sm ${jobStatusFilter === v ? "btn--primary" : "btn--ghost"}" data-job-filter="${v}">${label}</button>`).join("")}
      <input class="input" id="job-q" placeholder="Search job title…" style="max-width:260px" value="${escape(jobSearchQuery)}" />
      <button class="btn btn--primary btn--sm" id="job-search">Search</button>
    </div><div id="job-list"><p class="text-muted">Loading jobs…</p></div>`)) return; // navigated away
  document.querySelectorAll("[data-job-filter]").forEach(b =>
    b.addEventListener("click", () => {
      jobSearchQuery = currentJobQuery(); // keep typed search across filters
      jobStatusFilter = b.dataset.jobFilter;
      loadJobs();
    }));
  const runJobSearch = () => { jobSearchQuery = currentJobQuery(); renderJobs(jobSearchQuery); };
  document.getElementById("job-search")?.addEventListener("click", runJobSearch);
  document.getElementById("job-q")?.addEventListener("keydown", (e) => { if (e.key === "Enter") runJobSearch(); });
  renderJobs(jobSearchQuery);
}

function moderationBadge(j) {
  if (j.moderation_status === "pending") return `<span class="badge badge--amber">⏳ Pending approval</span>`;
  if (j.moderation_status === "rejected") return `<span class="badge badge--rose">❌ Rejected</span>`;
  return `<span class="badge ${j.is_active ? "badge--mint" : "badge--slate"}">${j.is_active ? "Published" : "Closed"}</span>`;
}

async function renderJobs(q) {
  const list = document.getElementById("job-list");
  if (!list) return; // absent (tab switched): do not bump seq / kill new tab's load
  const seq = ++adminSeq;
  try {
    const rows = await adminVM.jobs(q, jobStatusFilter);
    if (seq !== adminSeq || !list.isConnected) return;
    list.innerHTML = rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Job</th><th>Employer</th><th>Applicants</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>${rows.map(j => `<tr>
        <td><b>${escape(j.title)}</b>
          <div class="text-xs text-muted">📍 ${escape(j.city)}${j.address ? ` · ${escape(j.address)}` : ""} · ${escape(j.pay || "Negotiable")} · ${escape(j.category)} · ${escape(j.job_type)}${j.shift ? ` · ${escape(j.shift)}` : ""}</div>
          ${j.moderation_status === "rejected" && j.rejection_reason ? `<div class="text-xs" style="color:var(--c-danger)">Reason: ${escape(j.rejection_reason)}</div>` : ""}</td>
        <td>${escape(j.company_name || j.employer_name || "—")}<div>${verificationBadge(j.employer_verification_status)}</div></td>
        <td>${escape(j.applicant_count)}</td>
        <td>${moderationBadge(j)}</td>
        <td><div class="flex gap-2" style="flex-wrap:wrap">
          <button class="btn btn--soft btn--sm" data-job-view="${escape(j.id)}">👁 View job</button>
          ${j.moderation_status !== "approved" ? `<button class="btn btn--primary btn--sm" data-job-approve="${escape(j.id)}">✓ Approve</button>` : ""}
          ${j.moderation_status !== "rejected" ? `<button class="btn btn--danger btn--sm" data-job-reject="${escape(j.id)}">Reject</button>` : ""}
        </div></td></tr>`).join("")}
      </tbody></table></div>` : `<div class="empty"><p>${jobStatusFilter === "pending" ? "No jobs waiting for approval. 🎉" : "No jobs found."}</p></div>`;

    const jobsById = new Map(rows.map(j => [j.id, j]));
    list.querySelectorAll("[data-job-view]").forEach(btn =>
      btn.addEventListener("click", () => {
        const job = jobsById.get(Number(btn.dataset.jobView));
        if (job) openAdminJobModal(job);
      }));
    list.querySelectorAll("[data-job-approve]").forEach(btn =>
      btn.addEventListener("click", () => adminApproveJob(btn, Number(btn.dataset.jobApprove))));
    list.querySelectorAll("[data-job-reject]").forEach(btn =>
      btn.addEventListener("click", () => adminRejectJob(btn, Number(btn.dataset.jobReject))));
  } catch (e) { if (seq === adminSeq && list.isConnected) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`; }
}


// Admin can only view + approve/reject a job (no close/delete).
async function adminApproveJob(btn, id, closeModal) {
  if (btn.disabled) return;
  const reenable = disableRowButtons(btn);
  try {
    await adminVM.approveJob(id);
    toast.success("Job approved — students can see it now");
    if (closeModal) closeModal();
    loadStats(); if (activeTab === "jobs") renderJobs(currentJobQuery());
  } catch (e) { toast.error(e.message); reenable(); }
}
async function adminRejectJob(btn, id, closeModal) {
  if (btn.disabled) return;
  const reason = prompt("Reason for rejecting this job (employer will see it, at least 3 characters):");
  if (reason === null) return;
  if (reason.trim().length < 3) { toast.error("Please enter a rejection reason of at least 3 characters."); return; }
  const reenable = disableRowButtons(btn);
  try {
    await adminVM.rejectJob(id, reason.trim());
    toast.success("Job rejected");
    if (closeModal) closeModal();
    loadStats(); if (activeTab === "jobs") renderJobs(currentJobQuery());
  } catch (e) { toast.error(e.message); reenable(); }
}

function openAdminJobModal(j) {
  const root = document.getElementById("modal-root");
  if (!root) return;
  const row = (label, value) => value ? `<div><b>${escape(label)}:</b> ${escape(value)}</div>` : "";
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,720px);max-height:90vh;overflow:auto;text-align:left">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">${escape(j.title)}</h3>
            <div class="mt-2">${moderationBadge(j)} ${verificationBadge(j.employer_verification_status)}</div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        <div class="text-sm" style="display:grid;gap:.4rem">
          ${row("Company", j.company_name)}
          ${row("Employer", j.employer_name)}
          ${row("Employer email", j.employer_email)}
          ${row("Category", j.category)}
          ${row("Job type", j.job_type)}
          ${row("Shift", j.shift)}
          ${row("Pay", j.pay || "Negotiable")}
          ${row("City", j.city)}
          ${row("Address", j.address)}
          ${row("Skills", (Array.isArray(j.required_skills) ? j.required_skills : []).join(", "))}
          <div><b>State:</b> ${j.is_active ? "Open" : "Closed by employer"} · <b>Moderation:</b> ${escape(j.moderation_status || "approved")}</div>
          <div><b>Applicants:</b> ${escape(j.applicant_count ?? 0)}</div>
          <div><b>Posted:</b> ${escape(new Date(j.created_at).toLocaleString())}</div>
          ${j.moderation_status === "rejected" && j.rejection_reason ? `<div class="text-danger"><b>Rejection reason:</b> ${escape(j.rejection_reason)}</div>` : ""}
        </div>
        <h4 class="mt-4">Description</h4>
        <p class="text-sm" style="white-space:pre-wrap">${escape(j.description || "—")}</p>
        <div class="flex gap-2 mt-4" style="flex-wrap:wrap">
          ${j.moderation_status !== "approved" ? `<button class="btn btn--primary btn--sm" data-modal-approve>✓ Approve</button>` : ""}
          ${j.moderation_status !== "rejected" ? `<button class="btn btn--danger btn--sm" data-modal-reject>Reject</button>` : ""}
          <button class="btn btn--ghost btn--sm" data-close>Close</button>
        </div>
      </div>
    </div>`;
  const modalEl = currentModalEl();
  const close = () => { if (isModalCurrent(modalEl)) root.innerHTML = ""; };
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  root.querySelector("[data-modal-approve]")?.addEventListener("click", (e) => adminApproveJob(e.currentTarget, j.id, close));
  root.querySelector("[data-modal-reject]")?.addEventListener("click", (e) => adminRejectJob(e.currentTarget, j.id, close));
}

// ---------------------------------------------------------------- contact messages
function contactReplyBlockHTML(m) {
  if (!m.reply_text) return "";
  const when = m.replied_at ? new Date(m.replied_at).toLocaleString() : "";
  return `
    <div class="card mt-4" style="background:var(--c-bg-soft);padding:1rem;border:1px solid var(--c-border)">
      <div class="text-xs text-muted" style="font-weight:700">↩ Your reply${when ? ` · ${escape(when)}` : ""}</div>
      <p class="text-sm" style="white-space:pre-wrap;word-break:break-word;margin:.35rem 0 0">${escape(m.reply_text)}</p>
    </div>`;
}

async function loadContactMessages() {
  const seq = ++adminSeq;
  if (!content(`<p class="text-muted">Loading contact messages…</p>`)) return;
  try {
    const rows = await adminVM.contactMessages();
    if (seq !== adminSeq) return;
    const el = content(rows.length ? rows.map(m => `
      <div class="card mb-4" data-contact-card="${escape(m.id)}" ${m.is_read ? "" : 'style="border-left:4px solid var(--brand-600, #0f766e)"'}>
        <div class="card__head">
          <div>
            <div class="card__title">${escape(m.subject)} ${m.is_read ? "" : '<span class="badge badge--amber" data-unread-badge>Unread</span>'} ${m.email_mismatch ? '<span class="badge badge--amber">⚠ Email differs from account</span>' : ""}</div>
            <div class="text-muted text-sm">${escape(m.name)} · <a href="mailto:${escape(encodeURIComponent(m.email))}">${escape(m.email)}</a>${m.user_id ? ` · user #${escape(m.user_id)}` : " · guest"}</div>
            ${m.email_mismatch ? `<div class="text-xs mt-1" style="color:var(--c-danger)">⚠ This sender is signed in as a ShiftHub user, but the email above is not their account email. A reply goes to the address above — check it is really them before sending anything sensitive.</div>` : ""}
          </div>
          <span class="text-xs text-muted">${escape(new Date(m.created_at).toLocaleString())}</span>
        </div>
        <p class="text-sm" style="white-space:pre-wrap;margin:.4rem 0 0">${escape(m.message)}</p>
        <div data-contact-reply-block>${contactReplyBlockHTML(m)}</div>
        <div class="flex gap-2 mt-4" style="flex-wrap:wrap">
          ${m.is_read ? "" : `<button class="btn btn--primary btn--sm" data-contact-read="${escape(m.id)}">✓ Mark read</button>`}
          <button class="btn btn--soft btn--sm" data-contact-reply-toggle="${escape(m.id)}">${m.reply_text ? "↩ Reply again" : "↩ Reply"}</button>
          <button class="btn btn--ghost btn--sm" data-contact-delete="${escape(m.id)}">🗑 Delete</button>
        </div>
        <div data-contact-reply-form="${escape(m.id)}" style="display:none" class="mt-4">
          <div class="field">
            <label>Reply to ${escape(m.email)} (sent by email)</label>
            <textarea class="textarea" rows="4" maxlength="2000" data-contact-reply-text
              placeholder="Write your reply…"></textarea>
            <div class="text-xs text-muted mt-1"><span data-contact-reply-count>0</span> / 2000 characters</div>
          </div>
          <div class="flex gap-2">
            <button class="btn btn--primary btn--sm" data-contact-reply-send="${escape(m.id)}" data-contact-email="${escape(m.email)}" data-email-mismatch="${m.email_mismatch ? "1" : ""}">Send reply</button>
            <button class="btn btn--ghost btn--sm" data-contact-reply-cancel="${escape(m.id)}">Cancel</button>
          </div>
        </div>
      </div>`).join("") : `<div class="empty"><p>No contact messages yet.</p></div>`);
    el?.querySelectorAll("[data-contact-delete]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        if (!confirm("Delete this message? This cannot be undone.")) return;
        btn.disabled = true;
        try {
          await adminVM.deleteContactMessage(Number(btn.dataset.contactDelete));
          toast.success("Message deleted");
          loadStats();
          if (activeTab === "contact") loadContactMessages();
        } catch (e) { toast.error(e.message); btn.disabled = false; }
      }));
    el?.querySelectorAll("[data-contact-read]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          await adminVM.markContactRead(Number(btn.dataset.contactRead));
          toast.success("Marked as read");
          loadStats();
          if (activeTab === "contact") loadContactMessages(); // don't stomp another tab
        } catch (e) { toast.error(e.message); btn.disabled = false; }
      }));
    // Reply: toggle form, live counter, guarded send. On success the
    // card is updated in place from the returned message (reply text,
    // read state, button label) so other open drafts/scroll survive.
    el?.querySelectorAll("[data-contact-reply-toggle]").forEach(btn =>
      btn.addEventListener("click", () => {
        const form = el.querySelector(`[data-contact-reply-form="${Number(btn.dataset.contactReplyToggle)}"]`);
        if (!form) return;
        const opening = form.style.display === "none";
        form.style.display = opening ? "" : "none";
        if (opening) form.querySelector("[data-contact-reply-text]")?.focus();
      }));
    el?.querySelectorAll("[data-contact-reply-cancel]").forEach(btn =>
      btn.addEventListener("click", () => {
        const form = el.querySelector(`[data-contact-reply-form="${Number(btn.dataset.contactReplyCancel)}"]`);
        if (form) form.style.display = "none";
      }));
    el?.querySelectorAll("[data-contact-reply-text]").forEach(textarea =>
      textarea.addEventListener("input", () => {
        const count = textarea.closest("[data-contact-reply-form]")
          ?.querySelector("[data-contact-reply-count]");
        if (count) count.textContent = String(textarea.value.length);
      }));
    el?.querySelectorAll("[data-contact-reply-send]").forEach(btn =>
      btn.addEventListener("click", async () => {
        if (btn.disabled) return; // double-submit guard
        const id = Number(btn.dataset.contactReplySend);
        const form = el.querySelector(`[data-contact-reply-form="${id}"]`);
        const textarea = form?.querySelector("[data-contact-reply-text]");
        const replyText = (textarea?.value || "").trim();
        if (!replyText) { toast.error("Write a reply first."); textarea?.focus(); return; }
        if (replyText.length > 2000) { toast.error("Reply is too long — maximum 2000 characters."); return; }
        if (btn.dataset.emailMismatch === "1"
            && !confirm(`⚠ Email differs from account\n\nThis reply will be emailed to ${btn.dataset.contactEmail || "the address on the message"}, which is not the sender's ShiftHub account email. Send anyway?`)) {
          return; // draft stays in the textarea
        }
        btn.disabled = true;
        const original = btn.textContent;
        btn.textContent = "Sending…";
        try {
          const updated = await adminVM.replyContactMessage(id, replyText);
          toast.success("Reply sent by email.");
          loadStats(); // unread count drops (reply marks it read)
          const card = el.querySelector(`[data-contact-card="${id}"]`);
          if (card && card.isConnected) {
            card.style.borderLeft = "";
            card.querySelector("[data-unread-badge]")?.remove();
            card.querySelector("[data-contact-read]")?.remove();
            const block = card.querySelector("[data-contact-reply-block]");
            if (block) block.innerHTML = contactReplyBlockHTML(updated);
            const toggle = card.querySelector("[data-contact-reply-toggle]");
            if (toggle) toggle.textContent = "↩ Reply again";
            if (form) form.style.display = "none";
            if (textarea) textarea.value = "";
            const count = form?.querySelector("[data-contact-reply-count]");
            if (count) count.textContent = "0";
          }
        } catch (e) {
          toast.error(e.message);
        } finally {
          btn.disabled = false;
          btn.textContent = original;
        }
      }));
  } catch (e) { if (seq === adminSeq) content(`<p class="text-danger">${escape(e.message)}</p>`); }
}

// ---------------------------------------------------------------- applications + audit
async function loadApplications() {
  const seq = ++adminSeq;
  content(`<p class="text-muted">Loading applications…</p>`);
  try {
    const rows = await adminVM.applications();
    if (seq !== adminSeq) return;
    content(rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>Job</th><th>Student</th><th>Employer</th><th>Match</th><th>Status</th><th>Date</th></tr></thead>
      <tbody>${rows.map(a => `<tr>
        <td><b>${escape(a.job_title || `#${a.job_id}`)}</b></td>
        <td>${escape(a.student_name || "—")}</td>
        <td>${escape(a.employer_name || "—")}</td>
        <td>${escape(a.match_score)}%</td>
        <td><span class="badge badge--slate">${escape(a.status)}</span></td>
        <td>${new Date(a.created_at).toLocaleDateString()}</td></tr>`).join("")}
      </tbody></table></div>` : `<div class="empty"><p>No applications yet.</p></div>`);
  } catch (e) { if (seq === adminSeq) content(`<p class="text-danger">${escape(e.message)}</p>`); }
}

async function loadAudit() {
  const seq = ++adminSeq;
  content(`<p class="text-muted">Loading audit log…</p>`);
  try {
    const rows = await adminVM.auditLogs();
    if (seq !== adminSeq) return;
    content(rows.length ? `<div class="table-wrap"><table>
      <thead><tr><th>When</th><th>Admin</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
      <tbody>${rows.map(r => `<tr>
        <td>${new Date(r.created_at).toLocaleString()}</td>
        <td>${escape(r.admin_name || `#${r.admin_id}`)}</td>
        <td><span class="badge badge--brand">${escape(r.action)}</span></td>
        <td>${escape(r.target_type)} ${escape(r.target_id ?? "")}</td>
        <td>${escape(r.details)}</td></tr>`).join("")}
      </tbody></table></div>` : `<div class="empty"><p>No admin actions recorded yet.</p></div>`);
  } catch (e) { if (seq === adminSeq) content(`<p class="text-danger">${escape(e.message)}</p>`); }
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
