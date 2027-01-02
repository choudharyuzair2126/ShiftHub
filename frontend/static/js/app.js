import { Router } from "./core/router.js";
import { api } from "./core/api.js";
import { session, captureSession, isSessionCurrent } from "./core/store.js";
import { EVENTS, on } from "./core/events.js";
import { accountStatusRedirect, SUSPENDED_ALLOWED_PATHS } from "./core/format.js";
import { toast } from "./core/toast.js";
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
let lastRenderedPath = null; // route of last painted page, for scroll handling
let lastRenderedKey = null;  // path+query of last painted page (scroll memory key)
if ("scrollRestoration" in history) history.scrollRestoration = "manual";

// Per-route scroll memory: list pages the user returns to (jobs
// discovery, dashboard, messages, admin) reopen where they left
// them — e.g. View job from far down the list, back, and the list
// is at the same place. Detail/home/info/auth always open at top.
const SCROLL_MEMORY_PATHS = new Set(["/jobs", "/dashboard", "/messages", "/admin"]);
const scrollMemory = new Map(); // key (path+query) -> scrollY
let scrollSaveQueued = false;
let scrollRestoreCancel = null; // cancels an in-flight restore (user input / new nav)

function currentScrollKey() {
  const hash = window.location.hash.replace(/^#/, "") || "/";
  const [path, qs = ""] = hash.split("?");
  return { path, key: qs ? `${path}?${qs}` : path };
}

function saveScrollPosition() {
  // Only save when the painted page is the one in the URL: during a
  // navigation the hash has already changed but the old page (and
  // its scroll position) is still on screen.
  if (!lastRenderedKey || currentScrollKey().key !== lastRenderedKey) return;
  if (!SCROLL_MEMORY_PATHS.has(lastRenderedPath)) return;
  scrollMemory.set(lastRenderedKey, window.scrollY);
}

// Filter changes rewrite #/jobs?… via replaceState (no hashchange):
// the painted page is now under a new scroll-memory key.
window.addEventListener("sh-jobs-query-changed", () => {
  if (lastRenderedPath === "/jobs") lastRenderedKey = currentScrollKey().key;
});
window.addEventListener("scroll", () => {
  if (scrollSaveQueued || scrollRestoreCancel) return; // not while restoring
  scrollSaveQueued = true;
  requestAnimationFrame(() => { scrollSaveQueued = false; saveScrollPosition(); });
}, { passive: true });

// Restore a remembered position once the page is tall enough.
// Dashboard/jobs content paints async, so retry for a few seconds;
// any manual scroll input cancels so we never fight the user.
function restoreScrollPosition(key, target, seq) {
  if (scrollRestoreCancel) scrollRestoreCancel();
  if (!target) { window.scrollTo(0, 0); return; }
  let done = false;
  const timers = [];
  const onKey = (e) => {
    if (["ArrowDown","ArrowUp","PageDown","PageUp","Home","End"," "].includes(e.key)) cleanup();
  };
  const cleanup = () => {
    done = true;
    timers.forEach(clearTimeout);
    window.removeEventListener("wheel", cleanup);
    window.removeEventListener("touchstart", cleanup);
    window.removeEventListener("keydown", onKey);
    if (scrollRestoreCancel === cleanup) scrollRestoreCancel = null;
  };
  scrollRestoreCancel = cleanup;
  window.addEventListener("wheel", cleanup, { passive: true });
  window.addEventListener("touchstart", cleanup, { passive: true });
  window.addEventListener("keydown", onKey);
  const attempt = (final) => {
    if (done) return;
    if (seq !== renderSeq || currentScrollKey().key !== key) { cleanup(); return; }
    const maxScroll = Math.max(0,
      document.documentElement.scrollHeight - window.innerHeight);
    if (maxScroll >= target || final) {
      window.scrollTo(0, Math.min(target, maxScroll));
      cleanup(); // reached, or final clamped attempt: stop listening
    }
  };
  requestAnimationFrame(() => attempt(false));
  for (const ms of [50, 150, 300, 600, 1000, 1600, 2400]) {
    timers.push(setTimeout(() => attempt(ms === 2400), ms));
  }
}

const isAdmin = () => session.user?.role === "admin";
const isSuspended = () => !!session.user?.is_suspended;
// Limited-access mode: suspended users may only open these pages.
// /confirm-email-change is public by token (signed-out or suspended
// sessions included), so it must pass the suspended guard too.
const SUSPENDED_PATHS = SUSPENDED_ALLOWED_PATHS;
// Admin only uses the Admin Panel: Jobs/Dashboard bounce there.
const adminBlockedPath = (path) => isAdmin() && (path === "/dashboard" || path === "/jobs" || path.startsWith("/jobs/") || path.startsWith("/employers/") || path === "/messages");

const PUBLIC_ROUTES = ["/", "/login", "/register", "/forgot", "/reset", "/verify", "/verify-pending", "/about", "/contact", "/privacy", "/confirm-email-change"];
const isPublicPath = (path) => PUBLIC_ROUTES.includes(path) || path === "/jobs" || path.startsWith("/jobs/") || path.startsWith("/employers/");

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
      if (router.current().path !== "/verify") return ""; // user moved on
      if (isSuspended()) window.location.hash = "#/suspended";
      else if (session.user && session.user.is_verified) window.location.hash = isAdmin() ? "#/admin" : "#/dashboard";
      else window.location.hash = "#/login";
    } catch (e) {
      if (router.current().path !== "/verify") return "";
      toast.error(e.message); window.location.hash = "#/login";
    }
    return `<div class="container section"><p>Verifying…</p></div>`;
  },
};

