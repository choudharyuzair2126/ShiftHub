import { api } from "../core/api.js";
import { icons } from "../core/icons.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { currentModalEl, isModalCurrent } from "../core/modal.js";
import { normalizePage, formatTime } from "../core/format.js";
import { EVENTS, emit } from "../core/events.js";

// Application chat. The backend may return a bare list or
// {messages, has_more, total}; the first page is the LATEST messages
// and "Load older" pages backwards with before_id (offset fallback).
// Polling merges by id, so new messages always appear exactly once.

let pollInterval = null;
let chatGeneration = 0; // bumped on open/close so stale async work dies
let fetchSeq = 0; // overlapping polls: only the newest response may render
let state = null; // {appId, messages, otherUserId, blockedByMe, blockedByThem, blockedUnknown, ...}
const isBlocked = () => !!(state && (state.blockedByMe || state.blockedByThem || state.blockedUnknown));
// Direction matters: only blocked_by_me can be undone here. A bare
// is_blocked with no direction is "unknown" — never offer Unblock
// for a block that may be theirs.
function applyBlockedFields(src) {
  if (!state || !src || typeof src !== "object") return;
  const byMe = src.blocked_by_me ?? src.is_blocked_by_me;
  const byThem = src.blocked_by_them ?? src.is_blocked_by_them;
  if (typeof byMe === "boolean" || typeof byThem === "boolean") {
    state.blockedByMe = !!byMe;
    state.blockedByThem = !!byThem;
    state.blockedUnknown = false;
    state.directionKnown = true;
  } else if (src.is_blocked || src.blocked) {
    if (!state.directionKnown) state.blockedUnknown = true;
  }
}

// v32 presentation helpers: initials disc + tone class from a name.
const shInitials = (name) => String(name || "?").trim().split(/\s+/).filter(Boolean)
  .slice(0, 2).map(w => w[0].toUpperCase()).join("") || "?";
const shTone = (seed) => `sh-tone-${[...String(seed ?? "")].reduce((a, c) => a + c.charCodeAt(0), 0) % 6}`;
function stopPolling() {
  if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
}
function isChatActive(gen, appId) {
  const modal = document.querySelector("[data-chat-app-id]");
  return gen === chatGeneration && modal && Number(modal.dataset.chatAppId) === Number(appId)
    && document.getElementById("chat-messages");
}

