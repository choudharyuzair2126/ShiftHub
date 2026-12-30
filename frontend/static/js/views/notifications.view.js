import { session } from "../core/store.js";
import { api } from "../core/api.js";

export function renderNotificationBell(unreadCount) {
  if (!session.user) return "";
  return `
    <div style="position:relative;display:inline-block;margin-right:.5rem">
      <button class="btn btn--icon btn--ghost" id="notif-bell" style="position:relative">
        🔔
        ${unreadCount > 0 ? `
          <span data-notif-badge style="position:absolute;top:-2px;right:-2px;background:var(--c-danger);color:#fff;font-size:10px;font-weight:bold;padding:2px 5px;border-radius:10px;line-height:1;">
            ${unreadCount > 9 ? '9+' : unreadCount}
          </span>
        ` : ""}
      </button>
      
      <div id="notif-panel" class="hidden" style="position:absolute;top:100%;right:0;width:min(320px, calc(100vw - 2rem));max-width:calc(100vw - 2rem);background:var(--c-surface);border:1px solid var(--c-border);border-radius:var(--radius-lg);box-shadow:var(--shadow-lg);z-index:1000;margin-top:.5rem;overflow:hidden">
        <div style="padding:.75rem 1rem;border-bottom:1px solid var(--c-border);display:flex;justify-content:space-between;align-items:center;background:var(--c-bg-soft)">
          <b style="font-size:.9rem;color:var(--c-text)">Notifications</b>
          <button class="text-xs text-muted" id="mark-read-btn" style="background:none;border:none;cursor:pointer;text-decoration:underline">Mark all read</button>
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
  } else if (badge) {
    badge.remove();
  }
}

let documentListenerBound = false;
let notifSeq = 0;
export function bindNotificationEvents() {
  const bell = document.getElementById("notif-bell");
  const panel = document.getElementById("notif-panel");
  const list = document.getElementById("notif-list");
  const markReadBtn = document.getElementById("mark-read-btn");

  if (!bell || !panel) return;

  bell.addEventListener("click", async (e) => {
    e.stopPropagation();
    const isHidden = panel.classList.contains("hidden");
    
    panel.classList.toggle("hidden");
    const seq = ++notifSeq; // stale fetch must not repaint a reopened panel

    if (isHidden) {
      list.innerHTML = `<div class="text-center text-muted text-sm" style="padding:1rem">Loading…</div>`;
      // Keep the panel inside the viewport on small phones (bell is not at
      // the right edge because Sign out sits beside it).
      panel.style.right = "0px";
      const rect = panel.getBoundingClientRect();
      if (rect.left < 8) panel.style.right = `${Math.round(rect.left - 8)}px`;
      const rect2 = panel.getBoundingClientRect();
      if (rect2.right > window.innerWidth - 8) {
        panel.style.right = `${Math.round(parseFloat(panel.style.right || 0) + (rect2.right - (window.innerWidth - 8)))}px`;
      }
      try {
        const notifs = await api.get("/api/notifications");
        if (seq !== notifSeq || panel.classList.contains("hidden")) return;
        if (notifs.length === 0) {
          list.innerHTML = `<div class="text-center text-muted text-sm" style="padding:1rem">No notifications yet.</div>`;
        } else {
          list.innerHTML = notifs.map(n => `
            <div data-notif-id="${escape(n.id)}" data-app-id="${escape(n.application_id || '')}" data-type="${escape(n.type || 'info')}" data-is-read="${escape(n.is_read)}" 
                 style="padding:.75rem;border-bottom:1px solid var(--c-border);font-size:.85rem;background:${n.is_read ? 'transparent' : 'rgba(99, 102, 241, 0.15)'}; border-radius:6px; margin-bottom:4px; cursor:pointer;">
              <div style="display:flex;justify-content:space-between;gap:.5rem">
                <div style="font-weight:600;color:var(--c-text)">${escape(n.title)}</div>
                <button data-notif-delete="${escape(n.id)}" title="Delete notification" style="background:none;border:none;cursor:pointer;color:var(--c-text-muted);font-size:.85rem;line-height:1">✕</button>
              </div>
              <div style="color:var(--c-text-soft);margin-top:.2rem">${escape(n.content)}</div>
              <div style="font-size:.7rem;color:var(--c-text-muted);margin-top:.35rem">${new Date(n.created_at).toLocaleString()}</div>
            </div>
          `).join("");

          list.querySelectorAll("[data-notif-delete]").forEach(btn => {
            btn.addEventListener("click", async (e) => {
              e.stopPropagation();
              if (btn.disabled) return;
              btn.disabled = true;
              try {
                await api.del(`/api/notifications/${Number(btn.dataset.notifDelete)}`);
                btn.closest("[data-notif-id]")?.remove();
                window.dispatchEvent(new CustomEvent("refresh-notifications"));
                if (!list.querySelector("[data-notif-id]")) {
                  list.innerHTML = `<div class="text-center text-muted text-sm" style="padding:1rem">No notifications yet.</div>`;
                }
              } catch { btn.disabled = false; }
            });
          });
          list.querySelectorAll("[data-notif-id]").forEach(el => {
            el.addEventListener("click", async () => {
              if (el.dataset.handling === "1") return; // double-click: one mark-read, one navigation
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
                } catch {} // mark-read failure must not block navigation
              }

              panel.classList.add("hidden");

              const target = session.user?.role === "admin"
                ? `#/admin`
                : (type === "message" && appId)
                  ? `#/dashboard?chat=${appId}`
                  : `#/dashboard`;
              if (window.location.hash === target) {
                // Already there: setting the same hash fires no hashchange,
                // so force a re-render instead of doing nothing.
                window.dispatchEvent(new Event("hashchange"));
              } else {
                window.location.hash = target;
              }
            });
          });
        }
      } catch (err) {
        if (seq === notifSeq && !panel.classList.contains("hidden")) {
          list.innerHTML = `<div class="text-center text-danger text-sm" style="padding:1rem">Failed to load.</div>`;
        }
      }
    }
  });

  markReadBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (markReadBtn.disabled) return;
    markReadBtn.disabled = true;
    try {
      await api.post("/api/notifications/read");
      window.dispatchEvent(new CustomEvent("refresh-notifications"));
      panel.classList.add("hidden");
    } catch {} finally { markReadBtn.disabled = false; }
  });

  if (!documentListenerBound) { // bind once for the whole session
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