Object.entries(routes).forEach(([p, h]) => router.on(p, h));

function refreshChat() {
  const mount = document.getElementById("chat-widget-root");
  if (!mount) return;
  // Re-render replaces the input node: remember focus so typing flow
  // (send -> reply -> type again) never needs a re-click.
  const restoreFocus = document.activeElement?.matches?.("[data-chat-input]")
    && mount.contains(document.activeElement);
  mount.innerHTML = renderChatWidget();
  bindChatWidget(mount, { restoreFocus });
}
setChatRefresh(refreshChat);

let pollInFlight = false;
async function pollNotifications() {
  if (pollInFlight || document.hidden || !session.user || isSuspended() || session.user.is_deactivated) return;
  pollInFlight = true;
  const cap = captureSession();
  try {
    const data = await api.get("/api/notifications/unread-count");
    if (!isSessionCurrent(cap)) return;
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
  } catch {} finally { pollInFlight = false; }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && notifPollInterval) pollNotifications(); // catch up at once
});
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
  try { sessionStorage.removeItem("sh_contact_prefill"); } catch {} // report draft is per-user
  scrollMemory.clear();    // remembered positions belong to previous session
  if (scrollRestoreCancel) scrollRestoreCancel();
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
  let html;
  try { ({ html } = await router.resolve()); } catch { return; }
  if (seq !== renderSeq || router.current().path !== path || !isSessionCurrent(cap)) return;
  const root = document.getElementById("view-root");
  if (!root) return;
  // Capture scroll only now, just before the swap: capturing before
  // the await would yank the user back to where they were when the
  // refresh started if they scrolled while it loaded.
  const scrollY = window.scrollY;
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

