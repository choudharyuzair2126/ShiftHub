import { Router } from "./core/router.js";
import { api } from "./core/api.js";
import { session, captureSession, isSessionCurrent } from "./core/store.js";
import { EVENTS, on } from "./core/events.js";
import { accountStatusRedirect, SUSPENDED_ALLOWED_PATHS } from "./core/format.js";
import { toast } from "./core/toast.js";
import { icons } from "./core/icons.js";
import { authVM } from "./viewmodels/auth.vm.js";
import { setChatRefresh, chatVM } from "./viewmodels/chat.vm.js";

import { homeView } from "./views/home.view.js";
import { loginView, registerView, forgotView, resetView, verifyPendingView } from "./views/auth.view.js";
import { jobsView, bindJobs, clearJobsState } from "./views/jobs.view.js";
import { jobDetailView } from "./views/job-detail.view.js";
import { employerProfileView } from "./views/employer-profile.view.js";
import { avatarHtml } from "./views/avatar.view.js";
import { studentDashboardView } from "./views/student-dashboard.view.js";
import { employerDashboardView, clearApplicantsCache } from "./views/employer-dashboard.view.js";
import { renderChatWidget, bindChatWidget } from "./views/chat-widget.view.js";
import { renderNotificationBell, bindNotificationEvents, isNotificationPanelOpen, updateNotificationBadge, clearNotificationState } from "./views/notifications.view.js";
import { adminDashboardView, clearAdminState } from "./views/admin.view.js";
import { clearVerificationState } from "./views/verification.view.js";
import { installModalGuards } from "./core/modal.js";
import { aboutView, privacyView, contactView, bindContact } from "./views/info.view.js";
import { suspendedView, bindSuspended } from "./views/suspended.view.js";
import { confirmEmailChangeView, deactivatedView, bindDeactivated } from "./views/account-sections.view.js";
import { conversationsView, clearConversationsState } from "./views/conversations.view.js";
import { closeChatModal } from "./views/chat-modal.view.js";

const router = new Router();
let unreadNotifCount = 0;
let notifPollInterval = null;
let renderSeq = 0;

const isAdmin = () => session.user?.role === "admin";
const isSuspended = () => !!session.user?.is_suspended;
// Limited-access mode: suspended users may only open these pages.
// /confirm-email-change is public by token (signed-out or suspended
// sessions included), so it must pass the suspended guard too.
const SUSPENDED_PATHS = SUSPENDED_ALLOWED_PATHS;
// Admin only uses the Admin Panel: Jobs/Dashboard bounce there.
const adminBlockedPath = (path) => isAdmin() && (path === "/dashboard" || path === "/jobs" || path.startsWith("/jobs/") || path.startsWith("/employers/") || path === "/messages");

const PUBLIC_ROUTES = ["/", "/login", "/register", "/forgot", "/reset", "/verify", "/verify-pending", "/about", "/contact", "/privacy", "/confirm-email-change"];
const isPublicPath = (path) => PUBLIC_ROUTES.includes(path) || path.startsWith("/jobs") || path.startsWith("/employers/");

const routes = {
  "/": homeView,
  "/login": loginView,
  "/register": registerView,
  "/forgot": forgotView,
  "/reset": resetView,
  "/verify-pending": verifyPendingView,
  "/confirm-email-change": confirmEmailChangeView,
  "/about": aboutView,
  "/contact": contactView,
  "/privacy": privacyView,
  "/suspended": suspendedView,
  "/deactivated": deactivatedView,
  "/messages": async () => {
    if (!session.user) { window.location.hash = "#/login"; return ""; }
    if (isAdmin()) { window.location.hash = "#/admin"; return ""; }
    return conversationsView();
  },
  "/jobs": jobsView,
  "/jobs/:id": jobDetailView,
  "/employers/:id": employerProfileView,
  "/dashboard": async (ctx) => {
    if (!session.user) { window.location.hash = "#/login"; return ""; }
    if (session.user.role === "admin") { window.location.hash = "#/admin"; return ""; }
    // PASS ctx TO DASHBOARD VIEWS
    return session.user.role === "employer"
      ? await employerDashboardView(ctx)
      : await studentDashboardView(ctx);
  },
  "/admin": async (ctx) => {
    if (!session.user) { window.location.hash = "#/login"; return ""; }
    return await adminDashboardView(ctx);
  },
  "/verify": async (ctx) => {
    try {
      await authVM.verify(ctx.params.token);
      if (isSuspended()) window.location.hash = "#/suspended";
      else if (session.user && session.user.is_verified) window.location.hash = isAdmin() ? "#/admin" : "#/dashboard";
      else window.location.hash = "#/login";
    } catch (e) { toast.error(e.message); window.location.hash = "#/login"; }
    return `<div class="container section"><p class="sh-status-line">Verifying your account…</p></div>`;
  },
};

