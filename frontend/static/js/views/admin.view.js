import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { formatBytes } from "../core/image-compress.js";
import { adminVM } from "../viewmodels/admin.vm.js";
import { verificationVM, verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent } from "../core/modal.js";
import { changePasswordHTML, bindChangePassword } from "./change-password.view.js";
import { emailChangeHTML, bindEmailChange, securitySectionHTML, bindSecuritySection } from "./account-sections.view.js";
import { avatarHtml } from "./avatar.view.js";
import { formatDate, formatDateTime, matchScoreLabel, mailtoHref, todayPKT } from "../core/format.js";
import { deadlineHtml, isJobExpired } from "./jobs.view.js";
import { icons } from "../core/icons.js";

let activeTab = "verifications";
let adminSeq = 0; // bumped per tab/filter/search load; stale responses are dropped
let userSearch = { q: "", role: "" };
let thumbnailUrls = [];
const PAGE_SIZE = 50;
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
  verificationSearch = "";
  contactSearch = ""; contactFilter = "all"; contactSubject = "";
  applicationsSearch = ""; auditSearch = ""; auditAction = ""; knownAuditActions.clear();
  revokeThumbnails();
}
window.addEventListener("hashchange", () => {
  const path = window.location.hash.replace(/^#/, "").split("?")[0];
  if (path !== "/admin") revokeThumbnails();
});
const debounce = (fn, ms = 300) => {
  let timer = null;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
};
function disableRowButtons(btn) {
  const row = btn.closest(".card, tr") || btn.parentElement;
  const btns = row ? [...row.querySelectorAll("button")] : [btn];
  btns.forEach(x => { x.disabled = true; });
  return () => btns.forEach(x => { x.disabled = false; });
}
// v32 presentation helpers: initials disc + tone class from a name.
const vaInitials = (name) => String(name || "?").trim().split(/\s+/).filter(Boolean)
  .slice(0, 2).map(w => w[0].toUpperCase()).join("") || "?";
const vaTone = (seed) => `va-tone-${[...String(seed ?? "")].reduce((a, c) => a + c.charCodeAt(0), 0) % 6}`;
const onAdminPage = () =>
  window.location.hash.replace(/^#/, "").split("?")[0] === "/admin";

async function openPrivateFile(fileId) {
  const cap = captureSession();
  const stillOpen = () => isSessionCurrent(cap)
    && session.user?.role === "admin" && onAdminPage();
  const win = window.open("", "_blank"); // synchronously: popup-blocker safe
  if (win) { try { win.document.write("<p style='font-family:sans-serif'>Loading…</p>"); } catch {} }
  try {
    const url = await verificationVM.fileObjectUrl(fileId);
    if (!stillOpen()) { // logged out / left admin meanwhile: never open
      URL.revokeObjectURL(url);
      if (win) win.close();
      return;
    }
    if (win && !win.closed) {
      win.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } else {
      URL.revokeObjectURL(url);
      toast.error("Popup blocked — please allow popups for this site");
    }
  } catch (e) {
    if (win) win.close();
    if (stillOpen() && e.status !== 401) toast.error(e.message);
  }
}

// Generic "Load more" footer for admin lists. state: {offset, hasMore,
// loadingMore}; onLoadMore(offset) appends and returns the new page info.
function paintLoadMore(container, state, label, onLoadMore) {
  container.querySelector("[data-admin-load-more-wrap]")?.remove();
  if (!state.hasMore) return;
  container.insertAdjacentHTML("beforeend",
    `<div class="admin-load-more" data-admin-load-more-wrap>
       <button class="btn btn--ghost btn--sm" data-admin-load-more>${escape(label)}</button>
     </div>`);
  container.querySelector("[data-admin-load-more]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled || state.loadingMore || !state.hasMore) return;
    state.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    try {
      await onLoadMore();
    } catch (err) {
      if (btn.isConnected) {
        toast.error(err.message || "Could not load more.");
        btn.disabled = false; btn.textContent = label;
      }
    } finally { state.loadingMore = false; }
  });
}
function showingHTML(shown, total, hasMore, noun) {
  return `<p class="admin-showing">${total != null
    ? `Showing ${shown} of ${total} ${noun}`
    : `Showing ${shown} ${noun}${hasMore ? "+" : ""}`}</p>`;
}
// Client-side text filter over already-loaded rows/cards.
function bindTextFilter(inputEl, container, rowSelector) {
  inputEl?.addEventListener("input", () => {
    const q = inputEl.value.trim().toLowerCase();
    container.querySelectorAll(rowSelector).forEach(row => {
      row.style.display = !q || row.textContent.toLowerCase().includes(q) ? "" : "none";
    });
  });
}

export async function adminDashboardView() {
  if (!session.user) { setTimeout(() => { window.location.hash = "#/login"; }, 0); return `<div class="container section"><p>Redirecting…</p></div>`; }
  if (session.user.role !== "admin") {
    return `<div class="container section admin-page"><div class="empty admin-empty"><div class="admin-empty__icon">${icons.shield}</div><h3>Admin only</h3><p>This panel is only for ShiftHub admins.</p><div class="admin-actions admin-actions--center"><a href="#/dashboard" class="btn btn--primary btn--sm">Go to dashboard</a><a href="#/jobs" class="btn btn--ghost btn--sm">Browse jobs</a></div></div></div>`;
  }
  setTimeout(loadAdmin, 0);
  return `
  <section class="section admin-page"><div class="container admin-shell">
    <header class="admin-head va-admin-head">
      <span class="va-admin-head__orb va-admin-head__orb--a" aria-hidden="true"></span>
      <span class="va-admin-head__orb va-admin-head__orb--b" aria-hidden="true"></span>
      <p class="admin-eyebrow">${icons.shield} Admin panel</p>
      <h1 class="admin-title">ShiftHub admin</h1>
      <p class="admin-lede">Review verification requests, manage users and jobs. Every action is recorded in the audit log.</p>
      <div class="va-admin-head__chips" aria-hidden="true">
        <span>${icons.check} Approve / reject queues</span>
        <span>${icons.users} Users &amp; verification</span>
        <span>${icons.briefcase} Job moderation</span>
        <span>${icons.doc} Audit-logged actions</span>
      </div>
    </header>
    <div id="admin-stats" class="admin-stats"><p class="text-muted">Loading stats…</p></div>
    <div class="admin-tabs" id="admin-tabs">
      ${[["verifications", "Verification queue", icons.shield], ["users", "Users", icons.users], ["jobs", "Jobs", icons.briefcase], ["contact", "Contact messages", icons.chat], ["applications", "Applications", icons.doc], ["audit", "Audit log", icons.clock], ["broadcast", "Broadcast", icons.bell], ["account", "Account", icons.eye]]
        .map(([key, label, icon]) => `<button class="btn btn--sm admin-tab${key === activeTab ? " is-active" : ""}" data-admin-tab="${key}">${icon}<span>${label}</span></button>`).join("")}
    </div>
    <div id="admin-content" class="admin-content"><p class="text-muted">Loading…</p></div>
  </div></section>`;
}

async function loadAdmin() {
  document.querySelectorAll("[data-admin-tab]").forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      revokeThumbnails();
      activeTab = btn.dataset.adminTab;
      document.querySelectorAll("[data-admin-tab]").forEach(b =>
        b.className = `btn btn--sm admin-tab${b.dataset.adminTab === activeTab ? " is-active" : ""}`);
      loadTab();
    });
  });
  loadStats();
  loadTab();
}

let statsSeq = 0;
async function loadStats() {
  const seq = ++statsSeq;
  try {
    const s = await adminVM.stats();
    if (seq !== statsSeq) return;
    const target = document.getElementById("admin-stats");
    if (target) target.innerHTML = [
      ["Pending verifications", s.pending_verifications, icons.shield, "va-tone-2", "Waiting for review"],
      ["Jobs pending approval", s.pending_jobs ?? 0, icons.briefcase, "va-tone-5", "Waiting for moderation"],
      ["Students", s.students, icons.users, "va-tone-1", "Registered students"],
      ["Employers", s.employers, icons.building, "va-tone-0", "Registered employers"],
      ["Verified users", s.verified_users, icons.check, "va-tone-1", "Identity verified"],
      ["Active jobs", `${s.active_jobs} / ${s.total_jobs}`, icons.star, "va-tone-4", "Live out of all jobs"],
      ["Applications", s.total_applications, icons.doc, "va-tone-3", "Submitted by students"],
      ["Unread contact messages", s.unread_contact_messages ?? 0, icons.chat, "va-tone-2", "In the contact inbox"],
    ].map(([label, value, icon, tone, sub]) => `<div class="stat admin-stat">
        <span class="va-stat__disc ${tone}" aria-hidden="true">${icon}</span>
        <span class="va-stat__body"><span class="stat__value">${escape(value)}</span>
        <span class="stat__label" style="display:block">${escape(label)}</span>
        <span class="va-stat__sub" style="display:block">${escape(sub)}</span></span></div>`).join("")
      + adminChartHTML(s);
    const contactTab = document.querySelector('[data-admin-tab="contact"]');
    if (contactTab) {
      const unread = Number(s.unread_contact_messages ?? 0);
      contactTab.innerHTML = `${icons.chat}<span>${unread > 0 ? `Contact messages (${unread})` : "Contact messages"}</span>`;
    }
  } catch (e) {
    if (seq !== statsSeq) return;
    const target = document.getElementById("admin-stats");
    if (target) {
      target.innerHTML = `<div class="empty admin-empty"><p class="text-danger">Could not load stats: ${escape(e.message)}</p>
        <button class="btn btn--primary btn--sm mt-2" data-stats-retry>Try again</button></div>`;
      target.querySelector("[data-stats-retry]")?.addEventListener("click", loadStats);
    }
  }
}