function navHTML() {
  const u = session.user;
  const isActive = (path) => window.location.hash.replace(/^#/, "").startsWith(path) ? "is-active" : "";
  const current = (path) => isActive(path) ? ' aria-current="page"' : "";
  return `
  <button type="button" class="skip-link" data-skip-link>Skip to content</button>
  <header class="nav">
    <div class="container nav__inner">
      <a href="${isSuspended() ? "#/suspended" : "#/"}" class="brand"><span class="brand__mark">S</span> ShiftHub</a>
      <nav class="nav__links" aria-label="Primary">
        ${isSuspended() ? `<a class="nav__link ${isActive("/suspended")}"${current("/suspended")} href="#/suspended">Account status</a>` : u?.is_deactivated ? `<a class="nav__link ${isActive("/deactivated")}"${current("/deactivated")} href="#/deactivated">Reactivate account</a>` : u && u.role === "admin" ? `<a class="nav__link ${isActive("/admin")}"${current("/admin")} href="#/admin">Admin Panel</a>` : `
        <a class="nav__link ${isActive("/jobs")}"${current("/jobs")} href="#/jobs">Jobs</a>
        ${u ? `<a class="nav__link ${isActive("/dashboard")}"${current("/dashboard")} href="#/dashboard">Dashboard</a>
        <a class="nav__link ${isActive("/messages")}"${current("/messages")} href="#/messages">Messages</a>` : ""}`}
      </nav>
      <div class="nav__spacer"></div>
      <div class="nav__actions">
        <button type="button" class="btn btn--icon btn--ghost" data-theme-toggle title="Toggle theme" aria-label="Toggle dark mode" aria-pressed="false">🌙</button>
        
        <div id="notif-bell-root">${isSuspended() || u?.is_deactivated ? "" : renderNotificationBell(unreadNotifCount)}</div>

        ${u ? `
          <div class="flex items-center gap-2">
            <a href="${isSuspended() ? "#/suspended" : u.is_deactivated ? "#/deactivated" : u.role === "admin" ? "#/admin" : "#/dashboard"}"
               class="flex items-center gap-2" style="color:inherit;text-decoration:none" title="${escape(u.full_name)}">
              ${avatarHtml(u, { size: 32 })}
              <span class="text-sm text-soft" style="display:inline">${escape(u.full_name)}</span>
            </a>
            <button class="btn btn--ghost btn--sm" data-logout>Sign out</button>
          </div>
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
  <footer class="footer">
    <div class="container footer__grid">
      <div><div class="brand mb-2"><span class="brand__mark">S</span> ShiftHub</div><p class="text-sm" style="max-width:280px">City-based part-time jobs for students, powered by AI.</p></div>
      <div><div class="footer__title">Product</div><ul class="footer__list">${productLinks}</ul></div>
      <div><div class="footer__title">Company</div><ul class="footer__list"><li><a href="#/about">About</a></li><li><a href="#/contact">Contact</a></li><li><a href="#/privacy">Privacy Policy</a></li></ul></div>
      <div><div class="footer__title">Get in touch</div><ul class="footer__list"><li><a href="#/contact">Contact Us form</a></li><li><span class="text-sm text-muted">Sahiwal, Pakistan</span></li></ul></div>
    </div>
    <div class="container footer__bottom"><span>© ${new Date().getFullYear()} ShiftHub. All rights reserved.</span><span>Built with ♥ for students.</span></div>
  </footer>`;
}

function escape(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c])); }

async function render() {
  const seq = ++renderSeq;
  const { path } = router.current();
  const { key } = currentScrollKey();
  // Leaving a remembered page: capture its final position under the
  // OLD key (hash already changed, old page still on screen). The
  // scroll listener keeps this updated too; this catches the last bit.
  if (lastRenderedKey && key !== lastRenderedKey
      && SCROLL_MEMORY_PATHS.has(lastRenderedPath)) {
    scrollMemory.set(lastRenderedKey, window.scrollY);
  }
  if (scrollRestoreCancel) scrollRestoreCancel(); // new nav supersedes restore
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
      <div class="empty__icon">⚠️</div><h3>Something went wrong</h3>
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
      // Same query: keep scroll where the user is. Changed query
      // (new filter set via hash): back to the top of the results.
      if (key !== lastRenderedKey) {
        currentResults.scrollIntoView({ block: "start" });
      }
      lastRenderedPath = path;
      lastRenderedKey = key;
      bindJobs();
      if (session.user) startNotificationPolling(); else stopNotificationPolling();
      return;
    }
  }

  app.innerHTML = `
    ${navHTML()}
    <main id="view-root" tabindex="-1">${html}</main>
    ${footerHTML()}
    <div id="chat-widget-root">${isSuspended() || session.user?.is_deactivated ? "" : renderChatWidget()}</div>
  `;

  // New page opens at the top — except remembered list pages
  // (jobs/dashboard/messages/admin), which reopen where the user
  // left them. Without the top rule the browser keeps the previous
  // page's scroll position, so e.g. View job from far down the
  // jobs list landed mid-page on Similar jobs. Same-route
  // re-renders (fake hashchange after a dashboard action, live
  // refresh) keep the user's place untouched.
  if (key !== lastRenderedKey) {
    const remembered = SCROLL_MEMORY_PATHS.has(path)
      ? scrollMemory.get(key) : undefined;
    if (remembered) restoreScrollPosition(key, remembered, seq);
    else window.scrollTo(0, 0);
  }
  const navigated = lastRenderedKey !== null && key !== lastRenderedKey;
  lastRenderedPath = path;
  lastRenderedKey = key;
  // SPA navigation: move focus to the new page for keyboard/SR users
  // (preventScroll so scroll-memory restore above still wins).
  if (navigated && !document.querySelector("#modal-root .modal-backdrop")) {
    document.getElementById("view-root")?.focus({ preventScroll: true });
  }

  document.querySelectorAll("[data-theme-toggle]").forEach(btn => {
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    btn.textContent = dark ? "☀️" : "🌙";
    btn.setAttribute("aria-pressed", String(dark));
    btn.addEventListener("click", toggleTheme);
  });
  document.querySelector("[data-retry-render]")?.addEventListener("click", () => render());

  document.querySelectorAll("[data-logout]").forEach(b => b.addEventListener("click", handleLogout)); // nav + verify-pending buttons

  const chatMount = document.getElementById("chat-widget-root");
  if (chatMount && !isSuspended() && !session.user?.is_deactivated) bindChatWidget(chatMount);

  if (!isSuspended() && !session.user?.is_deactivated) bindNotificationEvents();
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
  // Register: employer role reveals the company-name field.
  document.querySelectorAll("[data-role-select]").forEach(sel => {
    if (sel.dataset.bound === "1") return;
    sel.dataset.bound = "1";
    const sync = () => {
      const field = document.getElementById("company-name-field");
      if (field) field.style.display = sel.value === "employer" ? "grid" : "none";
    };
    sel.addEventListener("change", sync);
    sync();
  });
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
  try { localStorage.setItem("sh_theme", next); } catch {}
  document.querySelectorAll("[data-theme-toggle]").forEach(b => {
    b.textContent = next === "dark" ? "☀️" : "🌙";
    b.setAttribute("aria-pressed", String(next === "dark"));
  });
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
    app.innerHTML = `
      ${navHTML()}
      <main id="view-root" tabindex="-1"></main>
      ${footerHTML()}
      <div id="chat-widget-root">${renderChatWidget()}</div>
    `;
    document.querySelectorAll("[data-theme-toggle]").forEach(btn => {
      const dark = document.documentElement.getAttribute("data-theme") === "dark";
    btn.textContent = dark ? "☀️" : "🌙";
    btn.setAttribute("aria-pressed", String(dark));
      btn.addEventListener("click", toggleTheme);
    });
    document.querySelectorAll("[data-logout]").forEach(b => b.addEventListener("click", handleLogout)); // nav + verify-pending buttons
    
    const chatMount = document.getElementById("chat-widget-root");
    if (chatMount) bindChatWidget(chatMount);
    
    bindNotificationEvents();
    try { await jobsView(); } catch (err) {
      if (bootSeq === renderSeq && !navDuringBoot) {
      const root = document.getElementById("view-root");
      if (root) { root.innerHTML = `<div class="container section"><div class="empty"><div class="empty__icon">⚠️</div><h3>Could not load jobs</h3><p>${escape(err.message || "Please try again.")}</p><button class="btn btn--primary mt-4" data-reload>Try again</button></div></div>`;
      root.querySelector("[data-reload]")?.addEventListener("click", () => location.reload());
      }
      }
    }
    if (!navDuringBoot) {
      lastRenderedPath = "/jobs";
      lastRenderedKey = currentScrollKey().key;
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

document.addEventListener("click", (e) => {
  if (e.target.closest?.("[data-skip-link]")) {
    document.getElementById("view-root")?.focus();
  }
});
// Cross-tab session/theme sync: signing out (or in as someone else)
// in another tab must not leave this tab showing the old user with
// the new token. Reloading re-boots with the stored session.
window.addEventListener("storage", (e) => {
  if (e.key === "sh_token" && (e.newValue || "") !== (session.token || "")) {
    location.reload();
  } else if (e.key === "sh_theme") {
    const next = e.newValue === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", next);
    document.querySelectorAll("[data-theme-toggle]").forEach(b => {
      b.textContent = next === "dark" ? "☀️" : "🌙";
      b.setAttribute("aria-pressed", String(next === "dark"));
    });
  }
});
// Avatar images: a failed load removes the <img>, revealing initials
// (delegated; replaces the old inline onerror so CSP can forbid it).
document.addEventListener("error", (e) => {
  const el = e.target;
  if (el && el.tagName === "IMG" && el.closest(".avatar")) el.remove();
}, true);

boot();