Object.entries(routes).forEach(([p, h]) => router.on(p, h));

function refreshChat() {
  const mount = document.getElementById("chat-widget-root");
  if (!mount) return;
  mount.innerHTML = renderChatWidget();
  bindChatWidget(mount);
}
setChatRefresh(refreshChat);

async function pollNotifications() {
  if (!session.user || isSuspended() || session.user.is_deactivated) return;
  const pollUserId = session.user.id;
  try {
    const data = await api.get("/api/notifications/unread-count");
    if (!session.user || Number(session.user.id) !== Number(pollUserId)) return;
    const unread = Number(data?.unread_count ?? 0);

    if (unread !== unreadNotifCount) {
      unreadNotifCount = unread;
      if (isNotificationPanelOpen()) {
        updateNotificationBadge(unreadNotifCount); // panel stays open, list intact
      } else {
        const bellMount = document.getElementById("notif-bell-root");
        if (bellMount) {
          bellMount.innerHTML = renderNotificationBell(unreadNotifCount);
          bindNotificationEvents();
        }
      }
    }
  } catch {}
}

function startNotificationPolling() {
  if (!session.user || isSuspended() || session.user.is_deactivated || notifPollInterval) return;
  pollNotifications();
  notifPollInterval = setInterval(pollNotifications, 10000);
}
function stopNotificationPolling() {
  if (notifPollInterval) { clearInterval(notifPollInterval); notifPollInterval = null; }
  unreadNotifCount = 0;
}
function closeModalRoot() {
  closeChatModal(); // stops chat polling + clears modal-root
  const root = document.getElementById("modal-root");
  if (root) root.innerHTML = "";
}
function clearPerUserState() {
  stopNotificationPolling(); // unread count belongs to previous session; login restarts polling
  closeModalRoot();
  clearApplicantsCache();
  clearAdminState();       // admin tab/filters/search + verification thumbnails
  clearJobsState();        // jobs filters/results
  clearVerificationState();
  clearConversationsState();
  clearNotificationState(); // panel list/filter/seen ids are per-user
  chatVM.reset();          // AI chat history/draft
}
window.addEventListener("sh-session-expired", () => { stopNotificationPolling(); clearPerUserState(); });
// Login/register while signed in as someone else, logout, identity change:
// previous user's chat and module state must not leak into the new session.
window.addEventListener("sh-session-changed", clearPerUserState);
window.addEventListener("sh-session-cleared-on-auth-page", () => { clearPerUserState(); render(); });
installModalGuards(); // Escape-to-close + body scroll lock for all modals

// Live refresh after an AI-assistant action (job posted / applied):
// re-fetch and repaint ONLY the page body so the new pending job /
// application appears behind the still-open chat — no manual refresh,
// no scroll jump, modal/chat DOM untouched. Form pages (contact etc.)
// are excluded so a draft is never wiped.
const LIVE_REFRESH_PATHS = (path) =>
  path === "/" || path === "/dashboard" || path === "/messages"
  || path === "/jobs" || path.startsWith("/jobs/") || path.startsWith("/employers/");