// CSS bar + donut chart built ONLY from the stats payload already
// fetched by loadStats (adminVM.stats): students / employers / admins,
// verified users, active jobs, applications. Zero-safe: bars sit at 0
// on their track and the donut falls back to an empty ring.
function adminChartHTML(s) {
  const num = (v) => Math.max(0, Number(v) || 0);
  const bars = [
    ["Students", num(s.students), "linear-gradient(90deg,var(--va-teal),var(--va-cyan))"],
    ["Employers", num(s.employers), "linear-gradient(90deg,var(--va-indigo),var(--va-violet))"],
    ["Verified users", num(s.verified_users), "linear-gradient(90deg,var(--va-green),var(--va-teal))"],
    ["Active jobs", num(s.active_jobs), "linear-gradient(90deg,var(--va-sky),var(--va-indigo))"],
    ["Applications", num(s.total_applications), "linear-gradient(90deg,var(--va-amber),var(--va-orange),var(--va-rose))"],
  ];
  const max = Math.max(1, ...bars.map(([, v]) => v));
  const slices = [
    ["Students", num(s.students), "#14b8a6"],
    ["Employers", num(s.employers), "#6366f1"],
    ["Admins", num(s.admins), "#f97316"],
  ];
  const total = num(s.total_users) || slices.reduce((a, [, v]) => a + v, 0);
  let acc = 0;
  const stops = total > 0 ? slices.filter(([, v]) => v > 0).map(([, v, color]) => {
    const from = (acc / total) * 360; acc += v;
    return `${color} ${from.toFixed(1)}deg ${((acc / total) * 360).toFixed(1)}deg`;
  }).join(", ") : "";
  const donutBg = stops
    ? `background:conic-gradient(${stops})`
    : "background:conic-gradient(color-mix(in srgb,var(--va-indigo) 16%,var(--c-bg-muted)) 0deg 360deg)";
  return `<div class="va-chart">
    <div>
      <h2 class="va-chart__title">${icons.star} Platform at a glance</h2>
      <p class="va-chart__sub">Live counts from the admin stats — bars scale to the largest value.</p>
      <div class="va-bars" role="img" aria-label="${escape(bars.map(([l, v]) => `${l}: ${v}`).join(", "))}">
        ${bars.map(([label, value, grad]) => `<div class="va-bar">
          <span class="va-bar__label">${escape(label)}</span>
          <span class="va-bar__track"><span class="va-bar__fill" style="display:block;width:${((value / max) * 100).toFixed(1)}%;background:${grad}"></span></span>
          <span class="va-bar__value">${escape(value)}</span></div>`).join("")}
      </div>
    </div>
    <div class="va-donut-wrap">
      <div class="va-donut" style="${donutBg}" role="img"
        aria-label="Users by role: ${escape(slices.map(([l, v]) => `${l} ${v}`).join(", "))}">
        <div class="va-donut__center"><b>${escape(total)}</b><span>Total users</span></div>
      </div>
      <div class="va-legend">
        ${slices.map(([label, value, color]) => `<div class="va-legend__row">
          <span class="va-legend__dot" style="background:${color}"></span>${escape(label)}<b>${escape(value)}</b></div>`).join("")}
      </div>
    </div>
  </div>`;
}

function loadTab() {
  ({ verifications: loadVerifications, users: loadUsers, jobs: loadJobs,
     contact: loadContactMessages, account: loadAccount, broadcast: loadBroadcast,
     applications: loadApplications, audit: loadAudit }[activeTab] || loadVerifications)();
}

function content(html) {
  const el = document.getElementById("admin-content");
  if (el) el.innerHTML = html;
  return el;
}

// ---------------------------------------------------------------- account
function loadAccount() {
  adminSeq++;
  const u = session.user || {};
  const el = content(`
    <div class="card admin-card admin-form-card">
      <div class="card__title">Account settings</div>
      <p class="text-muted text-sm">Signed in as <b>${escape(u.full_name || "")}</b>
        (${escape(u.email || "")}) · admin</p>
      ${changePasswordHTML()}
      ${emailChangeHTML()}
      ${securitySectionHTML()}
    </div>
    <div class="card admin-card admin-form-card mt-4">
      <div class="card__title">Create another admin</div>
      <p class="text-muted text-sm">Set their email and password here — they can log in immediately. Share the password with them securely; it is never emailed.</p>
      <form data-create-admin-form>
        <div class="field"><label>Full name</label>
          <input class="input" name="full_name" required maxlength="120" /></div>
        <div class="field"><label>Email</label>
          <input class="input" type="email" name="email" required maxlength="255" autocomplete="off" /></div>
        <div class="field"><label>Password</label>
          <input class="input" type="password" name="password" required minlength="8" maxlength="200" autocomplete="new-password" /></div>
        <div class="field"><label>Confirm password</label>
          <input class="input" type="password" name="confirm_password" required minlength="8" maxlength="200" autocomplete="new-password" /></div>
        <button class="btn btn--primary btn--sm" type="submit" data-create-admin-submit>Create admin</button>
      </form>
    </div>`);
  if (!el) return;
  bindChangePassword(el); bindEmailChange(el); bindSecuritySection(el);
  el.querySelector("[data-create-admin-form]")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector("[data-create-admin-submit]");
    if (btn.disabled) return;
    const fd = new FormData(form);
    const payload = {
      full_name: String(fd.get("full_name") || "").trim(),
      email: String(fd.get("email") || "").trim(),
      password: String(fd.get("password") || ""),
    };
    const confirmPassword = String(fd.get("confirm_password") || "");
    if (!payload.full_name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)) {
      toast.error("Enter a name and a valid email.");
      return;
    }
    if (payload.password.length < 8) {
      toast.error("Password must be at least 8 characters.");
      return;
    }
    if (payload.password !== confirmPassword) {
      toast.error("Passwords do not match.");
      return;
    }
    if (!confirm(`Create an admin account for ${payload.email}? They will have full admin access.`)) return;
    const cap = captureSession();
    btn.disabled = true; btn.textContent = "Creating…";
    try {
      const res = await adminVM.createAdmin(payload);
      if (!isSessionCurrent(cap)) return; // logged out / switched meanwhile
      toast.success(res?.message || `Admin account created for ${payload.email}.`);
      form.reset();
      loadStats();
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not create the admin account.");
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Create admin"; }
    }
  });
}

// ---------------------------------------------------------------- broadcast
function loadBroadcast() {
  adminSeq++;
  const el = content(`
    <div class="card admin-card admin-form-card admin-form-card--wide">
      <div class="card__title">Broadcast announcement</div>
      <p class="text-muted text-sm">Sent as an in-app notification and, to users who
        keep announcements on, by email (job alerts / announcements).</p>
      <form data-broadcast-form>
        <div class="field"><label>Send to</label>
          <select class="select" name="target">
            <option value="all">Everyone (students, employers and admins)</option>
            <option value="students">Students only</option>
            <option value="employers">Employers only</option>
          </select></div>
        <div class="field"><label>Title</label>
          <input class="input" name="title" required maxlength="120" placeholder="Announcement title" /></div>
        <div class="field"><label>Message</label>
          <textarea class="textarea" name="message" required maxlength="2000" rows="5"
            placeholder="Write the announcement…"></textarea>
          <div class="text-xs text-muted mt-1"><span data-broadcast-count>0</span> / 2000 characters</div></div>
        <button class="btn btn--primary btn--sm" type="submit" data-broadcast-submit>Send broadcast</button>
      </form>
    </div>`);
  if (!el) return;
  const form = el.querySelector("[data-broadcast-form]");
  const messageEl = form.querySelector('[name="message"]');
  const count = form.querySelector("[data-broadcast-count]");
  messageEl?.addEventListener("input", () => { count.textContent = String(messageEl.value.length); });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector("[data-broadcast-submit]");
    if (btn.disabled) return;
    const fd = new FormData(form);
    const payload = {
      target: String(fd.get("target") || "all"),
      title: String(fd.get("title") || "").trim(),
      message: String(fd.get("message") || "").trim(),
    };
    if (!payload.title || payload.message.length < 3) {
      toast.error("Enter a title and a message for the broadcast.");
      return;
    }
    const targetLabel = { all: "everyone (students, employers and admins, except you)",
                          students: "all students", employers: "all employers" }[payload.target];
    if (!confirm(`Send this announcement to ${targetLabel}?`)) return;
    const cap = captureSession();
    btn.disabled = true; btn.textContent = "Sending…";
    try {
      const res = await adminVM.broadcast(payload);
      if (!isSessionCurrent(cap)) return; // logged out / switched meanwhile
      // Report the ACTUAL queued/dropped counts, not the target size.
      if (res && (res.emails_queued != null || res.notifications_created != null)) {
        const parts = [];
        if (res.notifications_created != null) parts.push(`${res.notifications_created} in-app notification${res.notifications_created === 1 ? "" : "s"}`);
        if (res.emails_queued != null) parts.push(`${res.emails_queued} email${res.emails_queued === 1 ? "" : "s"} queued`);
        if (res.emails_dropped) parts.push(`${res.emails_dropped} email${res.emails_dropped === 1 ? "" : "s"} dropped`);
        if (res.emails_skipped) parts.push(`${res.emails_skipped} not emailed (unverified or announcements off)`);
        toast.success(`Broadcast sent: ${parts.join(", ")}.`);
      } else {
        toast.success(res?.message
          || (res?.recipients != null
              ? `Broadcast sent to ${res.recipients} user${res.recipients === 1 ? "" : "s"}.`
              : "Broadcast sent."));
      }
      form.reset();
      count.textContent = "0";
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not send the broadcast.");
    } finally {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Send broadcast"; }
    }
  });
}

