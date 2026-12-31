import { api } from "../core/api.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { currentModalEl, isModalCurrent } from "../core/modal.js";
import { normalizePage, formatTime } from "../core/format.js";

// Application chat. The backend may return a bare list or
// {messages, has_more, total}; the first page is the LATEST messages
// and "Load older" pages backwards with before_id (offset fallback).
// Polling merges by id, so new messages always appear exactly once.

let pollInterval = null;
let chatGeneration = 0; // bumped on open/close so stale async work dies
let fetchSeq = 0; // overlapping polls: only the newest response may render
let state = null; // {appId, messages:[], hasMoreOlder, loadingOlder, otherUserId, blocked, lastSig}

function stopPolling() {
  if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
}
function isChatActive(gen, appId) {
  const modal = document.querySelector("[data-chat-app-id]");
  return gen === chatGeneration && modal && Number(modal.dataset.chatAppId) === Number(appId)
    && document.getElementById("chat-messages");
}

export async function openChatModal(appId, otherPersonName = null, jobTitle = null, otherUserId = null) {
  stopPolling();
  const gen = ++chatGeneration;
  const cap = captureSession();
  state = {
    appId: Number(appId), messages: [], hasMoreOlder: false,
    loadingOlder: false, otherUserId: otherUserId ? Number(otherUserId) : null,
    blocked: false, lastSig: "", lastReadThroughId: 0, cap,
  };
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,560px);height:min(600px, 90vh);display:flex;align-items:center;justify-content:center;background:var(--c-surface)">
        <div class="text-muted">Loading chat…</div>
      </div>
    </div>`;
  const loadingEl = currentModalEl();
  root.querySelector(".modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeChatModal();
  });

  // Always learn the other party's id (block/report) when unknown.
  if (!otherPersonName || !jobTitle || !state.otherUserId) {
    try {
      const appData = await api.get(`/api/applications/${encodeURIComponent(appId)}`);
      const isMeStudent = session.user?.role === "student";
      otherPersonName = otherPersonName || (isMeStudent ? (appData.company_name || appData.employer_name) : appData.student_name);
      jobTitle = jobTitle || appData.job_title;
      state.otherUserId = state.otherUserId
        || Number(isMeStudent ? (appData.employer_id ?? appData.job_employer_id) : appData.student_id) || null;
      if (appData.is_blocked || appData.blocked) state.blocked = true;
    } catch (e) {
      otherPersonName = otherPersonName || "Chat";
      jobTitle = jobTitle || "Job Application";
    }
    if (gen !== chatGeneration || !isModalCurrent(loadingEl) || !isSessionCurrent(cap)) return;
  }

  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal data-chat-app-id="${escape(appId)}" style="width:min(100%,560px);height:min(600px, 90vh);display:flex;flex-direction:column;padding:0;overflow:hidden;text-align:left;">
        <div style="padding:1rem;border-bottom:1px solid var(--c-border);display:flex;justify-content:space-between;align-items:flex-start;gap:.5rem;background:var(--c-surface)">
          <div style="min-width:0">
            <h3 style="margin:0;font-size:1.1rem">${escape(otherPersonName || "Chat")}</h3>
            <div class="text-xs text-muted">Re: ${escape(jobTitle || "Job")}</div>
            <div class="flex gap-2 mt-1" style="flex-wrap:wrap">
              <button class="btn btn--ghost btn--sm" data-chat-block ${state.otherUserId ? "" : "disabled"}>${state.blocked ? "Unblock user" : "🚫 Block"}</button>
              <button class="btn btn--ghost btn--sm" data-chat-report ${state.otherUserId ? "" : "disabled"}>🚩 Report</button>
            </div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>
        <div data-chat-blocked-banner>${state.blocked ? blockedBannerHTML() : ""}</div>
        <div id="chat-messages" style="flex:1;overflow-y:auto;padding:1rem;display:flex;flex-direction:column;gap:.75rem;background:var(--c-bg-soft)">
          <div class="text-center text-muted text-sm mt-4">Loading…</div>
        </div>
        <form id="chat-form" style="padding:1rem;border-top:1px solid var(--c-border);display:flex;gap:.5rem;background:var(--c-surface)">
          <input class="input" id="chat-input" placeholder="Type a message…" autocomplete="off" maxlength="2000" required ${state.blocked ? "disabled" : ""} />
          <button class="btn btn--primary" type="submit" id="chat-send-btn" ${state.blocked ? "disabled" : ""}>Send</button>
        </form>
      </div>
    </div>`;

  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", closeChatModal));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  bindHeaderActions(gen, otherPersonName);

  fetchMessages(appId, true, gen);
  stopPolling();
  pollInterval = setInterval(() => {
    if (!isChatActive(gen, appId) || !isSessionCurrent(cap)) { stopPolling(); return; }
    fetchMessages(appId, false, gen);
  }, 3000);

  const form = document.getElementById("chat-form");
  let isSending = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSending || state.blocked) return;
    const input = document.getElementById("chat-input");
    const btn = document.getElementById("chat-send-btn");
    const content = input.value.trim();
    if (!content) return;
    isSending = true;
    input.value = "";
    btn.disabled = true;
    try {
      await api.post(`/api/messages/application/${encodeURIComponent(appId)}`, { content });
      if (gen === chatGeneration && isSessionCurrent(cap)) await fetchMessages(appId, false, gen, true);
    } catch (err) {
      if (gen !== chatGeneration || !isSessionCurrent(cap)) return;
      if (err.status === 403 && /block/i.test(err.message || "")) {
        setBlocked(true);
        toast.error("You can't message this user — one of you has blocked the other.");
      } else {
        toast.error(err.message || "Failed to send message");
        input.value = content;
      }
    } finally {
      isSending = false;
      if (btn.isConnected) btn.disabled = state.blocked;
      if (isChatActive(gen, appId) && !state.blocked) input.focus();
    }
  });
}