async function refreshCurrentView() {
  const { path } = router.current();
  if (!LIVE_REFRESH_PATHS(path) || !session.user) return;
  const cap = captureSession();
  const seq = ++renderSeq; // invalidate any slower in-flight render
  const scrollY = window.scrollY;
  let html;
  try { ({ html } = await router.resolve()); } catch { return; }
  if (seq !== renderSeq || router.current().path !== path || !isSessionCurrent(cap)) return;
  const root = document.getElementById("view-root");
  if (!root) return;
  if (path === "/jobs") {
    // Keep the filter form node (typing/focus); swap results only,
    // same as render() does for the jobs page.
    const fresh = new DOMParser().parseFromString(html, "text/html")
      .getElementById("jobs-results");
    const current = document.getElementById("jobs-results");
    if (fresh && current) { current.innerHTML = fresh.innerHTML; bindJobs(); }
    else { root.innerHTML = html; bindJobs(); }
  } else {
    root.innerHTML = html; // dashboard/home/detail/inbox bind via their own setTimeout
  }
  window.scrollTo(0, scrollY);
}
for (const name of [EVENTS.jobPosted, EVENTS.applicationCreated]) {
  on(name, () => {
    refreshCurrentView();
    window.dispatchEvent(new CustomEvent("refresh-notifications"));
  });
}

window.addEventListener("refresh-notifications", () => {
  unreadNotifCount = -1;
  pollNotifications();
});

/* ------------------------------------------------------------------ */
/* App shell: editorial masthead + footer.                             */
/* Structure only — every link target and role state below is the     */
/* same set the guards enforce: suspended/deactivated accounts see a  */
/* single status link, admin sees only the Admin Panel, everyone else */
/* sees Jobs (+ Dashboard/Messages when signed in).                   */
/* ------------------------------------------------------------------ */

function escape(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c])); }

// Where the brand / account chip points for the current session.
function homeHref() {
  const u = session.user;
  if (isSuspended()) return "#/suspended";
  if (u?.is_deactivated) return "#/deactivated";
  if (u?.role === "admin") return "#/admin";
  return "#/";
}
function accountHref() {
  const u = session.user;
  if (isSuspended()) return "#/suspended";
  if (u?.is_deactivated) return "#/deactivated";
  if (u?.role === "admin") return "#/admin";
  return "#/dashboard";
}

function brandHTML() {
  return `<a href="${homeHref()}" class="sh-brand" aria-label="ShiftHub home">
      <span class="sh-brand__mark" aria-hidden="true">S</span>
      <span class="sh-brand__word">Shift<span class="sh-brand__accent">Hub</span></span>
    </a>`;
}