// ---------------------------------------------------------------- verifications
let verificationFilter = "pending";
let verificationSearch = "";
let vState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
async function loadVerifications() {
  adminSeq++;
  if (!content(`<div class="admin-toolbar">
      <div class="admin-filter-group">
      ${[["pending", "Pending"], ["approved", "Approved"], ["rejected", "Rejected"], ["all", "All"]].map(([s, label]) =>
        `<button class="btn btn--sm admin-filter-btn${verificationFilter === s ? " is-active" : ""}" data-vfilter="${s}">${label}</button>`).join("")}
      </div>
      <input class="input admin-search" data-verification-search placeholder="Search name, organisation, email…"
        value="${escape(verificationSearch)}" />
    </div><div id="v-list"><p class="text-muted">Loading requests…</p></div>`)) return;
  document.querySelectorAll("[data-vfilter]").forEach(b =>
    b.addEventListener("click", () => {
      verificationFilter = b.dataset.vfilter;
      document.querySelectorAll("[data-vfilter]").forEach(x =>
        x.className = `btn btn--sm admin-filter-btn${x.dataset.vfilter === verificationFilter ? " is-active" : ""}`);
      renderVerifications(verificationFilter);
    }));
  const search = document.querySelector("[data-verification-search]");
  const runSearch = debounce(() => renderVerifications(verificationFilter));
  search?.addEventListener("input", () => {
    verificationSearch = search.value;
    runSearch(); // q goes to the server, not just the loaded page
  });
  renderVerifications(verificationFilter);
}

function verificationCardHTML(r) {
  return `
    <div class="card admin-card admin-verify-card va-verify--${escape(r.status)}" data-verification-card="${escape(r.id)}">
      <div class="card__head">
        <div class="va-verify-head">
          <span class="va-avatar ${vaTone(r.organization || r.user_name || r.id)}" aria-hidden="true">${escape(vaInitials(r.organization || r.user_name))}</span>
          <div>
          <div class="card__title">${escape(r.organization || "—")} ${verificationBadge(r.status === "approved" ? "verified" : r.status, r.role)}</div>
          <div class="text-muted text-sm">${escape(r.user_name || "")} · ${escape(r.role)} · ${escape(r.user_email || "")}${r.user_phone ? ` · ${escape(r.user_phone)}` : ""}${r.user_city ? ` · ${escape(r.user_city)}` : ""}</div>
          </div>
        </div>
        <span class="badge badge--slate admin-chip">${escape(r.status)}</span>
      </div>
      <div class="text-sm admin-detail-list admin-detail-list--cols">
        ${r.business_type ? `<div><b>Business type:</b> ${escape(r.business_type)}</div>` : ""}
        ${r.address ? `<div><b>Address:</b> ${escape(r.address)}</div>` : ""}
        <div><b>Registration number:</b> ${r.registration_number ? escape(r.registration_number) : "<span class='text-muted'>not provided (optional)</span>"}</div>
        ${r.document_type ? `<div><b>Document type:</b> ${escape(r.document_type)}</div>` : ""}
        ${r.note ? `<div><b>Note:</b> ${escape(r.note)}</div>` : ""}
        ${r.rejection_reason ? `<div class="text-danger"><b>Rejection reason:</b> ${escape(r.rejection_reason)}</div>` : ""}
        <div class="text-muted text-xs mt-2">Submitted ${escape(formatDateTime(r.created_at))}</div>
      </div>
      <div class="admin-gallery" data-gallery="${escape(r.id)}">
        ${(r.files || []).map(f => `
          <figure class="admin-gallery__item">
            ${(f.content_type || "").startsWith("image/")
              ? `<img class="admin-gallery__img" data-private-file="${escape(f.id)}" alt="${escape(f.kind)}" />`
              : `<button class="btn btn--ghost btn--sm" data-open-file="${escape(f.id)}">${icons.doc} Open document</button>`}
            <figcaption class="admin-gallery__cap">${f.kind === "business_photo" ? "Business photo" : "Document"} · ${formatBytes(f.size_bytes)}${f.original_size_bytes > f.size_bytes ? ` (was ${formatBytes(f.original_size_bytes)})` : ""}</figcaption>
          </figure>`).join("")}
      </div>
      ${r.status === "pending" ? `
      <div class="admin-actions">
        <button class="btn btn--primary btn--sm admin-btn-approve" data-approve="${escape(r.id)}">${icons.check} Approve</button>
        <button class="btn btn--ghost btn--sm admin-btn-danger" data-reject="${escape(r.id)}">${icons.x} Reject</button>
      </div>` : ""}
    </div>`;
}

function bindVerificationCards(list, seq) {
  list.querySelectorAll("[data-private-file]").forEach(async (img) => {
    if (img.dataset.thumbBound === "1") return;
    img.dataset.thumbBound = "1";
    img.addEventListener("click", () => openPrivateFile(img.dataset.privateFile));
    try {
      const url = await verificationVM.fileObjectUrl(img.dataset.privateFile);
      if (seq !== adminSeq || !img.isConnected) { URL.revokeObjectURL(url); return; }
      thumbnailUrls.push(url);
      img.src = url;
    } catch { img.alt = "Could not load photo"; }
  });
  list.querySelectorAll("[data-open-file]").forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => openPrivateFile(btn.dataset.openFile));
  });
  list.querySelectorAll("[data-approve]").forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      const cap = captureSession();
      const reenable = disableRowButtons(btn);
      try { await adminVM.approve(Number(btn.dataset.approve)); if (!isSessionCurrent(cap)) return; toast.success("Verification approved"); loadStats(); if (activeTab === "verifications") loadVerifications(); }
      catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); reenable(); }
    });
  });
  list.querySelectorAll("[data-reject]").forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", async () => {
      if (btn.disabled) return;
      const reason = prompt("Reason for rejection (the user will see this, at least 3 characters):");
      if (reason === null) return;
      if (reason.trim().length < 3) { toast.error("Please enter a rejection reason of at least 3 characters."); return; }
      const cap = captureSession();
      const reenable = disableRowButtons(btn);
      try { await adminVM.reject(Number(btn.dataset.reject), reason.trim()); if (!isSessionCurrent(cap)) return; toast.success("Verification rejected"); loadStats(); if (activeTab === "verifications") loadVerifications(); }
      catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); reenable(); }
    });
  });
}

async function renderVerifications(status, append = false) {
  const list = document.getElementById("v-list");
  if (!list) return;
  const seq = append ? adminSeq : ++adminSeq;
  if (!append) { revokeThumbnails(); vState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 }; }
  try {
    const page = await adminVM.verifications(status, PAGE_SIZE, append ? vState.offset : 0, verificationSearch.trim());
    if (seq !== adminSeq || !list.isConnected) return;
    const rows = page.rows;
    vState.offset = (append ? vState.offset : 0) + rows.length;
    vState.hasMore = page.hasMore && rows.length > 0;
    vState.total = page.total ?? vState.total;
    vState.shown += rows.length;
    if (!append && !rows.length) {
      list.innerHTML = `<div class="empty admin-empty"><p>${verificationSearch.trim()
        ? "No verification requests match your search."
        : `No ${status} verification requests.`}</p></div>`;
      return;
    }
    const cards = rows.map(verificationCardHTML).join("");
    if (append) {
      list.querySelector("[data-admin-load-more-wrap]")?.remove();
      list.querySelector("[data-showing]")?.remove();
      list.insertAdjacentHTML("beforeend", cards);
    } else {
      list.innerHTML = cards;
    }
    list.insertAdjacentHTML("beforeend",
      `<div data-showing>${showingHTML(vState.shown, vState.total, vState.hasMore, "requests")}</div>`);
    bindVerificationCards(list, seq);
    paintLoadMore(list, vState, "Load more requests", () => renderVerifications(status, true));
  } catch (e) {
    if (!append && seq === adminSeq && list.isConnected) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
    else if (append) throw e;
  }
}