export async function openChatModal(appId, otherPersonName = null, jobTitle = null, otherUserId = null, blockedHint = null) {
  stopPolling();
  const gen = ++chatGeneration;
  const cap = captureSession();
  state = {
    appId: Number(appId), messages: [], hasMoreOlder: false,
    loadingOlder: false, otherUserId: otherUserId ? Number(otherUserId) : null,
    blockedByMe: !!blockedHint?.blockedByMe, blockedByThem: !!blockedHint?.blockedByThem,
    blockedUnknown: !!blockedHint?.blockedUnknown,
    directionKnown: !!(blockedHint && (blockedHint.blockedByMe || blockedHint.blockedByThem
      || blockedHint.directionKnown)),
    lastSig: "", lastReadThroughId: 0, cap,
  };
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop sh-backdrop" data-close>
      <div class="modal sh-modal sh-chat-modal sh-chat-modal--loading" data-modal role="dialog" aria-modal="true" aria-label="Chat">
        <div class="sh-chat-loading"><span class="sh-chat-loading-disc" aria-hidden="true">${icons.chat}</span>Loading chat…</div>
      </div>
    </div>`;
  const loadingEl = currentModalEl();
  root.querySelector(".modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeChatModal();
  });

  // Always learn the other party's id (block/report) when unknown.
  if (!otherPersonName || !jobTitle || !state.otherUserId || !state.directionKnown) {
    try {
      const appData = await api.get(`/api/applications/${encodeURIComponent(appId)}`);
      const isMeStudent = session.user?.role === "student";
      otherPersonName = otherPersonName || (isMeStudent ? (appData.company_name || appData.employer_name) : appData.student_name);
      jobTitle = jobTitle || appData.job_title;
      state.otherUserId = state.otherUserId
        || Number(isMeStudent ? (appData.employer_id ?? appData.job_employer_id) : appData.student_id) || null;
      applyBlockedFields(appData);
    } catch (e) {
      otherPersonName = otherPersonName || "Chat";
      jobTitle = jobTitle || "Job Application";
    }
    if (gen !== chatGeneration || !isModalCurrent(loadingEl) || !isSessionCurrent(cap)) return;
  }

  root.innerHTML = `
    <div class="modal-backdrop sh-backdrop" data-close>
      <div class="modal sh-modal sh-chat-modal" data-modal role="dialog" aria-modal="true" aria-label="Chat with ${escape(otherPersonName || "Chat")}" data-chat-app-id="${escape(appId)}">
        <div class="sh-chat-head">
          <div class="sh-chat-head-main">
            <span class="sh-avatar-disc ${shTone(otherPersonName || "Chat")}" aria-hidden="true">${escape(shInitials(otherPersonName || "Chat"))}</span>
            <div class="sh-chat-head-text">
            <h3 class="sh-chat-title">${escape(otherPersonName || "Chat")}</h3>
            <div class="sh-chat-job">${icons.briefcase}<span>Re: ${escape(jobTitle || "Job")}</span></div>
            <div class="sh-chat-head-actions">
              <button class="btn btn--ghost btn--sm" data-chat-block ${state.otherUserId ? "" : "disabled"}>${blockButtonLabel()}</button>
              <button class="btn btn--ghost btn--sm" data-chat-report ${state.otherUserId ? "" : "disabled"}>${icons.flag} Report</button>
            </div>
            </div>
          </div>
          <button class="btn btn--icon btn--ghost sh-close" data-close aria-label="Close">${icons.x}</button>
        </div>
        <div data-chat-blocked-banner>${isBlocked() ? blockedBannerHTML() : ""}</div>
        <div id="chat-messages" class="sh-chat-messages">
          <div class="sh-chat-loading-note">Loading…</div>
        </div>
        <form id="chat-form" class="sh-chat-form">
          <input class="input" id="chat-input" placeholder="Type a message…" autocomplete="off" maxlength="2000" required ${isBlocked() ? "disabled" : ""} />
          <button class="btn btn--primary" type="submit" id="chat-send-btn" ${isBlocked() ? "disabled" : ""}>Send ${icons.arrowRight}</button>
        </form>
      </div>
    </div>`;

  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", closeChatModal));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  bindHeaderActions(gen, otherPersonName);
  paintBlocked();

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
    if (isSending || isBlocked()) return;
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
      // Backend: 403 "Messaging is unavailable between you and this
      // user" (no literal "block" in the message).
      if (err.status === 403 && /block|messaging is unavailable/i.test(err.message || "")) {
        // Learn the direction before labelling it; sending was
        // possible a moment ago, so this is most likely their block.
        try { applyBlockedFields(await api.get(`/api/applications/${encodeURIComponent(appId)}`)); } catch {}
        if (!state.directionKnown) { state.blockedByThem = true; state.blockedUnknown = false; }
        paintBlocked();
        toast.error(state.blockedByMe && !state.blockedByThem
          ? "You blocked this user — unblock them to send messages."
          : "You are blocked by this user, so messages can't be sent.");
      } else {
        toast.error(err.message || "Failed to send message");
        input.value = content;
      }
    } finally {
      isSending = false;
      if (btn.isConnected) btn.disabled = isBlocked();
      if (isChatActive(gen, appId) && !isBlocked()) input.focus();
    }
  });
}

function blockButtonLabel() {
  if (state?.blockedByMe) return "Unblock user";
  return "Block";
}
function blockedBannerHTML() {
  const lines = [];
  if (state.blockedByMe) lines.push("You blocked this user. Messages can't be sent — unblock to resume.");
  if (state.blockedByThem) lines.push("You are blocked by this user. Messages can't be sent.");
  if (!lines.length) lines.push("This conversation is blocked. Messages can't be sent.");
  return `<div class="text-sm sh-blocked-banner">
    <span class="sh-blocked-disc" aria-hidden="true">${icons.ban}</span><span>${lines.join("<br>")}</span></div>`;
}
// Repaint banner/input/button from state. The block button only
// exists when there is something THIS user can do: Block (nobody
// blocked) or Unblock (I blocked them). Blocked-by-them/unknown
// shows no button — there is nothing to undo.
function paintBlocked() {
  if (!state) return;
  const blocked = isBlocked();
  const banner = document.querySelector("[data-chat-blocked-banner]");
  if (banner) banner.innerHTML = blocked ? blockedBannerHTML() : "";
  const input = document.getElementById("chat-input");
  const btn = document.getElementById("chat-send-btn");
  if (input) input.disabled = blocked;
  if (btn) btn.disabled = blocked;
  const blockBtn = document.querySelector("[data-chat-block]");
  if (blockBtn) {
    const actionable = state.blockedByMe || !blocked;
    blockBtn.style.display = actionable ? "" : "none";
    blockBtn.textContent = blockButtonLabel();
  }
}

function bindHeaderActions(gen, otherPersonName) {
  const blockBtn = document.querySelector("[data-chat-block]");
  blockBtn?.addEventListener("click", async () => {
    if (blockBtn.disabled || !state?.otherUserId) return;
    const cap = state.cap;
    const unblocking = state.blockedByMe;
    if (!unblocking && !confirm(`Block ${otherPersonName || "this user"}? They won't be able to message you.`)) return;
    blockBtn.disabled = true;
    try {
      if (unblocking) {
        await api.del(`/api/users/${state.otherUserId}/block`);
        if (gen !== chatGeneration || !isSessionCurrent(cap)) return;
        state.blockedByMe = false; state.blockedUnknown = false; state.directionKnown = true;
        paintBlocked();
        emit(EVENTS.blockChanged, { userId: state.otherUserId, blocked: false, name: otherPersonName });
        toast.success(state.blockedByThem
          ? "User unblocked — but they have blocked you, so messages still can't be sent."
          : "User unblocked.");
      } else {
        await api.post(`/api/users/${state.otherUserId}/block`, {});
        if (gen !== chatGeneration || !isSessionCurrent(cap)) return;
        state.blockedByMe = true; state.blockedUnknown = false; state.directionKnown = true;
        paintBlocked();
        emit(EVENTS.blockChanged, { userId: state.otherUserId, blocked: true, name: otherPersonName });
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
    let reason = prompt(`Report ${otherPersonName || "this user"} — why? (at least 10 characters; the admin will review it)`);
    if (reason === null) return;
    reason = reason.trim().slice(0, 500);
    while (reason.length < 10) {
      const again = prompt("Please give a reason of at least 10 characters for the report:", reason);
      if (again === null) return;
      reason = again.trim().slice(0, 500);
    }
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
  return { messages: page.rows, hasMore: page.hasMore, total: page.total, raw: data };
}

async function fetchMessages(appId, isInitial = false, gen = chatGeneration, forceScroll = false) {
  const seq = ++fetchSeq;
  const cap = state?.cap;
  try {
    const { messages, hasMore, raw } = await fetchPage(appId, { limit: 50 });
    if (seq !== fetchSeq || gen !== chatGeneration || !state) return;
    const wasBlocked = isBlocked();
    applyBlockedFields(raw);
    if (isBlocked() !== wasBlocked || state.directionKnown) paintBlocked();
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
        paintBlocked();
      }
    }
    renderMessages(gen, { isInitial, forceScroll, added });
  } catch (err) {
    if (isInitial && seq === fetchSeq && isChatActive(gen, appId)) {
      const container = document.getElementById("chat-messages");
      if (container) container.innerHTML = `<div class="sh-chat-error">Could not load messages. Retrying…</div>`;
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
    container.innerHTML = `<div class="sh-chat-empty"><span class="sh-chat-empty-disc" aria-hidden="true">${icons.chat}</span><span>No messages yet. Write the first message below.</span></div>`;
    return;
  }
  container.innerHTML = `
    ${state.hasMoreOlder ? `<div class="sh-chat-older-wrap"><button type="button" class="btn btn--ghost btn--sm" data-chat-load-older>Load older messages</button></div>` : ""}
    ${msgs.map(m => messageHTML(m)).join("")}
    ${added > 0 && !isInitial && !isAtBottom && !forceScroll
      ? `<div class="sh-chat-jump-wrap"><button type="button" class="btn btn--primary btn--sm" data-chat-jump>New messages</button></div>` : ""}`;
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
    <div class="sh-msg ${isMe ? "sh-msg--mine" : "sh-msg--theirs"}">
      <div class="sh-msg-meta">
        ${isMe ? "You" : escape(m.sender_name || "Them")}${time ? ` · ${escape(time)}` : ""}
        ${isMe && !deleted ? `<button type="button" class="sh-msg-delete" data-delete-message="${escape(m.id)}" title="Delete message">Delete</button>` : ""}
      </div>
      <div class="sh-msg-row">
        ${isMe ? "" : `<span class="sh-avatar-disc sh-msg-avatar ${shTone(m.sender_name || "Them")}" aria-hidden="true">${escape(shInitials(m.sender_name || "Them"))}</span>`}
        <div class="sh-msg-bubble">
          <div class="sh-msg-text${deleted ? " sh-msg-text--deleted" : ""}">${deleted ? "Message deleted" : escape(m.content)}</div>
        </div>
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