function navLinksHTML() {
  const u = session.user;
  const current = window.location.hash.replace(/^#/, "");
  const link = (path, label) => {
    const active = current.startsWith(path);
    return `<a class="sh-nav__link${active ? " is-active" : ""}" href="#${path}"${active ? ' aria-current="page"' : ""}>${label}</a>`;
  };
  if (isSuspended()) return link("/suspended", "Account status");
  if (u?.is_deactivated) return link("/deactivated", "Reactivate account");
  if (u?.role === "admin") return link("/admin", "Admin Panel");
  return link("/jobs", "Jobs")
    + (u ? link("/dashboard", "Dashboard") + link("/messages", "Messages") : "");
}

function navHTML() {
  const u = session.user;
  const restricted = isSuspended() || u?.is_deactivated;
  return `
  <a class="sh-skip" href="#" data-skip-content>Skip to content</a>
  <header class="sh-nav">
    <div class="container sh-nav__inner">
      ${brandHTML()}
      <nav class="sh-nav__links" aria-label="Primary">${navLinksHTML()}</nav>
      <div class="sh-nav__actions">
        <button class="btn btn--icon btn--ghost sh-nav__theme" data-theme-toggle title="Toggle theme" aria-label="Toggle theme"></button>
        <div id="notif-bell-root" class="sh-nav__bell">${restricted ? "" : renderNotificationBell(unreadNotifCount)}</div>
        ${u ? `
          <a href="${accountHref()}" class="sh-nav__user" title="${escape(u.full_name)}">
            ${avatarHtml(u, { size: 32 })}
            <span class="sh-nav__user-name">${escape(u.full_name)}</span>
          </a>
          <button class="btn btn--ghost btn--sm" data-logout>Sign out</button>
        ` : `
          <a href="#/login" class="btn btn--ghost btn--sm">Sign in</a>
          <a href="#/register" class="btn btn--primary btn--sm">Get started</a>
        `}
      </div>
    </div>
  </header>`;
}

function footerHTML() {
  const u = session.user;
  const productLinks = isSuspended()
    ? `<li><a href="#/suspended">Account status</a></li>`
    : u?.is_deactivated
    ? `<li><a href="#/deactivated">Reactivate account</a></li>`
    : isAdmin()
    ? `<li><a href="#/admin">Admin Panel</a></li>`
    : u?.role === "employer"
      ? `<li><a href="#/jobs">Browse jobs</a></li><li><a href="#/dashboard">Post a job</a></li><li><a href="#/dashboard">Dashboard</a></li><li><a href="#/messages">Messages</a></li>`
      : u
        ? `<li><a href="#/jobs">Browse jobs</a></li><li><a href="#/dashboard">Dashboard</a></li><li><a href="#/messages">Messages</a></li>`
        : `<li><a href="#/jobs">Browse jobs</a></li><li><a href="#/register">Post a job</a></li>`; // guest: no Dashboard
  return `
  <footer class="sh-footer">
    <div class="container sh-footer__grid">
      <div class="sh-footer__brand">
        ${brandHTML()}
        <p>Part-time jobs for students, posted by local businesses and checked by our team before they go live.</p>
      </div>
      <nav class="sh-footer__col" aria-label="Product">
        <h2 class="sh-footer__title">Product</h2>
        <ul class="sh-footer__list">${productLinks}</ul>
      </nav>
      <nav class="sh-footer__col" aria-label="Company">
        <h2 class="sh-footer__title">Company</h2>
        <ul class="sh-footer__list">
          <li><a href="#/about">About</a></li>
          <li><a href="#/contact">Contact</a></li>
          <li><a href="#/privacy">Privacy Policy</a></li>
        </ul>
      </nav>
      <div class="sh-footer__col">
        <h2 class="sh-footer__title">Get in touch</h2>
        <ul class="sh-footer__list">
          <li><a href="#/contact">Contact Us form</a></li>
          <li><span class="sh-footer__loc">Sahiwal, Pakistan</span></li>
        </ul>
      </div>
    </div>
    <div class="container sh-footer__bottom">
      <span>© ${new Date().getFullYear()} ShiftHub. All rights reserved.</span>
      <span>For students and local employers.</span>
    </div>
  </footer>`;
}

// One shell for every route: masthead, page body, footer, AI chat mount.
// Suspended/deactivated sessions get no bell and no chat widget.
function shellHTML(html, path) {
  const restricted = isSuspended() || session.user?.is_deactivated;
  return `
    ${navHTML()}
    <main id="view-root" class="sh-main" data-route="${escape(path || "")}" tabindex="-1">${html}</main>
    ${footerHTML()}
    <div id="chat-widget-root">${restricted ? "" : renderChatWidget()}</div>
  `;
}

// Bind the shell chrome that exists on every page. Callers decide
// whether chat/notifications are live for this session state.
function bindShell({ chat = true, notifications = true } = {}) {
  // Hash router owns the URL, so the skip link focuses <main> directly
  // instead of pointing at a fragment.
  document.querySelector("[data-skip-content]")?.addEventListener("click", (e) => {
    e.preventDefault();
    document.getElementById("view-root")?.focus();
  });
  document.querySelectorAll("[data-theme-toggle]").forEach(btn => {
    btn.innerHTML = document.documentElement.getAttribute("data-theme") === "dark" ? icons.sun : icons.moon;
    btn.addEventListener("click", toggleTheme);
  });
  document.querySelectorAll("[data-logout]").forEach(b => b.addEventListener("click", handleLogout)); // nav + verify-pending buttons
  const chatMount = document.getElementById("chat-widget-root");
  if (chat && chatMount) bindChatWidget(chatMount);
  if (notifications) bindNotificationEvents();
}

async function render() {
  const seq = ++renderSeq;
  const { path } = router.current();
  closeModalRoot();

  // One guard, one precedence: suspended beats deactivated, so a
  // both-flags account stays on /suspended instead of bouncing
  // /suspended -> /deactivated -> /suspended forever.
  const statusRedirect = accountStatusRedirect({
    isSuspended: isSuspended(),
    isDeactivated: !!session.user?.is_deactivated, path });
  if (statusRedirect) { window.location.hash = statusRedirect; return; }
  if (!isSuspended() && !session.user?.is_deactivated
      && (path === "/suspended" || path === "/deactivated")) {
    window.location.hash = session.user
      ? (isAdmin() ? "#/admin" : "#/dashboard") : "#/login";
    return;
  }

  if (adminBlockedPath(path)) { window.location.hash = "#/admin"; return; }

  if (session.user && !session.user.is_verified && !isSuspended() && !isPublicPath(path) && path !== "/verify-pending") {
    window.location.hash = "#/verify-pending";
    return;
  }

  const app = document.getElementById("app");
  // Jobs page already painted: keep its filter form node (typing/focus)
  // and swap only the results region after resolve.
  const existingJobsForm = path === "/jobs" ? document.querySelector("[data-filter-form]") : null;
  const existingSessionUserId = session.user?.id ?? null;
  let html;
  try {
    ({ html } = await router.resolve());
  } catch (err) {
    if (seq !== renderSeq) return; // a newer navigation already won
    html = `<div class="container section"><div class="empty">
      <div class="empty__icon">${icons.alert}</div><h3>Something went wrong</h3>
      <p>${escape(err.message || "Could not load this page. The server may be waking up — please try again.")}</p>
      <button class="btn btn--primary mt-4" data-retry-render>Try again</button>
    </div></div>`;
  }
  if (seq !== renderSeq) return; // stale async render must not overwrite newer page

  if (existingJobsForm && existingJobsForm.isConnected
      && (session.user?.id ?? null) === existingSessionUserId
      && document.getElementById("jobs-results")) {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const freshResults = parsed.getElementById("jobs-results");
    const currentResults = document.getElementById("jobs-results");
    if (freshResults && currentResults) {
      currentResults.innerHTML = freshResults.innerHTML;
      bindJobs();
      if (session.user) startNotificationPolling(); else stopNotificationPolling();
      return;
    }
  }

  app.innerHTML = shellHTML(html, path);

  const restricted = isSuspended() || session.user?.is_deactivated;
  bindShell({ chat: !restricted, notifications: !restricted });
  document.querySelector("[data-retry-render]")?.addEventListener("click", () => render());
  bindForms();
  bindResendVerification();
  if (path === "/jobs") bindJobs();
  if (path === "/contact") bindContact();
  if (path === "/suspended") bindSuspended();
  if (path === "/deactivated") bindDeactivated();
  document.querySelector("[data-confirm-retry]")?.addEventListener("click", (e) => {
    e.currentTarget.disabled = true;
    window.dispatchEvent(new Event("hashchange")); // re-render: failure was not cached
  });
  if (session.user) startNotificationPolling(); else stopNotificationPolling();
}

function handleLogout() {
  clearPerUserState(); // applicant PII / chat / admin+jobs state must not survive logout
  stopNotificationPolling();
  authVM.logout();
  if (window.location.hash === "#/" || window.location.hash === "") render();
  else window.location.hash = "#/"; // hashchange renders
}

function bindForms() {
  const loadingText = { login: "Logging in…", register: "Creating account…", forgot: "Sending…", reset: "Resetting…" };
  document.querySelectorAll("[data-form]").forEach(form => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (form.dataset.submitting === "1") return; // double-click / double Enter
      form.dataset.submitting = "1";
      const btn = form.querySelector('button[type="submit"]');
      const originalText = btn?.textContent;
      if (btn) { btn.disabled = true; btn.textContent = loadingText[form.dataset.form] || "Please wait…"; }
      const fd = new FormData(form);
      const data = Object.fromEntries(fd);
      if (form.dataset.form === "register") {
        data.city = (data.city || "").trim();
        if (!data.city) {
          toast.error("Please enter your city.");
          form.dataset.submitting = "";
          if (btn) { btn.disabled = false; btn.textContent = originalText; }
          form.querySelector('[name="city"]')?.focus();
          return;
        }
      }
      try {
        if (form.dataset.form === "login") {
          const u = await authVM.login({ email: data.email, password: data.password });
          startNotificationPolling();
          window.location.hash = u.is_suspended ? "#/suspended" : u.is_deactivated ? "#/deactivated" : u.role === "admin" ? "#/admin" : (u.is_verified ? "#/dashboard" : "#/verify-pending");
        } else if (form.dataset.form === "register") {
          const u = await authVM.register(data);
          startNotificationPolling();
          window.location.hash = u.is_suspended ? "#/suspended" : u.is_deactivated ? "#/deactivated" : u.role === "admin" ? "#/admin" : (u.is_verified ? "#/dashboard" : "#/verify-pending");
        } else if (form.dataset.form === "forgot") {
          await authVM.forgot(data.email); window.location.hash = "#/login";
        } else if (form.dataset.form === "reset") {
          const token = new URLSearchParams(window.location.hash.split("?")[1] || "").get("token");
          await authVM.reset(token, data.new_password); window.location.hash = "#/login";
        }
        // success: stay disabled, page is navigating away
      } catch (err) {
        if (form.dataset.form === "login" && err.code === "deactivated") {
          // Backend refused the login itself: offer credential-based
          // reactivation right here.
          if (confirm("Your account is deactivated. Reactivate it and sign in?")) {
            try {
              const u = await authVM.reactivate({ email: data.email, password: data.password });
              toast.success("Welcome back — your account is active again.");
              startNotificationPolling();
              window.location.hash = u?.role === "admin" ? "#/admin" : "#/dashboard";
              return;
            } catch (e2) { toast.error(e2.message || "Could not reactivate your account."); }
          }
        } else {
          toast.error(err.message);
        }
        form.dataset.submitting = "";
        if (btn) { btn.disabled = false; btn.textContent = originalText; }
      }
    });
  });
}