// ---------------------------------------------------------------- users
let usersState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
async function loadUsers() {
  adminSeq++;
  if (!content(`<div class="admin-toolbar">
      <input class="input admin-search" id="user-q" placeholder="Search name, email, company…" value="${escape(userSearch.q)}" />
      <select class="select admin-select" id="user-role">
        <option value="" ${userSearch.role === "" ? "selected" : ""}>All roles</option>
        ${["student", "employer", "admin"].map(r => `<option ${userSearch.role === r ? "selected" : ""}>${r}</option>`).join("")}
      </select>
      <button class="btn btn--primary btn--sm" id="user-search">Search</button>
    </div><div id="user-list"><p class="text-muted">Loading users…</p></div>`)) return;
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

// Demote is primary-admin only: non-primary admins see no demote
// button anywhere; the primary admin and self are never targets.
const canDemote = (u) => !!session.user?.is_primary_admin
  && u?.role === "admin" && !u.is_primary_admin
  && Number(u.id) !== Number(session.user?.id);
const lockedLabel = (u) => u.is_locked
  ? `Locked${u.locked_until ? ` until ${formatDateTime(u.locked_until)}` : ""}` : "";
async function demoteAdminUser(btn, target, { closeModal = null, refresh = null } = {}) {
  if (btn.disabled) return;
  const who = target.full_name || target.email || "this admin";
  if (!confirm(`Demote ${who} to student?

They will lose all admin access, become a student account, and all of their current sessions will be revoked (signed out everywhere).`)) return;
  const cap = captureSession();
  const reenable = disableRowButtons(btn);
  try {
    const res = await adminVM.demoteAdmin(Number(target.id));
    if (!isSessionCurrent(cap)) return;
    toast.success(res?.message || `${who} demoted to student — their sessions were revoked.`);
    if (closeModal) closeModal();
    loadStats();
    if (refresh) refresh();
    else if (activeTab === "users") renderUsers(userSearch.q, userSearch.role);
  } catch (e) {
    if (isSessionCurrent(cap)) toast.error(e.message || "Could not demote this admin.");
    reenable();
  }
}

function userRowHTML(u) {
  const isSelf = Number(u.id) === Number(session.user?.id);
  return `<tr data-user-row="${escape(u.id)}">
    <td><div class="flex gap-2" style="align-items:center">
      <span style="display:inline-flex;line-height:0;flex:none">${avatarHtml({ id: u.id, has_avatar: !!u.has_avatar, name: u.full_name || "", company: u.company_name || "" })}</span>
      <span><b>${escape(u.full_name)}</b><div class="text-xs text-muted">${escape(u.email)}${u.company_name ? ` · ${escape(u.company_name)}` : ""}${u.is_suspended ? ` · <span class="admin-flag">Suspended</span>` : ""}${u.is_deactivated ? ` · <span class="admin-flag">Deactivated</span>` : ""}${u.is_locked ? ` · <span class="admin-flag">${escape(lockedLabel(u))}</span>` : ""}${u.is_primary_admin ? ` · <span class="badge badge--brand admin-chip">Primary admin</span>` : ""}</div>${u.is_suspended && u.suspension_reason ? `<div class="text-xs text-danger" style="white-space:pre-wrap;word-break:break-word">Reason: ${escape(u.suspension_reason)}</div>` : ""}</span></div></td>
    <td><span class="va-role va-role--${escape(u.role)}">${escape(u.role)}</span></td>
    <td>${verificationBadge(u.verification_status, u.role === "student" ? "student" : "employer")}</td>
    <td><span class="va-count">${escape(u.jobs_count)} / ${escape(u.applications_count)}</span></td>
    <td><div class="admin-actions admin-actions--cell">
      <button class="btn btn--ghost btn--sm" data-user-view="${escape(u.id)}">${icons.eye} View profile</button>
      ${u.role !== "admin" ? `
        <button class="btn btn--ghost btn--sm" data-suspend="${escape(u.id)}" data-state="${u.is_suspended}">${u.is_suspended ? "Reactivate" : "Suspend"}</button>
        <button class="btn btn--ghost btn--sm" data-verify-toggle="${escape(u.id)}" data-state="${u.verification_status}">${u.verification_status === "verified" ? "Unverify" : "Verify"}</button>
        <button class="btn btn--ghost btn--sm admin-btn-danger" data-user-delete="${escape(u.id)}" data-name="${escape(u.full_name)}" data-email="${escape(u.email)}">Delete user</button>` : ""}
      ${canDemote(u) ? `<button class="btn btn--ghost btn--sm admin-btn-danger" data-user-demote="${escape(u.id)}" data-name="${escape(u.full_name)}" data-email="${escape(u.email)}">Demote to student</button>` : ""}
      ${!isSelf ? `
        <button class="btn btn--ghost btn--sm" data-user-reset="${escape(u.id)}">Send password reset</button>
        <button class="btn btn--ghost btn--sm" data-user-resend-verify="${escape(u.id)}">Resend verification</button>
        <button class="btn btn--ghost btn--sm" data-user-unlock="${escape(u.id)}">Unlock</button>` : ""}
    </div></td></tr>`;
}

async function adminUserAction(btn, action, successMessage) {
  if (btn.disabled) return;
  const cap = captureSession();
  const reenable = disableRowButtons(btn);
  try {
    const res = await action();
    if (isSessionCurrent(cap)) toast.success(res?.message || successMessage);
  } catch (e) {
    if (isSessionCurrent(cap)) toast.error(e.message || "That action failed.");
  } finally { reenable(); }
}

function bindUserRows(list, q, role) {
  const bind = (selector, handler) => list.querySelectorAll(selector).forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => handler(btn));
  });
  bind("[data-user-view]", btn => openAdminUserModal(Number(btn.dataset.userView)));
  bind("[data-user-demote]", btn => demoteAdminUser(btn, {
    id: Number(btn.dataset.userDemote), full_name: btn.dataset.name, email: btn.dataset.email,
  }, { refresh: () => renderUsers(q, role) }));
  bind("[data-user-reset]", btn => {
    if (confirm("Email this user a password-reset link?")) {
      adminUserAction(btn, () => adminVM.sendPasswordReset(Number(btn.dataset.userReset)),
        "Password-reset email sent.");
    }
  });
  bind("[data-user-resend-verify]", btn =>
    adminUserAction(btn, () => adminVM.resendVerification(Number(btn.dataset.userResendVerify)),
      "Verification email resent."));
  bind("[data-user-unlock]", btn =>
    adminUserAction(btn, () => adminVM.unlockUser(Number(btn.dataset.userUnlock)),
      "Account unlocked."));
  bind("[data-suspend]", async (btn) => {
    if (btn.disabled) return;
    const suspend = btn.dataset.state !== "true";
    let reason = "";
    if (suspend) {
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
    const cap = captureSession();
    const reenable = disableRowButtons(btn);
    try { await adminVM.suspend(Number(btn.dataset.suspend), suspend, reason); if (!isSessionCurrent(cap)) return; toast.success(suspend ? "User suspended — reason emailed to them" : "User reactivated — email sent"); if (activeTab === "users") renderUsers(q, role); }
    catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); reenable(); }
  });
  bind("[data-verify-toggle]", async (btn) => {
    if (btn.disabled) return;
    const next = btn.dataset.state === "verified" ? "unverified" : "verified";
    const cap = captureSession();
    const reenable = disableRowButtons(btn);
    try { await adminVM.setVerification(Number(btn.dataset.verifyToggle), next); if (!isSessionCurrent(cap)) return; toast.success("Verification updated"); if (activeTab === "users") renderUsers(q, role); }
    catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); reenable(); }
  });
  bind("[data-user-delete]", async (btn) => {
    if (btn.disabled) return;
    const who = `${btn.dataset.name || "this user"} (${btn.dataset.email || ""})`;
    if (!confirm(`Permanently delete the account of ${who}?\n\nTheir jobs, applications, messages, saved jobs and verification records will all be deleted. This cannot be undone.\n\n(Use Suspend instead if this might be temporary.)`)) return;
    let input = prompt("Reason for deletion (optional, max 500 characters).\nIt is recorded in the audit log and emailed to the user.\nLeave empty for no reason:");
    if (input === null) return;
    let reason = input.trim();
    while (reason.length > 500) {
      input = prompt("Reason is too long — maximum 500 characters. Please shorten it:", reason);
      if (input === null) return;
      reason = input.trim();
    }
    const reenable = disableRowButtons(btn);
    const original = btn.textContent;
    btn.textContent = "Deleting…";
    const cap = captureSession();
    try {
      const res = await adminVM.deleteUser(Number(btn.dataset.userDelete), reason);
      if (!isSessionCurrent(cap)) return;
      toast.success(res.message || "User account deleted.");
      loadStats();
      if (activeTab === "users") renderUsers(q, role);
    } catch (e) {
      if (isSessionCurrent(cap)) toast.error(e.message);
      btn.textContent = original;
      reenable();
    }
  });
}

async function renderUsers(q, role, append = false) {
  const list = document.getElementById("user-list");
  if (!list) return;
  const seq = append ? adminSeq : ++adminSeq;
  if (!append) usersState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
  try {
    const page = await adminVM.users(q, role, PAGE_SIZE, append ? usersState.offset : 0);
    if (seq !== adminSeq || !list.isConnected) return;
    const rows = page.rows;
    usersState.offset = (append ? usersState.offset : 0) + rows.length;
    usersState.hasMore = page.hasMore && rows.length > 0;
    usersState.total = page.total ?? usersState.total;
    usersState.shown += rows.length;
    if (!append && !rows.length) {
      list.innerHTML = `<div class="empty admin-empty"><p>No users found.</p></div>`;
      return;
    }
    if (append) {
      list.querySelector("[data-admin-load-more-wrap]")?.remove();
      list.querySelector("[data-showing]")?.remove();
      list.querySelector("tbody")?.insertAdjacentHTML("beforeend", rows.map(userRowHTML).join(""));
    } else {
      list.innerHTML = `<div class="table-wrap admin-table-wrap"><table class="admin-table">
        <thead><tr><th>User</th><th>Role</th><th>Verification</th><th>Jobs / applications</th><th>Actions</th></tr></thead>
        <tbody>${rows.map(userRowHTML).join("")}</tbody></table></div>`;
    }
    list.insertAdjacentHTML("beforeend",
      `<div data-showing>${showingHTML(usersState.shown, usersState.total, usersState.hasMore, "users")}</div>`);
    bindUserRows(list, q, role);
    paintLoadMore(list, usersState, "Load more users", () => renderUsers(q, role, true));
  } catch (e) {
    if (!append && seq === adminSeq && list.isConnected) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
    else if (append) throw e;
  }
}

