import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { icons } from "../core/icons.js";
import { api } from "../core/api.js";
import { toast } from "../core/toast.js";
import { normalizePage, formatDateTime } from "../core/format.js";

export function renderNotificationBell(unreadCount) {
  if (!session.user) return "";
  return `
    <div style="position:relative;display:inline-block;margin-right:.5rem">
      <button class="btn btn--icon btn--ghost ap-notif-bell" id="notif-bell" aria-label="Notifications" style="position:relative">
        ${icons.bell}
        ${unreadCount > 0 ? `
          <span data-notif-badge style="position:absolute;top:-2px;right:-2px;background:linear-gradient(120deg,#f43f5e,#f97316);color:#fff;font-size:10px;font-weight:bold;padding:2px 5px;border-radius:10px;line-height:1;">
            ${unreadCount > 9 ? '9+' : unreadCount}
          </span>
        ` : ""}
      </button>
      
      <div id="notif-panel" class="hidden ap-notif-panel" style="position:absolute;top:100%;right:0;width:min(340px, calc(100vw - 2rem));max-width:calc(100vw - 2rem);z-index:1000;margin-top:.5rem">
        <div class="va-notif-head">
          <b>${icons.bell} Notifications</b>
          <span class="flex gap-2">
            <button class="text-xs" id="mark-read-btn">Mark all read</button>
            <button class="text-xs" id="clear-notifs-btn">Clear all</button>
          </span>
        </div>
        <div class="va-notif-filters">
          <button class="btn btn--soft btn--sm" data-notif-filter="all">All</button>
          <button class="btn btn--ghost btn--sm" data-notif-filter="unread">Unread</button>
        </div>
        <div id="notif-list" class="va-notif-list">
          <div class="va-notif-empty"><span class="va-notif-empty__disc" aria-hidden="true">${icons.bell}</span><span>Loading…</span></div>
        </div>
      </div>
    </div>
  `;
}

export function isNotificationPanelOpen() {
  const panel = document.getElementById("notif-panel");
  return !!panel && !panel.classList.contains("hidden");
}

// Polling while the panel is open: update only the badge, never re-render
// the bell (that would destroy the open panel and its loaded list).
export function updateNotificationBadge(unreadCount) {
  const bell = document.getElementById("notif-bell");
  if (!bell) return;
  let badge = bell.querySelector("[data-notif-badge]");
  if (unreadCount > 0) {
    if (!badge) {
      badge = document.createElement("span");
      badge.setAttribute("data-notif-badge", "");
      badge.style.cssText = "position:absolute;top:-2px;right:-2px;background:linear-gradient(120deg,#f43f5e,#f97316);color:#fff;font-size:10px;font-weight:bold;padding:2px 5px;border-radius:10px;line-height:1;";
      bell.appendChild(badge);
    }
    badge.textContent = unreadCount > 9 ? "9+" : String(unreadCount);
  } else if (badge) {
    badge.remove();
  }
}

let documentListenerBound = false;
let notifSeq = 0;
const NOTIF_PAGE = 20;
let notifState = { offset: 0, hasMore: false, filter: "all", loadingMore: false, seen: new Set(), newestId: null, oldestId: null };
// Per-user state must not survive logout / user switch.
export function clearNotificationState() {
  notifSeq++;
  notifState = { offset: 0, hasMore: false, filter: "all", loadingMore: false,
                 seen: new Set(), newestId: null, oldestId: null };
}

// v32: colorful type disc per notification type (real types from the
// backend; anything unknown falls back to the bell).
const NOTIF_TYPE_ICONS = {
  message: [icons.chat, "va-tone-1"],
  application: [icons.doc, "va-tone-0"],
  interview: [icons.calendar, "va-tone-3"],
  job: [icons.briefcase, "va-tone-2"],
  job_alert: [icons.briefcase, "va-tone-2"],
  job_removed: [icons.ban, "va-tone-5"],
  saved_deadline: [icons.clock, "va-tone-2"],
  verification: [icons.shield, "va-tone-1"],
  account: [icons.users, "va-tone-4"],
  account_deleted: [icons.users, "va-tone-5"],
  status: [icons.check, "va-tone-1"],
  admin: [icons.bell, "va-tone-3"],
};
function notifItemHTML(n) {
  const [icon, tone] = NOTIF_TYPE_ICONS[n.type] || [icons.bell, "va-tone-0"];
  return `
    <div class="ap-notif-item${n.is_read ? "" : " va-notif--unread"}" data-notif-id="${escape(n.id)}" data-app-id="${escape(n.application_id || '')}" data-type="${escape(n.type || 'info')}" data-is-read="${escape(!!n.is_read)}">
      <span class="va-notif-disc ${tone}" aria-hidden="true">${icon}</span>
      <div class="va-notif-body">
        <div class="va-notif-title">${escape(n.title)}</div>
        <div class="va-notif-content">${escape(n.content)}</div>
        <span class="va-notif-time">${escape(formatDateTime(n.created_at))}</span>
      </div>
      <button data-notif-delete="${escape(n.id)}" title="Delete notification" class="ap-notif-delete" aria-label="Delete notification">${icons.x}</button>
    </div>`;
}
const notifEmptyHTML = (text) =>
  `<div class="va-notif-empty"><span class="va-notif-empty__disc" aria-hidden="true">${icons.bell}</span><span>${escape(text)}</span></div>`;