function blockedBannerHTML() {
  return `<div class="text-sm" style="padding:.6rem 1rem;background:rgba(220,38,38,.08);color:var(--c-danger);border-bottom:1px solid var(--c-border)">
    🚫 This conversation is blocked. Messages can't be sent.</div>`;
}
function setBlocked(blocked) {
  if (!state) return;
  state.blocked = blocked;
  const banner = document.querySelector("[data-chat-blocked-banner]");
  if (banner) banner.innerHTML = blocked ? blockedBannerHTML() : "";
  const input = document.getElementById("chat-input");
  const btn = document.getElementById("chat-send-btn");
  if (input) input.disabled = blocked;
  if (btn) btn.disabled = blocked;
  const blockBtn = document.querySelector("[data-chat-block]");
  if (blockBtn) blockBtn.textContent = blocked ? "Unblock user" : "🚫 Block";
}

function bindHeaderActions(gen, otherPersonName) {
  const blockBtn = document.querySelector("[data-chat-block]");
  blockBtn?.addEventListener("click", async () => {
    if (blockBtn.disabled || !state?.otherUserId) return;
    const cap = state.cap;
    const unblocking = state.blocked;
    if (!unblocking && !confirm(`Block ${otherPersonName || "this user"}? They won't be able to message you.`)) return;
    blockBtn.disabled = true;
    try {
      if (unblocking) {
        await api.del(`/api/users/${state.otherUserId}/block`);
        if (gen !== chatGeneration || !isSessionCurrent(cap)) return;
        setBlocked(false);
        toast.success("User unblocked.");
      } else {
        await api.post(`/api/users/${state.otherUserId}/block`, {});
        if (gen !== chatGeneration || !isSessionCurrent(cap)) return;
        setBlocked(true);
        toast.success("User blocked.");
      }
    } catch (e) {
      if (gen === chatGeneration && isSessionCurrent(cap)) {
        toast.error(e.message || "Could not update the block.");
      }
    } finally {
      if (blockBtn.isConnected) blockBtn.disabled = false;
    }
  });
  const reportBtn = document.querySelector("[data-chat-report]");
  reportBtn?.addEventListener("click", async () => {
    if (reportBtn.disabled || !state?.otherUserId) return;
    let reason = prompt(`Report ${otherPersonName || "this user"} — why? (the admin will review it)`);
    if (reason === null) return;
    reason = reason.trim().slice(0, 500);
    if (reason.length < 3) { toast.error("Please give a short reason for the report."); return; }
    const cap = state.cap;
    reportBtn.disabled = true;
    try {
      await api.post(`/api/users/${state.otherUserId}/report`, { reason });
      if (gen === chatGeneration && isSessionCurrent(cap)) {
        toast.success("Report sent — the admin will review it.");
      }
    } catch (e) {
      if (gen === chatGeneration && isSessionCurrent(cap)) {
        toast.error(e.message || "Could not send the report.");
      }
    } finally {
      if (reportBtn.isConnected) reportBtn.disabled = false;
    }
  });
}

export function closeChatModal() {
  chatGeneration++;
  state = null;
  stopPolling();
  const root = document.getElementById("modal-root");
  if (root) root.innerHTML = "";
}