// Complete user profile modal (admin only, view-only: never edits).
let profileSeq = 0;
async function openAdminUserModal(userId) {
  const seq = ++profileSeq;
  const root = document.getElementById("modal-root");
  if (!root) return;
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal admin-modal" data-modal>
        <div class="modal__head admin-modal__head"><h3 class="admin-modal__title">User profile</h3>
          <button class="btn btn--icon btn--ghost" data-close aria-label="Close">${icons.x}</button></div>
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
  if (seq !== profileSeq || !isModalCurrent(modalEl)) return;
  const row = (label, value) =>
    `<div><b>${escape(label)}:</b> ${value ? escape(value) : "—"}</div>`;
  const lv = u.latest_verification;
  const isSelf = Number(u.id) === Number(session.user?.id);
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal admin-modal" data-modal>
        <div class="modal__head admin-modal__head">
          <div class="flex gap-2" style="align-items:center">
            <span style="display:inline-flex;line-height:0;flex:none">${avatarHtml({ id: u.id, has_avatar: !!u.has_avatar, name: u.full_name || "", company: u.company_name || "" })}</span>
            <div>
            <h3 class="admin-modal__title">${escape(u.full_name)}</h3>
            <div class="mt-2 flex gap-2" style="flex-wrap:wrap">
              <span class="badge badge--slate admin-chip">${escape(u.role)}</span>
              ${verificationBadge(u.verification_status, u.role === "student" ? "student" : "employer")}
              <span class="badge admin-chip ${u.email_verified ? "badge--mint" : "badge--amber"}">${u.email_verified ? "Email verified" : "Email not verified"}</span>
              ${u.is_suspended ? `<span class="badge badge--rose admin-chip">Suspended</span>` : ""}
              ${u.is_deactivated ? `<span class="badge badge--rose admin-chip">Deactivated</span>` : ""}
              ${u.is_locked ? `<span class="badge badge--rose admin-chip">${escape(lockedLabel(u))}</span>` : ""}
              ${u.is_primary_admin ? `<span class="badge badge--brand admin-chip">Primary admin</span>` : ""}
            </div>
            </div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close aria-label="Close">${icons.x}</button>
        </div>
        <div class="text-sm admin-detail-list">
          ${u.is_suspended ? `<div class="text-danger" style="white-space:pre-wrap;word-break:break-word"><b>Suspension reason:</b> ${u.suspension_reason ? escape(u.suspension_reason) : "—"}${u.suspended_at ? `\n<b>Suspended at:</b> ${escape(formatDateTime(u.suspended_at))}` : ""}</div>` : ""}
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
          ${lv ? `<div><b>Latest verification:</b> ${escape(lv.status)}${lv.organization ? ` · ${escape(lv.organization)}` : ""}${lv.document_type ? ` · ${escape(lv.document_type)}` : ""}${lv.submitted_at ? ` · submitted ${escape(formatDateTime(lv.submitted_at))}` : ""}</div>`
               : `<div><b>Latest verification:</b> —</div>`}
          <div><b>Joined:</b> ${escape(formatDateTime(u.created_at))}</div>
          <div><b>Resume:</b> ${u.has_resume ? "Uploaded" : "—"}</div>
        </div>
        <div class="admin-actions">
          ${u.has_resume ? `
            <button class="btn btn--ghost btn--sm" data-profile-open-resume>${icons.doc} Open resume</button>
            <button class="btn btn--ghost btn--sm" data-profile-download-resume>Download CV</button>` : ""}
          ${canDemote(u) ? `<button class="btn btn--ghost btn--sm admin-btn-danger" data-profile-demote>Demote to student</button>` : ""}
          ${!isSelf ? `
            <button class="btn btn--ghost btn--sm" data-profile-reset>Send password reset</button>
            <button class="btn btn--ghost btn--sm" data-profile-resend-verify>Resend verification</button>
            <button class="btn btn--ghost btn--sm" data-profile-unlock>Unlock account</button>` : ""}
          <button class="btn btn--ghost btn--sm" data-close>Close</button>
        </div>
      </div>
    </div>`;
  modalEl = currentModalEl();
  const stillOpen = () => isModalCurrent(modalEl);
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  root.querySelector("[data-profile-reset]")?.addEventListener("click", (e) => {
    if (confirm("Email this user a password-reset link?")) {
      adminUserAction(e.currentTarget, () => adminVM.sendPasswordReset(u.id),
        "Password-reset email sent.");
    }
  });
  root.querySelector("[data-profile-resend-verify]")?.addEventListener("click", (e) =>
    adminUserAction(e.currentTarget, () => adminVM.resendVerification(u.id),
      "Verification email resent."));
  root.querySelector("[data-profile-unlock]")?.addEventListener("click", (e) =>
    adminUserAction(e.currentTarget, () => adminVM.unlockUser(u.id), "Account unlocked."));
  root.querySelector("[data-profile-demote]")?.addEventListener("click", (e) =>
    demoteAdminUser(e.currentTarget, u, { closeModal: close }));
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
    const cap = captureSession();
    const win = window.open("", "_blank");
    try {
      const blob = await fetchProfileResume();
      if (!stillOpen() || !isSessionCurrent(cap)) { if (win) win.close(); return; }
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
      if (stillOpen() && err.status !== 401) toast.error(err.message || "Could not open the resume");
    }
  });
  root.querySelector("[data-profile-download-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return;
    const cap = captureSession();
    try {
      const blob = await fetchProfileResume();
      if (!stillOpen() || !isSessionCurrent(cap)) return;
      downloadProfileBlob(blob);
    }
    catch (err) { if (stillOpen() && err.status !== 401) toast.error(err.message || "Could not download the resume"); }
  });
}

// ---------------------------------------------------------------- jobs
let jobStatusFilter = "pending";
let jobSearchQuery = "";
let jobsState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
const adminJobsById = new Map();
const currentJobQuery = () =>
  document.getElementById("job-q")?.value.trim() ?? jobSearchQuery;
async function loadJobs() {
  adminSeq++;
  if (!content(`<div class="admin-toolbar">
      <div class="admin-filter-group">
      ${[["pending", "Pending approval"], ["approved", "Published"], ["rejected", "Rejected"], ["", "All jobs"]]
        .map(([v, label]) => `<button class="btn btn--sm admin-filter-btn${jobStatusFilter === v ? " is-active" : ""}" data-job-filter="${v}">${label}</button>`).join("")}
      </div>
      <input class="input admin-search" id="job-q" placeholder="Search job title…" value="${escape(jobSearchQuery)}" />
      <button class="btn btn--primary btn--sm" id="job-search">Search</button>
    </div><div id="job-list"><p class="text-muted">Loading jobs…</p></div>`)) return;
  document.querySelectorAll("[data-job-filter]").forEach(b =>
    b.addEventListener("click", () => {
      jobSearchQuery = currentJobQuery();
      jobStatusFilter = b.dataset.jobFilter;
      loadJobs();
    }));
  const runJobSearch = () => { jobSearchQuery = currentJobQuery(); renderJobs(jobSearchQuery); };
  document.getElementById("job-search")?.addEventListener("click", runJobSearch);
  document.getElementById("job-q")?.addEventListener("keydown", (e) => { if (e.key === "Enter") runJobSearch(); });
  renderJobs(jobSearchQuery);
}

function moderationBadge(j) {
  if (j.moderation_status === "pending") return `<span class="badge badge--amber admin-chip">Pending approval</span>`;
  if (j.moderation_status === "rejected") return `<span class="badge badge--rose admin-chip">Rejected</span>`;
  return `<span class="badge admin-chip ${j.is_active ? "badge--mint" : "badge--slate"}">${j.is_active ? "Published" : "Closed"}</span>`;
}

function adminJobRowHTML(j) {
  return `<tr>
    <td><div class="va-job-cell"><span class="va-job-disc ${vaTone(j.category || j.title)}" aria-hidden="true">${icons.briefcase}</span><div><b>${escape(j.title)}</b>
      <div class="text-xs text-muted">${escape(j.city)}${j.address ? ` · ${escape(j.address)}` : ""} · ${escape(j.pay || "Negotiable")} · ${escape(j.category)} · ${escape(j.job_type)}${j.shift ? ` · ${escape(j.shift)}` : ""}</div>
      ${j.deadline ? `<div class="text-xs mt-1">${deadlineHtml(j)}</div>` : ""}
      ${j.moderation_status === "rejected" && j.rejection_reason ? `<div class="text-xs" style="color:var(--c-danger)">Reason: ${escape(j.rejection_reason)}</div>` : ""}</div></div></td>
    <td>${escape(j.company_name || j.employer_name || "—")}<div>${verificationBadge(j.employer_verification_status)}</div></td>
    <td>${escape(j.applicant_count ?? j.applications_count ?? 0)}${(j.views_count ?? j.view_count ?? j.views ?? 0) != null ? `<div class="text-xs text-muted">${escape(j.views_count ?? j.view_count ?? j.views ?? 0)} views</div>` : ""}</td>
    <td>${moderationBadge(j)}</td>
    <td><div class="admin-actions admin-actions--cell">
      <button class="btn btn--ghost btn--sm" data-job-view="${escape(j.id)}">${icons.eye} View job</button>
      ${j.moderation_status !== "approved" ? `<button class="btn btn--primary btn--sm admin-btn-approve" data-job-approve="${escape(j.id)}">${icons.check} Approve</button>` : ""}
      ${j.moderation_status !== "rejected" ? `<button class="btn btn--ghost btn--sm admin-btn-danger" data-job-reject="${escape(j.id)}">${icons.x} Reject</button>` : ""}
    </div></td></tr>`;
}

function bindAdminJobRows(list) {
  const bind = (selector, handler) => list.querySelectorAll(selector).forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => handler(btn));
  });
  bind("[data-job-view]", btn => {
    const job = adminJobsById.get(Number(btn.dataset.jobView));
    if (job) openAdminJobModal(job);
  });
  bind("[data-job-approve]", btn => adminApproveJob(btn, Number(btn.dataset.jobApprove), null, adminJobsById.get(Number(btn.dataset.jobApprove))));
  bind("[data-job-reject]", btn => adminRejectJob(btn, Number(btn.dataset.jobReject)));
}

async function renderJobs(q, append = false) {
  const list = document.getElementById("job-list");
  if (!list) return;
  const seq = append ? adminSeq : ++adminSeq;
  if (!append) { jobsState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 }; adminJobsById.clear(); }
  try {
    const page = await adminVM.jobs(q, jobStatusFilter, PAGE_SIZE, append ? jobsState.offset : 0);
    if (seq !== adminSeq || !list.isConnected) return;
    const rows = page.rows;
    rows.forEach(j => adminJobsById.set(j.id, j));
    jobsState.offset = (append ? jobsState.offset : 0) + rows.length;
    jobsState.hasMore = page.hasMore && rows.length > 0;
    jobsState.total = page.total ?? jobsState.total;
    jobsState.shown += rows.length;
    if (!append && !rows.length) {
      list.innerHTML = `<div class="empty admin-empty"><p>${jobStatusFilter === "pending" ? "No jobs waiting for approval." : "No jobs found."}</p></div>`;
      return;
    }
    if (append) {
      list.querySelector("[data-admin-load-more-wrap]")?.remove();
      list.querySelector("[data-showing]")?.remove();
      list.querySelector("tbody")?.insertAdjacentHTML("beforeend", rows.map(adminJobRowHTML).join(""));
    } else {
      list.innerHTML = `<div class="table-wrap admin-table-wrap"><table class="admin-table">
        <thead><tr><th>Job</th><th>Employer</th><th>Applicants</th><th>Status</th><th>Actions</th></tr></thead>
        <tbody>${rows.map(adminJobRowHTML).join("")}</tbody></table></div>`;
    }
    list.insertAdjacentHTML("beforeend",
      `<div data-showing>${showingHTML(jobsState.shown, jobsState.total, jobsState.hasMore, "jobs")}</div>`);
    bindAdminJobRows(list);
    paintLoadMore(list, jobsState, "Load more jobs", () => renderJobs(q, true));
  } catch (e) {
    if (!append && seq === adminSeq && list.isConnected) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
    else if (append) throw e;
  }
}

// Admin can only view + approve/reject a job (no close/delete).
async function adminApproveJob(btn, id, closeModal, jobHint = null) {
  if (btn.disabled) return;
  const cap = captureSession();
  const reenable = disableRowButtons(btn);
  try {
    const res = await adminVM.approveJob(id);
    if (!isSessionCurrent(cap)) return;
    // Approved != visible when the job is expired/closed: say so
    // instead of promising students can see it. Response fields win;
    // fall back to the row/modal job data.
    const job = { ...(jobHint || adminJobsById.get(Number(id)) || {}),
                  ...(res && typeof res === "object" ? res : {}) };
    const expired = isJobExpired(job);
    const closed = job.is_active === false;
    toast.success(expired
      ? "Job approved, but its deadline has passed — students won't see it until the employer extends the deadline."
      : closed
        ? "Job approved, but it is closed — students won't see it until the employer reopens it."
        : "Job approved — students can see it now");
    if (closeModal) closeModal();
    loadStats(); if (activeTab === "jobs") renderJobs(currentJobQuery());
  } catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); reenable(); }
}
async function adminRejectJob(btn, id, closeModal) {
  if (btn.disabled) return;
  const reason = prompt("Reason for rejecting this job (employer will see it, at least 3 characters):");
  if (reason === null) return;
  if (reason.trim().length < 3) { toast.error("Please enter a rejection reason of at least 3 characters."); return; }
  const cap = captureSession();
  const reenable = disableRowButtons(btn);
  try {
    await adminVM.rejectJob(id, reason.trim());
    if (!isSessionCurrent(cap)) return;
    toast.success("Job rejected");
    if (closeModal) closeModal();
    loadStats(); if (activeTab === "jobs") renderJobs(currentJobQuery());
  } catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); reenable(); }
}

function openAdminJobModal(j) {
  const root = document.getElementById("modal-root");
  if (!root) return;
  const row = (label, value) => value ? `<div><b>${escape(label)}:</b> ${escape(value)}</div>` : "";
  const expired = isJobExpired(j);
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal admin-modal" data-modal>
        <div class="modal__head admin-modal__head">
          <div>
            <h3 class="admin-modal__title">${escape(j.title)}</h3>
            <div class="mt-2">${moderationBadge(j)} ${verificationBadge(j.employer_verification_status)}${expired ? ` <span class="badge badge--rose admin-chip">Expired</span>` : ""}</div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close aria-label="Close">${icons.x}</button>
        </div>
        <div class="text-sm admin-detail-list">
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
          ${j.deadline ? `<div><b>Application deadline:</b> ${escape(String(j.deadline).slice(0, 10))}${expired ? ` <span class="badge badge--rose admin-chip">Expired</span>` : ""} <span class="text-muted">(today PKT: ${escape(todayPKT())})</span></div>` : `<div><b>Application deadline:</b> —</div>`}
          <div><b>State:</b> ${j.is_active ? "Open" : "Closed by employer"} · <b>Moderation:</b> ${escape(j.moderation_status || "approved")}</div>
          <div><b>Applicants:</b> ${escape(j.applicant_count ?? j.applications_count ?? 0)}${(j.views_count ?? j.view_count ?? j.views ?? 0) != null ? ` · <b>Views:</b> ${escape(j.views_count ?? j.view_count ?? j.views ?? 0)}` : ""}</div>
          <div><b>Posted:</b> ${escape(formatDateTime(j.created_at))}</div>
          ${j.moderation_status === "rejected" && j.rejection_reason ? `<div class="text-danger"><b>Rejection reason:</b> ${escape(j.rejection_reason)}</div>` : ""}
        </div>
        <h4 class="admin-modal__subhead">Description</h4>
        <p class="text-sm admin-modal__desc">${escape(j.description || "—")}</p>
        <div class="admin-actions">
          ${j.moderation_status !== "approved" ? `<button class="btn btn--primary btn--sm admin-btn-approve" data-modal-approve>${icons.check} Approve</button>` : ""}
          ${j.moderation_status !== "rejected" ? `<button class="btn btn--ghost btn--sm admin-btn-danger" data-modal-reject>${icons.x} Reject</button>` : ""}
          <button class="btn btn--ghost btn--sm" data-close>Close</button>
        </div>
      </div>
    </div>`;
  const modalEl = currentModalEl();
  const close = () => { if (isModalCurrent(modalEl)) root.innerHTML = ""; };
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  root.querySelector("[data-modal-approve]")?.addEventListener("click", (e) => adminApproveJob(e.currentTarget, j.id, close, j));
  root.querySelector("[data-modal-reject]")?.addEventListener("click", (e) => adminRejectJob(e.currentTarget, j.id, close));
}

