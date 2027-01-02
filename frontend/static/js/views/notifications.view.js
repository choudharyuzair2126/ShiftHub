import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { api } from "../core/api.js";
import { toast } from "../core/toast.js";
import { normalizePage, formatDateTime } from "../core/format.js";

export function renderNotificationBell(unreadCount) {
  if (!session.user) return "";
  return `
    <div style="position:relative;display:inline-block;margin-right:.5rem">
      <button type="button" class="btn btn--icon btn--ghost" id="notif-bell" style="position:relative"
              aria-label="Notifications${unreadCount > 0 ? `, ${unreadCount} unread` : ""}"
              aria-haspopup="true" aria-expanded="false" aria-controls="notif-panel">
        🔔
        ${unreadCount > 0 ? `
          <span data-notif-badge style="position:absolute;top:-2px;right:-2px;background:var(--c-danger);color:#fff;font-size:10px;font-weight:bold;padding:2px 5px;border-radius:10px;line-height:1;">
            ${unreadCount > 9 ? '9+' : unreadCount}
          </span>
        ` : ""}
      </button>
      
      <div id="notif-panel" class="hidden" role="region" aria-label="Notifications" style="position:absolute;top:100%;right:0;width:min(320px, calc(100vw - 2rem));max-width:calc(100vw - 2rem);background:var(--c-surface);border:1px solid var(--c-border);border-radius:var(--radius-lg);box-shadow:var(--shadow-lg);z-index:1000;margin-top:.5rem;overflow:hidden">
        <div style="padding:.75rem 1rem;border-bottom:1px solid var(--c-border);display:flex;justify-content:space-between;align-items:center;background:var(--c-bg-soft)">
          <b style="font-size:.9rem;color:var(--c-text)">Notifications</b>
          <span class="flex gap-2">
            <button class="text-xs text-muted" id="mark-read-btn" style="background:none;border:none;cursor:pointer;text-decoration:underline">Mark all read</button>
            <button class="text-xs text-muted" id="clear-notifs-btn" style="background:none;border:none;cursor:pointer;text-decoration:underline">Clear all</button>
          </span>
        </div>
        <div class="flex gap-2" style="padding:.5rem .5rem 0">
          <button class="btn btn--soft btn--sm" data-notif-filter="all" aria-pressed="true">All</button>
          <button class="btn btn--ghost btn--sm" data-notif-filter="unread" aria-pressed="false">Unread</button>
        </div>
        <div id="notif-list" style="max-height:300px;overflow-y:auto;padding:.5rem">
          <div class="text-center text-muted text-sm" style="padding:1rem">Loading…</div>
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
      badge.style.cssText = "position:absolute;top:-2px;right:-2px;background:var(--c-danger);color:#fff;font-size:10px;font-weight:bold;padding:2px 5px;border-radius:10px;line-height:1;";
      bell.appendChild(badge);
    }
    badge.textContent = unreadCount > 9 ? "9+" : String(unreadCount);
    bell.setAttribute("aria-label", `Notifications, ${unreadCount} unread`);
  } else if (badge) {
    bell.setAttribute("aria-label", "Notifications");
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

function notifItemHTML(n) {
  return `
    <div data-notif-id="${escape(n.id)}" data-app-id="${escape(n.application_id || '')}" data-type="${escape(n.type || 'info')}" data-is-read="${escape(!!n.is_read)}"
         style="padding:.75rem;border-bottom:1px solid var(--c-border);font-size:.85rem;background:${n.is_read ? 'transparent' : 'rgba(99, 102, 241, 0.15)'}; border-radius:6px; margin-bottom:4px; cursor:pointer;">
      <div style="display:flex;justify-content:space-between;gap:.5rem">
        <button type="button" data-notif-open style="background:none;border:none;cursor:pointer;padding:0;text-align:left;font-weight:600;color:var(--c-text)">${escape(n.title)}</button>
        <button type="button" data-notif-delete="${escape(n.id)}" title="Delete notification" aria-label="Delete notification" style="background:none;border:none;cursor:pointer;color:var(--c-text-muted);font-size:.85rem;line-height:1">✕</button>
      </div>
      <div style="color:var(--c-text-soft);margin-top:.2rem">${escape(n.content)}</div>
      <div style="font-size:.7rem;color:var(--c-text-muted);margin-top:.35rem">${escape(formatDateTime(n.created_at))}</div>
    </div>`;
}

async function fetchNotifs(offset, filter = notifState.filter) {
  const filterParam = filter === "unread" ? "&filter=unread" : "";
  const { data, headers } = await api.getWithHeaders(
    `/api/notifications?limit=${NOTIF_PAGE}&offset=${offset}${filterParam}`);
  const page = normalizePage(data, { keys: ["notifications"], limit: NOTIF_PAGE, offset });
  let rows = page.rows;
  if (filter === "unread") rows = rows.filter(n => !n.is_read);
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
      b.setAttribute("aria-pressed", String(active));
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
            list.innerHTML = `<div class="text-center text-muted text-sm" style="padding:1rem">No notifications yet.</div>`;
          }
        } catch (err) {
          btn.disabled = false;
          if (isSessionCurrent(cap)) toast.error(err.message || "Could not delete that notification.");
        }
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
        const cap = captureSession();
        if (!isRead) {
          try {
            await api.patch(`/api/notifications/${notifId}/read`);
            if (!isSessionCurrent(cap)) return;
            window.dispatchEvent(new CustomEvent("refresh-notifications"));
          } catch {}
        }
        if (!isSessionCurrent(cap)) return; // logged out / switched meanwhile
        panel.classList.add("hidden");
        bell.setAttribute("aria-expanded", "false");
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
    list.innerHTML = `<div class="text-center text-muted text-sm" style="padding:1rem">Loading…</div>`;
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
        : `<div class="text-center text-muted text-sm" style="padding:1rem">${notifState.filter === "unread" ? "No unread notifications." : "No notifications yet."}</div>`;
      bindItems(list);
      paintMoreButton();
    } catch (err) {
      if (seq === notifSeq && !panel.classList.contains("hidden") && isSessionCurrent(cap)) {
        list.innerHTML = `<div class="text-center text-danger text-sm" style="padding:1rem">Failed to load.</div>`;
      }
    }
  }
  async function loadMore(e) {
    const btn = e.currentTarget;
    if (btn.disabled || notifState.loadingMore) return;
    const seq = notifSeq;
    const cap = captureSession();
    const stateAtStart = notifState;
    notifState.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    try {
      // Backend contract is limit/offset (+ X-Has-More): page by
      // offset and dedupe by id, so a notification arriving at the
      // top meanwhile repeats at most one row instead of skipping.
      const { rows, rawCount, hasMore } = await fetchNotifs(stateAtStart.offset, stateAtStart.filter);
      if (seq !== notifSeq || panel.classList.contains("hidden") || !isSessionCurrent(cap)
          || notifState !== stateAtStart) return;
      const fresh = rows.filter(n => !notifState.seen.has(String(n.id)));
      notifState.offset += rawCount;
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
    } finally { if (notifState === stateAtStart) notifState.loadingMore = false; }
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

  if (bell.dataset.bound !== "1") { bell.dataset.bound = "1"; bell.addEventListener("click", async (e) => {
    e.stopPropagation();
    const isHidden = panel.classList.contains("hidden");
    panel.classList.toggle("hidden");
    bell.setAttribute("aria-expanded", String(isHidden));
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
  }); }

  if (markReadBtn && markReadBtn.dataset.bound !== "1") { markReadBtn.dataset.bound = "1";
  markReadBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (markReadBtn.disabled) return;
    markReadBtn.disabled = true;
    const cap = captureSession();
    try {
      await api.post("/api/notifications/read");
      if (!isSessionCurrent(cap)) return;
      window.dispatchEvent(new CustomEvent("refresh-notifications"));
      panel.classList.add("hidden");
      bell.setAttribute("aria-expanded", "false");
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not mark notifications as read.");
    } finally { markReadBtn.disabled = false; }
  }); }

  if (clearBtn && clearBtn.dataset.bound !== "1") { clearBtn.dataset.bound = "1";
  clearBtn.addEventListener("click", async (e) => {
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
  }); }

  if (!documentListenerBound) {
    documentListenerBound = true;
    document.addEventListener("click", (e) => {
      const currentPanel = document.getElementById("notif-panel");
      if (currentPanel && !currentPanel.contains(e.target) && !e.target.closest('#notif-bell')) {
        currentPanel.classList.add("hidden");
        document.getElementById("notif-bell")?.setAttribute("aria-expanded", "false");
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const currentPanel = document.getElementById("notif-panel");
      if (currentPanel && !currentPanel.classList.contains("hidden")
          && !document.querySelector("#modal-root .modal-backdrop")) {
        currentPanel.classList.add("hidden");
        const bellEl = document.getElementById("notif-bell");
        bellEl?.setAttribute("aria-expanded", "false");
        bellEl?.focus();
      }
    });
  }
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}