// Merge incoming messages into state by id (dedupe), sorted oldest→newest.
// Returns how many were genuinely new.
export function mergeMessages(existing, incoming) {
  const byId = new Map((existing || []).map(m => [String(m.id), m]));
  let added = 0;
  for (const m of incoming || []) {
    if (!m || m.id == null) continue;
    if (!byId.has(String(m.id))) added++;
    byId.set(String(m.id), { ...byId.get(String(m.id)), ...m });
  }
  const merged = [...byId.values()].sort((a, b) =>
    (Number(a.id) - Number(b.id)) || String(a.created_at || "").localeCompare(String(b.created_at || "")));
  return { merged, added };
}

async function fetchPage(appId, params) {
  const qs = new URLSearchParams(params).toString();
  const data = await api.get(`/api/messages/application/${encodeURIComponent(appId)}${qs ? "?" + qs : ""}`);
  const page = normalizePage(data, { keys: ["messages"], limit: Number(params.limit) || 0, offset: Number(params.offset) || 0 });
  return { messages: page.rows, hasMore: page.hasMore, total: page.total };
}

async function fetchMessages(appId, isInitial = false, gen = chatGeneration, forceScroll = false) {
  const seq = ++fetchSeq;
  const cap = state?.cap;
  try {
    const { messages, hasMore } = await fetchPage(appId, { limit: 50 });
    if (seq !== fetchSeq || gen !== chatGeneration || !state) return;
    if (!isChatActive(gen, appId) || (cap && !isSessionCurrent(cap))) return;
    if (isInitial) state.hasMoreOlder = hasMore;
    const { merged, added } = mergeMessages(state.messages, messages);
    state.messages = merged;
    if (!state.otherUserId) {
      const other = merged.find(m => Number(m.sender_id) !== Number(session.user?.id));
      if (other) {
        state.otherUserId = Number(other.sender_id) || null;
        document.querySelectorAll("[data-chat-block], [data-chat-report]")
          .forEach(b => { b.disabled = !state.otherUserId; });
      }
    }
    renderMessages(gen, { isInitial, forceScroll, added });
  } catch (err) {
    if (isInitial && seq === fetchSeq && isChatActive(gen, appId)) {
      const container = document.getElementById("chat-messages");
      if (container) container.innerHTML = `<div class="text-center text-danger text-sm" style="margin-top:2rem">Could not load messages. Retrying…</div>`;
    }
  }
}

async function loadOlder(gen) {
  if (!state || state.loadingOlder || !state.hasMoreOlder || !state.messages.length) return;
  const appId = state.appId;
  const cap = state.cap;
  const oldestId = state.messages[0].id;
  state.loadingOlder = true;
  const btn = document.querySelector("[data-chat-load-older]");
  if (btn) { btn.disabled = true; btn.textContent = "Loading older…"; }
  try {
    let page = await fetchPage(appId, { limit: 50, before_id: oldestId });
    let { merged, added } = mergeMessages(state.messages, page.messages);
    if (!added && page.messages.length) {
      // before_id ignored by this backend: try offset paging instead.
      page = await fetchPage(appId, { limit: 50, offset: state.messages.length });
      ({ merged, added } = mergeMessages(state.messages, page.messages));
    }
    if (gen !== chatGeneration || !state || (cap && !isSessionCurrent(cap))) return;
    state.messages = merged;
    state.hasMoreOlder = added > 0 && page.hasMore;
    state.lastSig = "";
    renderMessages(gen, { prepended: added > 0 });
  } catch (e) {
    if (gen === chatGeneration && isSessionCurrent(cap)) {
      toast.error(e.message || "Could not load older messages.");
    }
  } finally {
    if (state) state.loadingOlder = false;
    const b = document.querySelector("[data-chat-load-older]");
    if (b && state?.hasMoreOlder) { b.disabled = false; b.textContent = "Load older messages"; }
  }
}