// ---------------------------------------------------------------- contact messages
function contactReplyBlockHTML(m) {
  if (!m.reply_text) return "";
  const when = m.replied_at ? formatDateTime(m.replied_at) : "";
  return `
    <div class="admin-reply-block">
      <div class="admin-reply-block__label">Your reply${when ? ` · ${escape(when)}` : ""}</div>
      <p class="text-sm admin-reply-block__text">${escape(m.reply_text)}</p>
    </div>`;
}

function contactCardHTML(m) {
  return `
    <div class="card admin-card admin-contact-card" data-contact-card="${escape(m.id)}" data-contact-read-state="${m.is_read ? "read" : "unread"}" ${m.is_read ? "" : 'style="border-left:3px solid var(--brand-600)"'}>
      <div class="card__head">
        <div class="va-verify-head">
          <span class="va-avatar ${vaTone(m.name || m.email || m.id)}" aria-hidden="true">${escape(vaInitials(m.name || m.email))}</span>
          <div>
          <div class="card__title">${escape(m.subject)} ${m.is_read ? "" : '<span class="badge badge--amber admin-chip" data-unread-badge>Unread</span>'} ${m.email_mismatch ? '<span class="badge badge--amber admin-chip">Email differs from account</span>' : ""}</div>
          <div class="text-muted text-sm">${escape(m.name)} · <a href="${escape(mailtoHref(m.email))}">${escape(m.email)}</a>${m.user_id ? ` · user #${escape(m.user_id)}` : " · guest"}</div>
          ${m.email_mismatch ? `<div class="text-xs mt-1 admin-warning">This sender is signed in as a ShiftHub user, but the email above is not their account email. A reply goes to the address above — check it is really them before sending anything sensitive.</div>` : ""}
          </div>
        </div>
        <span class="text-xs text-muted">${escape(formatDateTime(m.created_at))}</span>
      </div>
      <p class="text-sm admin-contact-card__message">${escape(m.message)}</p>
      <div data-contact-reply-block>${contactReplyBlockHTML(m)}</div>
      <div class="admin-actions">
        ${m.is_read ? "" : `<button class="btn btn--ghost btn--sm" data-contact-read="${escape(m.id)}">${icons.check} Mark read</button>`}
        <button class="btn btn--ghost btn--sm" data-contact-reply-toggle="${escape(m.id)}">${m.reply_text ? "Reply again" : "Reply"}</button>
        <button class="btn btn--ghost btn--sm admin-btn-danger" data-contact-delete="${escape(m.id)}">Delete</button>
      </div>
      <div data-contact-reply-form="${escape(m.id)}" style="display:none" class="mt-4">
        <div class="field">
          <label>Reply to ${escape(m.email)} (sent by email)</label>
          <textarea class="textarea" rows="4" maxlength="2000" data-contact-reply-text
            placeholder="Write your reply…"></textarea>
          <div class="text-xs text-muted mt-1"><span data-contact-reply-count>0</span> / 2000 characters</div>
        </div>
        <div class="admin-actions admin-actions--flush">
          <button class="btn btn--primary btn--sm" data-contact-reply-send="${escape(m.id)}" data-contact-email="${escape(m.email)}" data-email-mismatch="${m.email_mismatch ? "1" : ""}">Send reply</button>
          <button class="btn btn--ghost btn--sm" data-contact-reply-cancel="${escape(m.id)}">Cancel</button>
        </div>
      </div>
    </div>`;
}

let contactState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
let contactFilter = "all"; // all | unread | read -> status param
let contactSearch = "";
let contactSubject = ""; // exact subject -> subject param
const CONTACT_SUBJECT_FILTERS = ["General", "Job problem", "Verification help",
  "Report a job/employer", "Report user", "Account suspension appeal", "Other"];

// Search/status/subject are server-side now; this only reconciles a
// card whose read-state changed in place (mark-read / reply) with an
// active unread/read filter.
function applyContactFilter(el) {
  el.querySelectorAll("[data-contact-card]").forEach(card => {
    const matches = contactFilter === "all"
      || card.dataset.contactReadState === contactFilter;
    card.style.display = matches ? "" : "none";
  });
}

// A card leaving the server-filtered list (deleted, or marked read
// under the unread filter) shifts every later row up one: pull the
// offset/total/shown back so Load more neither skips nor miscounts.
function contactRowLeftList(el) {
  contactState.offset = Math.max(0, contactState.offset - 1);
  if (contactState.total != null) contactState.total = Math.max(0, contactState.total - 1);
  contactState.shown = Math.max(0, contactState.shown - 1);
  const showing = el.querySelector("[data-showing]");
  if (showing) showing.innerHTML = showingHTML(contactState.shown, contactState.total, contactState.hasMore, "messages");
}
function bindContactCards(el) {
  const bind = (selector, handler) => el.querySelectorAll(selector).forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => handler(btn));
  });
  // Delete / mark-read update the card IN PLACE: other cards' reply
  // drafts and scroll position survive (no full list reload).
  bind("[data-contact-delete]", async (btn) => {
    if (btn.disabled) return;
    if (!confirm("Delete this message? This cannot be undone.")) return;
    btn.disabled = true;
    const cap = captureSession();
    try {
      await adminVM.deleteContactMessage(Number(btn.dataset.contactDelete));
      if (!isSessionCurrent(cap)) return;
      toast.success("Message deleted");
      loadStats();
      btn.closest("[data-contact-card]")?.remove();
      contactRowLeftList(el);
      if (!el.querySelector("[data-contact-card]") && !contactState.hasMore) {
        el.querySelector("[data-contact-list]").innerHTML =
          `<div class="empty admin-empty"><p>No contact messages yet.</p></div>`;
      }
    } catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); btn.disabled = false; }
  });
  bind("[data-contact-read]", async (btn) => {
    if (btn.disabled) return;
    btn.disabled = true;
    const cap = captureSession();
    try {
      await adminVM.markContactRead(Number(btn.dataset.contactRead));
      if (!isSessionCurrent(cap)) return;
      toast.success("Marked as read");
      loadStats();
      const card = btn.closest("[data-contact-card]");
      if (card) {
        card.style.borderLeft = "";
        card.dataset.contactReadState = "read";
        card.querySelector("[data-unread-badge]")?.remove();
        btn.remove();
        if (contactFilter === "unread") contactRowLeftList(el);
        applyContactFilter(el);
      }
    } catch (e) { if (isSessionCurrent(cap)) toast.error(e.message); btn.disabled = false; }
  });
  bind("[data-contact-reply-toggle]", (btn) => {
    const form = el.querySelector(`[data-contact-reply-form="${Number(btn.dataset.contactReplyToggle)}"]`);
    if (!form) return;
    const opening = form.style.display === "none";
    form.style.display = opening ? "" : "none";
    if (opening) form.querySelector("[data-contact-reply-text]")?.focus();
  });
  bind("[data-contact-reply-cancel]", (btn) => {
    const form = el.querySelector(`[data-contact-reply-form="${Number(btn.dataset.contactReplyCancel)}"]`);
    if (form) form.style.display = "none";
  });
  el.querySelectorAll("[data-contact-reply-text]").forEach(textarea => {
    if (textarea.dataset.bound === "1") return;
    textarea.dataset.bound = "1";
    textarea.addEventListener("input", () => {
      const count = textarea.closest("[data-contact-reply-form]")
        ?.querySelector("[data-contact-reply-count]");
      if (count) count.textContent = String(textarea.value.length);
    });
  });
  bind("[data-contact-reply-send]", async (btn) => {
    if (btn.disabled) return;
    const id = Number(btn.dataset.contactReplySend);
    const form = el.querySelector(`[data-contact-reply-form="${id}"]`);
    const textarea = form?.querySelector("[data-contact-reply-text]");
    const replyText = (textarea?.value || "").trim();
    if (!replyText) { toast.error("Write a reply first."); textarea?.focus(); return; }
    if (replyText.length > 2000) { toast.error("Reply is too long — maximum 2000 characters."); return; }
    if (btn.dataset.emailMismatch === "1"
        && !confirm(`Email differs from account\n\nThis reply will be emailed to ${btn.dataset.contactEmail || "the address on the message"}, which is not the sender's ShiftHub account email. Send anyway?`)) {
      return;
    }
    btn.disabled = true;
    const cap = captureSession();
    const original = btn.textContent;
    btn.textContent = "Sending…";
    try {
      const updated = await adminVM.replyContactMessage(id, replyText);
      if (!isSessionCurrent(cap)) return;
      toast.success("Reply sent by email.");
      loadStats();
      const card = el.querySelector(`[data-contact-card="${id}"]`);
      if (card && card.isConnected) {
        card.style.borderLeft = "";
        card.dataset.contactReadState = "read";
        card.querySelector("[data-unread-badge]")?.remove();
        card.querySelector("[data-contact-read]")?.remove();
        const block = card.querySelector("[data-contact-reply-block]");
        if (block) block.innerHTML = contactReplyBlockHTML(updated);
        const toggle = card.querySelector("[data-contact-reply-toggle]");
        if (toggle) toggle.textContent = "Reply again";
        if (form) form.style.display = "none";
        if (textarea) textarea.value = "";
        const count = form?.querySelector("[data-contact-reply-count]");
        if (count) count.textContent = "0";
        if (contactFilter === "unread") contactRowLeftList(el);
        applyContactFilter(el);
      }
    } catch (e) {
      if (isSessionCurrent(cap)) toast.error(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  });
}