async function fetchNotifs(offset) {
  const filterParam = notifState.filter === "unread" ? "&filter=unread" : "";
  const { data, headers } = await api.getWithHeaders(
    `/api/notifications?limit=${NOTIF_PAGE}&offset=${offset}${filterParam}`);
  const page = normalizePage(data, { keys: ["notifications"], limit: NOTIF_PAGE, offset });
  let rows = page.rows;
  if (notifState.filter === "unread") rows = rows.filter(n => !n.is_read);
  // Totals live in headers (list shape is kept for compatibility).
  const hasMoreHeader = headers?.get?.("x-has-more");
  const hasMore = hasMoreHeader != null
    ? hasMoreHeader === "true" : page.hasMore;
  return { rows, rawCount: page.rows.length, hasMore };
}

export function bindNotificationEvents() {
  const bell = document.getElementById("notif-bell");
  const panel = document.getElementById("notif-panel");
  const list = document.getElementById("notif-list");
  const markReadBtn = document.getElementById("mark-read-btn");
  const clearBtn = document.getElementById("clear-notifs-btn");
  if (!bell || !panel) return;

  const paintFilterButtons = () => {
    panel.querySelectorAll("[data-notif-filter]").forEach(b => {
      const active = b.dataset.notifFilter === notifState.filter;
      b.className = `btn ${active ? "btn--soft" : "btn--ghost"} btn--sm`;
    });
  };
  const paintMoreButton = () => {
    list.querySelector("[data-notif-more-wrap]")?.remove();
    if (!notifState.hasMore) return;
    list.insertAdjacentHTML("beforeend",
      `<div class="text-center" style="padding:.5rem" data-notif-more-wrap>
         <button class="btn btn--ghost btn--sm" data-notif-more>Load more</button></div>`);
    list.querySelector("[data-notif-more]")?.addEventListener("click", loadMore);
  };
  const bindItems = (rootEl) => {
    rootEl.querySelectorAll("[data-notif-delete]").forEach(btn => {
      if (btn.dataset.bound === "1") return;
      btn.dataset.bound = "1";
      btn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (btn.disabled) return;
        btn.disabled = true;
        const cap = captureSession();
        try {
          await api.del(`/api/notifications/${Number(btn.dataset.notifDelete)}`);
          if (!isSessionCurrent(cap)) return;
          // Server list shifted up one: pull the offset back so the
          // next page doesn't skip a notification.
          notifState.offset = Math.max(0, notifState.offset - 1);
          btn.closest("[data-notif-id]")?.remove();
          window.dispatchEvent(new CustomEvent("refresh-notifications"));
          if (!list.querySelector("[data-notif-id]") && !notifState.hasMore) {
            list.innerHTML = notifEmptyHTML("No notifications yet.");
          }
        } catch { btn.disabled = false; }
      });
    });
    rootEl.querySelectorAll("[data-notif-id]").forEach(el => {
      if (el.dataset.bound === "1") return;
      el.dataset.bound = "1";
      el.addEventListener("click", async () => {
        if (el.dataset.handling === "1") return;
        el.dataset.handling = "1";
        el.style.pointerEvents = "none";
        const notifId = Number(el.dataset.notifId);
        const appId = el.dataset.appId;
        const type = el.dataset.type;
        const isRead = el.dataset.isRead === "true";
        if (!isRead) {
          try {
            await api.patch(`/api/notifications/${notifId}/read`);
            window.dispatchEvent(new CustomEvent("refresh-notifications"));
          } catch {}
        }
        panel.classList.add("hidden");
        const target = session.user?.role === "admin"
          ? `#/admin`
          : (type === "message" && appId)
            ? `#/dashboard?chat=${appId}`
            : `#/dashboard`;
        if (window.location.hash === target) {
          window.dispatchEvent(new Event("hashchange"));
        } else {
          window.location.hash = target;
        }
      });
    });
  };
  async function loadFirst(seq, cap) {
    list.innerHTML = notifEmptyHTML("Loading…");
    try {
      const { rows, rawCount, hasMore } = await fetchNotifs(0);
      if (seq !== notifSeq || panel.classList.contains("hidden") || !isSessionCurrent(cap)) return;
      notifState.offset = rawCount;
      notifState.hasMore = hasMore;
      notifState.seen = new Set(rows.map(n => String(n.id)));
      const ids = rows.map(n => Number(n.id)).filter(Number.isFinite);
      notifState.newestId = ids.length ? Math.max(...ids) : null;
      notifState.oldestId = ids.length ? Math.min(...ids) : null;
      list.innerHTML = rows.length ? rows.map(notifItemHTML).join("")
        : notifEmptyHTML(notifState.filter === "unread" ? "No unread notifications." : "No notifications yet.");
      bindItems(list);
      paintMoreButton();
    } catch (err) {
      if (seq === notifSeq && !panel.classList.contains("hidden")) {
        list.innerHTML = notifEmptyHTML("Failed to load.");
      }
    }
  }
  async function loadMore(e) {
    const btn = e.currentTarget;
    if (btn.disabled || notifState.loadingMore) return;
    const seq = notifSeq;
    const cap = captureSession();
    notifState.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    try {
      // Backend contract is limit/offset (+ X-Has-More): page by
      // offset and dedupe by id, so a notification arriving at the
      // top meanwhile repeats at most one row instead of skipping.
      const { rows, rawCount, hasMore } = await fetchNotifs(notifState.offset);
      const fresh = rows.filter(n => !notifState.seen.has(String(n.id)));
      notifState.offset += rawCount;
      if (seq !== notifSeq || panel.classList.contains("hidden") || !isSessionCurrent(cap)) return;
      fresh.forEach(n => notifState.seen.add(String(n.id)));
      const freshIds = fresh.map(n => Number(n.id)).filter(Number.isFinite);
      if (freshIds.length) notifState.oldestId = Math.min(notifState.oldestId ?? Infinity, ...freshIds);
      // Backend ignoring offset returns the same first page: stop then.
      notifState.hasMore = hasMore && fresh.length > 0;
      btn.closest("[data-notif-more-wrap]")?.remove();
      if (fresh.length) {
        list.insertAdjacentHTML("beforeend", fresh.map(notifItemHTML).join(""));
        bindItems(list);
      }
      paintMoreButton();
    } catch {
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more"; }
    } finally { notifState.loadingMore = false; }
  }

  panel.querySelectorAll("[data-notif-filter]").forEach(b => {
    if (b.dataset.bound === "1") return;
    b.dataset.bound = "1";
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      if (notifState.filter === b.dataset.notifFilter) return;
      notifState.filter = b.dataset.notifFilter;
      paintFilterButtons();
      loadFirst(++notifSeq, captureSession());
    });
  });
  paintFilterButtons();

  bell.addEventListener("click", async (e) => {
    e.stopPropagation();
    const isHidden = panel.classList.contains("hidden");
    panel.classList.toggle("hidden");
    const seq = ++notifSeq;
    if (isHidden) {
      panel.style.right = "0px";
      const rect = panel.getBoundingClientRect();
      if (rect.left < 8) panel.style.right = `${Math.round(rect.left - 8)}px`;
      const rect2 = panel.getBoundingClientRect();
      if (rect2.right > window.innerWidth - 8) {
        panel.style.right = `${Math.round(parseFloat(panel.style.right || 0) + (rect2.right - (window.innerWidth - 8)))}px`;
      }
      loadFirst(seq, captureSession());
    }
  });

  markReadBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (markReadBtn.disabled) return;
    markReadBtn.disabled = true;
    const cap = captureSession();
    try {
      await api.post("/api/notifications/read");
      if (!isSessionCurrent(cap)) return;
      window.dispatchEvent(new CustomEvent("refresh-notifications"));
      panel.classList.add("hidden");
    } catch {} finally { markReadBtn.disabled = false; }
  });

  clearBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (clearBtn.disabled) return;
    // The backend clear-all deletes ALL of the user's notifications
    // (no cutoff parameter) — say so plainly, including any that
    // arrived while the panel was open.
    if (!confirm("Clear all notifications, including any that just arrived? This cannot be undone.")) return;
    const cap = captureSession();
    clearBtn.disabled = true;
    try {
      try { await api.del("/api/notifications"); }
      catch (err) {
        if (err.status !== 404 && err.status !== 405) throw err;
        await api.post("/api/notifications/clear-all", {});
      }
      if (!isSessionCurrent(cap)) return;
      notifState = { offset: 0, hasMore: false, filter: notifState.filter,
                     loadingMore: false, seen: new Set(), newestId: null, oldestId: null };
      window.dispatchEvent(new CustomEvent("refresh-notifications"));
      toast.success("Notifications cleared.");
      loadFirst(++notifSeq, cap);
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not clear notifications.");
    } finally { clearBtn.disabled = false; }
  });

  if (!documentListenerBound) {
    documentListenerBound = true;
    document.addEventListener("click", (e) => {
      const currentPanel = document.getElementById("notif-panel");
      if (currentPanel && !currentPanel.contains(e.target) && !e.target.closest('#notif-bell')) {
        currentPanel.classList.add("hidden");
      }
    });
  }
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}