function renderMessages(gen, { isInitial = false, forceScroll = false, prepended = false, added = 0 } = {}) {
  const container = document.getElementById("chat-messages");
  if (!container || !state) return;
  const msgs = state.messages;
  const sig = msgs.map(m => `${m.id}:${(m.content || "").length}:${m.is_deleted ? 1 : 0}`).join("|")
    + `#${state.hasMoreOlder ? 1 : 0}`;
  if (!isInitial && sig === state.lastSig) return;

  // Mark read only when newer unread messages from the other person exist.
  const maxId = msgs.length ? Math.max(...msgs.map(m => Number(m.id) || 0)) : 0;
  if (msgs.some(m => Number(m.sender_id) !== Number(session.user?.id) && Number(m.id) > state.lastReadThroughId)) {
    state.lastReadThroughId = maxId;
    markRead(state.appId, gen);
  } else if (maxId > state.lastReadThroughId) {
    state.lastReadThroughId = maxId;
  }

  const prevScrollTop = container.scrollTop;
  const prevScrollHeight = container.scrollHeight;
  const isAtBottom = prevScrollHeight - prevScrollTop <= container.clientHeight + 50;
  state.lastSig = sig;

  if (!msgs.length) {
    container.innerHTML = `<div class="text-center text-muted text-sm" style="margin-top:2rem">No messages yet. Say hello!</div>`;
    return;
  }
  container.innerHTML = `
    ${state.hasMoreOlder ? `<div class="text-center"><button type="button" class="btn btn--ghost btn--sm" data-chat-load-older>Load older messages</button></div>` : ""}
    ${msgs.map(m => messageHTML(m)).join("")}
    ${added > 0 && !isInitial && !isAtBottom && !forceScroll
      ? `<div style="position:sticky;bottom:0;text-align:center"><button type="button" class="btn btn--primary btn--sm" data-chat-jump>↓ New messages</button></div>` : ""}`;
  container.querySelector("[data-chat-load-older]")
    ?.addEventListener("click", () => loadOlder(gen));
  container.querySelector("[data-chat-jump]")
    ?.addEventListener("click", () => { container.scrollTop = container.scrollHeight; });
  container.querySelectorAll("[data-delete-message]").forEach(b =>
    b.addEventListener("click", () => deleteMessage(Number(b.dataset.deleteMessage), gen)));

  if (isInitial || forceScroll || isAtBottom) {
    container.scrollTop = container.scrollHeight;
  } else if (prepended) {
    container.scrollTop = prevScrollTop + (container.scrollHeight - prevScrollHeight);
  } else {
    container.scrollTop = prevScrollTop;
  }
}

function messageHTML(m) {
  const isMe = Number(m.sender_id) === Number(session.user?.id);
  const deleted = m.is_deleted || m.deleted;
  const time = formatTime(m.created_at);
  return `
    <div style="display:flex; flex-direction:column; align-items:${isMe ? "flex-end" : "flex-start"}; width: 100%; margin-bottom: 0.5rem;">
      <div style="font-size:.7rem;color:var(--c-text-muted);margin-bottom:.2rem;width:100%;text-align:${isMe ? "right" : "left"};">
        ${isMe ? "You" : escape(m.sender_name || "Them")}${time ? ` · ${escape(time)}` : ""}
        ${isMe && !deleted ? `<button type="button" data-delete-message="${escape(m.id)}" title="Delete message" style="background:none;border:none;cursor:pointer;color:var(--c-text-muted);font-size:.7rem;padding:0 .2rem">🗑 Delete</button>` : ""}
      </div>
      <div style="background:${isMe ? "var(--brand-600)" : "var(--c-surface)"};color:${isMe ? "#fff" : "var(--c-text)"};padding:.6rem .85rem;border-radius:var(--radius-md);border-bottom-${isMe ? "right" : "left"}-radius:4px;border:1px solid ${isMe ? "transparent" : "var(--c-border)"};max-width:85%;box-sizing:border-box;">
        <div style="text-align: left !important; white-space: pre-wrap; word-break: break-word;${deleted ? "font-style:italic;opacity:.75" : ""}">${deleted ? "Message deleted" : escape(m.content)}</div>
      </div>
    </div>`;
}

async function deleteMessage(messageId, gen) {
  if (!state || !messageId) return;
  if (!confirm("Delete this message?")) return;
  const cap = state.cap;
  const appId = state.appId;
  try {
    try { await api.del(`/api/messages/${messageId}`); }
    catch (e) {
      if (e.status !== 404 && e.status !== 405) throw e;
      await api.del(`/api/messages/application/${encodeURIComponent(appId)}/${messageId}`);
    }
    if (gen !== chatGeneration || !state || !isSessionCurrent(cap)) return;
    state.messages = state.messages.map(m =>
      Number(m.id) === messageId ? { ...m, is_deleted: true, content: "" } : m);
    state.lastSig = "";
    renderMessages(gen, {});
    toast.success("Message deleted.");
  } catch (e) {
    if (gen === chatGeneration && isSessionCurrent(cap)) {
      toast.error(e.message || "Could not delete the message.");
    }
  }
}

async function markRead(appId, gen = chatGeneration) {
  if (!isChatActive(gen, appId)) return;
  try { await api.post(`/api/messages/application/${encodeURIComponent(appId)}/read`); } catch {}
}

function escape(s) {
  return String(s ?? "").replace(/[&<>\"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