async function loadContactMessages(append = false, keepControls = false) {
  const seq = append ? adminSeq : ++adminSeq;
  let el = document.getElementById("admin-content");
  if (!append && keepControls) {
    contactState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
  } else if (!append) {
    contactState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
    el = content(`
      <div class="admin-toolbar">
        <input class="input admin-search" data-contact-search placeholder="Search subject, name, email, message…"
          value="${escape(contactSearch)}" />
        <select class="select admin-select" data-contact-filter>
          <option value="all" ${contactFilter === "all" ? "selected" : ""}>All messages</option>
          <option value="unread" ${contactFilter === "unread" ? "selected" : ""}>Unread only</option>
          <option value="read" ${contactFilter === "read" ? "selected" : ""}>Read only</option>
        </select>
        <select class="select admin-select admin-select--wide" data-contact-subject>
          <option value="">All subjects</option>
          ${CONTACT_SUBJECT_FILTERS.map(sub =>
            `<option ${contactSubject === sub ? "selected" : ""}>${escape(sub)}</option>`).join("")}
        </select>
      </div>
      <div data-contact-list><p class="text-muted">Loading contact messages…</p></div>`);
    if (!el) return;
    const runContactSearch = debounce(() => loadContactMessages(false, true));
    el.querySelector("[data-contact-search]")?.addEventListener("input", (e) => {
      contactSearch = e.currentTarget.value;
      runContactSearch(); // q to the server (debounced)
    });
    el.querySelector("[data-contact-filter]")?.addEventListener("change", (e) => {
      contactFilter = e.currentTarget.value;
      loadContactMessages(false, true);
    });
    el.querySelector("[data-contact-subject]")?.addEventListener("change", (e) => {
      contactSubject = e.currentTarget.value;
      loadContactMessages(false, true);
    });
  }
  const list = el?.querySelector("[data-contact-list]");
  if (!list) return;
  try {
    const page = await adminVM.contactMessages(
      PAGE_SIZE, append ? contactState.offset : 0, contactSearch.trim(),
      contactFilter === "all" ? "" : contactFilter, contactSubject);
    if (seq !== adminSeq || !list.isConnected) return;
    const rows = page.rows;
    contactState.offset = (append ? contactState.offset : 0) + rows.length;
    contactState.hasMore = page.hasMore && rows.length > 0;
    contactState.total = page.total ?? contactState.total;
    contactState.shown += rows.length;
    if (!append && !rows.length) {
      list.innerHTML = `<div class="empty admin-empty"><p>${contactSearch.trim() || contactFilter !== "all" || contactSubject
        ? "No contact messages match your search/filter."
        : "No contact messages yet."}</p></div>`;
      return;
    }
    if (append) {
      list.querySelector("[data-admin-load-more-wrap]")?.remove();
      list.querySelector("[data-showing]")?.remove();
      list.insertAdjacentHTML("beforeend", rows.map(contactCardHTML).join(""));
    } else {
      list.innerHTML = rows.map(contactCardHTML).join("");
    }
    list.insertAdjacentHTML("beforeend",
      `<div data-showing>${showingHTML(contactState.shown, contactState.total, contactState.hasMore, "messages")}</div>`);
    bindContactCards(el);
    applyContactFilter(el);
    paintLoadMore(list, contactState, "Load more messages", () => loadContactMessages(true));
  } catch (e) {
    if (!append && seq === adminSeq) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
    else if (append) throw e;
  }
}