function bindResendVerification() {
  const btn = document.querySelector("[data-resend-verify]");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    btn.disabled = true; const original = btn.textContent; btn.textContent = "Sending…";
    try { await authVM.resendVerification(); } catch (e) { toast.error(e.message); }
    finally { btn.disabled = false; btn.textContent = original; }
  });
}

function toggleTheme() {
  const root = document.documentElement;
  const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
  root.setAttribute("data-theme", next);
  localStorage.setItem("sh_theme", next);
  document.querySelectorAll("[data-theme-toggle]").forEach(b => b.innerHTML = next === "dark" ? icons.sun : icons.moon);
}

let booting = true;
let navDuringBoot = false;
window.addEventListener("hashchange", () => {
  if (booting) { navDuringBoot = true; return; } // handled once boot finishes
  closeModalRoot();
  render();
});

async function boot() {
  await authVM.loadMe(); // clears the token itself only on 401/403

  const { path } = router.current();
  const bootSeq = ++renderSeq;

  if (path === "/jobs" && !isAdmin() && !isSuspended() && !session.user?.is_deactivated) {
    const app = document.getElementById("app");
    app.innerHTML = shellHTML("", path);
    bindShell();
    try { await jobsView(); } catch (err) {
      if (bootSeq === renderSeq && !navDuringBoot) {
      const root = document.getElementById("view-root");
      if (root) root.innerHTML = `<div class="container section"><div class="empty"><div class="empty__icon">${icons.alert}</div><h3>Could not load jobs</h3><p>${escape(err.message || "Please try again.")}</p><button class="btn btn--primary mt-4" onclick="location.reload()">Try again</button></div></div>`;
      }
    }
    if (bootSeq === renderSeq && !navDuringBoot) bindJobs();
  } else {
    await render();
  }

  if (session.user) startNotificationPolling();

  booting = false;
  if (navDuringBoot) { // user navigated while booting: show where they went
    navDuringBoot = false;
    closeModalRoot();
    await render();
  }

  const loader = document.getElementById("app-loading");
  if (loader) { loader.classList.add("is-hidden"); setTimeout(() => loader.remove(), 400); }
}

boot();