// ---------------------------------------------------------------- applications + audit
let applicationsState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
let auditState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
let applicationsSearch = "";
let auditSearch = "";
let auditAction = ""; // exact action -> server-side action param
const knownAuditActions = new Set(); // survives filtering so the dropdown keeps every choice

async function loadApplications(append = false, keepControls = false) {
  const seq = append ? adminSeq : ++adminSeq;
  let el = document.getElementById("admin-content");
  if (!append && keepControls) {
    applicationsState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
  } else if (!append) {
    applicationsState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
    el = content(`
      <div class="admin-toolbar"><input class="input admin-search" data-applications-search
        placeholder="Search job, student, employer…" value="${escape(applicationsSearch)}" /></div>
      <div data-applications-list><p class="text-muted">Loading applications…</p></div>`);
    if (!el) return;
    const runApplicationsSearch = debounce(() => loadApplications(false, true));
    el.querySelector("[data-applications-search]")?.addEventListener("input", (e) => {
      applicationsSearch = e.currentTarget.value;
      runApplicationsSearch(); // q to the server (debounced)
    });
  }
  const list = el?.querySelector("[data-applications-list]");
  if (!list) return;
  try {
    const page = await adminVM.applications(PAGE_SIZE, append ? applicationsState.offset : 0, applicationsSearch.trim());
    if (seq !== adminSeq || !list.isConnected) return;
    const rows = page.rows;
    applicationsState.offset = (append ? applicationsState.offset : 0) + rows.length;
    applicationsState.hasMore = page.hasMore && rows.length > 0;
    applicationsState.total = page.total ?? applicationsState.total;
    applicationsState.shown += rows.length;
    if (!append && !rows.length) {
      list.innerHTML = `<div class="empty admin-empty"><p>${applicationsSearch.trim()
        ? "No applications match your search." : "No applications yet."}</p></div>`;
      return;
    }
    const rowHTML = (a) => `<tr data-application-row>
        <td><b>${escape(a.job_title || `#${a.job_id}`)}</b></td>
        <td>${escape(a.student_name || "—")}</td>
        <td>${escape(a.employer_name || "—")}</td>
        <td>${escape(matchScoreLabel(a.match_score))}</td>
        <td><span class="badge admin-chip ${/reject|withdraw/i.test(a.status || "") ? "badge--rose" : /hire|accept|shortlist|interview/i.test(a.status || "") ? "badge--mint" : /pending|applied|review/i.test(a.status || "") ? "badge--amber" : "badge--slate"}">${escape(a.status)}</span></td>
        <td>${escape(formatDate(a.created_at))}</td></tr>`;
    if (append) {
      list.querySelector("[data-admin-load-more-wrap]")?.remove();
      list.querySelector("[data-showing]")?.remove();
      list.querySelector("tbody")?.insertAdjacentHTML("beforeend", rows.map(rowHTML).join(""));
    } else {
      list.innerHTML = `<div class="table-wrap admin-table-wrap"><table class="admin-table">
        <thead><tr><th>Job</th><th>Student</th><th>Employer</th><th>Match</th><th>Status</th><th>Date</th></tr></thead>
        <tbody>${rows.map(rowHTML).join("")}</tbody></table></div>`;
    }
    list.insertAdjacentHTML("beforeend",
      `<div data-showing>${showingHTML(applicationsState.shown, applicationsState.total, applicationsState.hasMore, "applications")}</div>`);
    paintLoadMore(list, applicationsState, "Load more applications", () => loadApplications(true));
  } catch (e) {
    if (!append && seq === adminSeq) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
    else if (append) throw e;
  }
}

async function loadAudit(append = false, keepControls = false) {
  const seq = append ? adminSeq : ++adminSeq;
  let el = document.getElementById("admin-content");
  if (!append && keepControls) {
    auditState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
  } else if (!append) {
    auditState = { offset: 0, hasMore: false, total: null, loadingMore: false, shown: 0 };
    el = content(`
      <div class="admin-toolbar">
        <input class="input admin-search" data-audit-search placeholder="Search admin, action, target, details…"
          value="${escape(auditSearch)}" />
        <select class="select admin-select admin-select--wide" data-audit-action-filter>
          <option value="">All actions</option>
          ${[...knownAuditActions].sort().map(a =>
            `<option ${a === auditAction ? "selected" : ""}>${escape(a)}</option>`).join("")}
        </select>
      </div>
      <div data-audit-list><p class="text-muted">Loading audit log…</p></div>`);
    if (!el) return;
    // Both search text (q) and the action dropdown (action) are
    // server-side, so filtering sees every page, not just loaded rows.
    const runAuditSearch = debounce(() => loadAudit(false, true));
    el.querySelector("[data-audit-search]")?.addEventListener("input", (e) => {
      auditSearch = e.currentTarget.value;
      runAuditSearch();
    });
    el.querySelector("[data-audit-action-filter]")?.addEventListener("change", (e) => {
      auditAction = e.currentTarget.value || "";
      loadAudit(false, true);
    });
  }
  const list = el?.querySelector("[data-audit-list]");
  if (!list) return;
  try {
    const page = await adminVM.auditLogs(PAGE_SIZE, append ? auditState.offset : 0, auditSearch.trim(), auditAction);
    if (seq !== adminSeq || !list.isConnected) return;
    const rows = page.rows;
    auditState.offset = (append ? auditState.offset : 0) + rows.length;
    auditState.hasMore = page.hasMore && rows.length > 0;
    auditState.total = page.total ?? auditState.total;
    auditState.shown += rows.length;
    if (!append && !rows.length) {
      list.innerHTML = `<div class="empty admin-empty"><p>${auditSearch.trim() || auditAction
        ? "No audit entries match your search/filter." : "No admin actions recorded yet."}</p></div>`;
      return;
    }
    const rowHTML = (r) => `<tr data-audit-row data-audit-action="${escape(r.action)}">
        <td>${escape(formatDateTime(r.created_at))}</td>
        <td>${escape(r.admin_name || `#${r.admin_id}`)}</td>
        <td><span class="badge badge--brand admin-chip">${escape(r.action)}</span></td>
        <td>${escape(r.target_type)} ${escape(r.target_id ?? "")}</td>
        <td>${escape(r.details)}</td></tr>`;
    if (append) {
      list.querySelector("[data-admin-load-more-wrap]")?.remove();
      list.querySelector("[data-showing]")?.remove();
      list.querySelector("tbody")?.insertAdjacentHTML("beforeend", rows.map(rowHTML).join(""));
    } else {
      list.innerHTML = `<div class="table-wrap admin-table-wrap"><table class="admin-table">
        <thead><tr><th>When</th><th>Admin</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
        <tbody>${rows.map(rowHTML).join("")}</tbody></table></div>`;
    }
    // Learn action names from loaded rows; the known set survives
    // server-side filtering, so every choice stays in the dropdown.
    rows.forEach(r => { if (r.action) knownAuditActions.add(r.action); });
    const actionSelect = el.querySelector("[data-audit-action-filter]");
    if (actionSelect) {
      actionSelect.innerHTML = `<option value="">All actions</option>`
        + [...knownAuditActions].sort()
          .map(a => `<option ${a === auditAction ? "selected" : ""}>${escape(a)}</option>`).join("");
      actionSelect.value = auditAction;
    }
    list.insertAdjacentHTML("beforeend",
      `<div data-showing>${showingHTML(auditState.shown, auditState.total, auditState.hasMore, "entries")}</div>`);
    paintLoadMore(list, auditState, "Load more entries", () => loadAudit(true));
  } catch (e) {
    if (!append && seq === adminSeq) list.innerHTML = `<p class="text-danger">${escape(e.message)}</p>`;
    else if (append) throw e;
  }
}

function escape(s) {
  return String(s ?? "").replace(/[&<>\"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
