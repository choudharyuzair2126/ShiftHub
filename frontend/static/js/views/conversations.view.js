import { api } from "../core/api.js";
import { icons } from "../core/icons.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { normalizePage, formatDateTime } from "../core/format.js";
import { openChatModal } from "./chat-modal.view.js";
import { EVENTS, emit, on } from "../core/events.js";

// Conversations inbox (#/messages). Primary source:
// GET /api/messages/conversations (list or {conversations, has_more}).
// If that endpoint does not exist yet (404), derive the list from the
// user's applications so the inbox still works.

const PAGE = 30;
let seq = 0;
let state = { rows: [], offset: 0, hasMore: false, loadingMore: false, fallback: false };

// v32 presentation helpers: initials disc + tone class from a name.
const shInitials = (name) => String(name || "?").trim().split(/\s+/).filter(Boolean)
  .slice(0, 2).map(w => w[0].toUpperCase()).join("") || "?";
const shTone = (seed) => `sh-tone-${[...String(seed ?? "")].reduce((a, c) => a + c.charCodeAt(0), 0) % 6}`;
function escape(s) {
  return String(s ?? "").replace(/[&<>\"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function normalizeConversation(c) {
  const isStudent = session.user?.role === "student";
  return {
    appId: Number(c.application_id ?? c.app_id ?? c.id),
    otherUserId: Number(c.other_user_id ?? (isStudent ? c.employer_id : c.student_id)) || null,
    name: c.other_name || c.other_person_name
      || (isStudent ? (c.company_name || c.employer_name) : c.student_name) || "Chat",
    jobTitle: c.job_title || c.title || "Job application",
    lastMessage: c.last_message?.content || c.last_message || c.last_content || "",
    lastAt: c.last_message_at || c.updated_at || c.created_at || "",
    unread: Number(c.unread_count ?? c.unread ?? 0) || 0,
    blockedByMe: !!c.blocked_by_me,
    blockedByThem: !!c.blocked_by_them,
    blockedUnknown: !c.blocked_by_me && !c.blocked_by_them && !!(c.is_blocked || c.blocked),
    directionKnown: typeof c.blocked_by_me === "boolean" || typeof c.blocked_by_them === "boolean",
  };
}

async function fetchConversations(offset) {
  const data = await api.get(`/api/messages/conversations?limit=${PAGE}&offset=${offset}`);
  const page = normalizePage(data, { keys: ["conversations"], limit: PAGE, offset });
  return { rows: page.rows.map(normalizeConversation).filter(r => r.appId), hasMore: page.hasMore };
}

async function fallbackConversations() {
  const u = session.user;
  if (u.role === "student") {
    const data = await api.get("/api/applications/mine?limit=50&offset=0");
    const page = normalizePage(data, { keys: ["applications"], limit: 50 });
    return page.rows.filter(a => a.status !== "withdrawn").map(a => normalizeConversation(a));
  }
  // Employer: applications across their (first page of) jobs.
  const jobsData = await api.get("/api/jobs/employer/mine?limit=20&offset=0");
  const jobs = normalizePage(jobsData, { keys: ["jobs"], limit: 20 }).rows;
  const all = [];
  for (const job of jobs.slice(0, 20)) {
    try {
      const data = await api.get(`/api/applications/job/${job.id}?limit=50&offset=0`);
      for (const a of normalizePage(data, { keys: ["applications"], limit: 50 }).rows) {
        if (a.status !== "withdrawn") {
          all.push(normalizeConversation({ ...a, job_title: a.job_title || job.title }));
        }
      }
    } catch { /* one job failing must not blank the inbox */ }
  }
  return all;
}

export function clearConversationsState() { seq++; state = { rows: [], offset: 0, hasMore: false, loadingMore: false, fallback: false }; }

// Live block/unblock sync: blocking from the chat modal (which sits
// over this inbox) must update the conversation badge + blocked list
// behind it immediately — no manual refresh. Registered once; no-ops
// unless the inbox is mounted for the current session.
let liveSeq = 0, liveCap = null;
on(EVENTS.blockChanged, (e) => {
  const { userId, blocked } = e.detail || {};
  const list = document.getElementById("conversations-list");
  if (!userId || !list || liveSeq !== seq || !liveCap || !isSessionCurrent(liveCap)) return;
  for (const row of state.rows) {
    if (Number(row.otherUserId) === Number(userId)) {
      row.blockedByMe = !!blocked;
      if (blocked) row.blockedUnknown = false;
      row.directionKnown = true;
    }
  }
  document.querySelectorAll(`[data-conversation][data-other-id="${userId}"]`)
    .forEach(row => {
      row.dataset.blockedByMe = blocked ? "1" : "";
      row.dataset.directionKnown = "1";
      if (blocked) row.dataset.blockedUnknown = "";
      const nameEl = row.querySelector("b");
      let badge = row.querySelector("[data-block-badge]");
      const label = blocked ? "You blocked"
        : row.dataset.blockedByThem === "1" ? "Blocked you" : "";
      if (label && nameEl) {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "badge badge--rose";
          badge.dataset.blockBadge = "";
          nameEl.append(" ", badge);
        }
        badge.textContent = label;
      } else badge?.remove();
    });
  loadBlockedUsers(liveSeq, liveCap); // row appears/disappears live
});

export function conversationsView() {
  const mySeq = ++seq;
  const cap = captureSession();
  liveSeq = mySeq; liveCap = cap;
  state = { rows: [], offset: 0, hasMore: false, loadingMore: false, fallback: false };
  setTimeout(() => { load(mySeq, cap); loadBlockedUsers(mySeq, cap); }, 0);
  return `
  <section class="section sh-page sh-inbox"><div class="container sh-narrow">
    <header class="sh-inbox-head">
      <p class="sh-eyebrow sh-eyebrow--ink">${icons.chat} Inbox</p>
      <h1 class="sh-page-title">Messages</h1>
      <p class="text-muted">Your conversations with ${session.user?.role === "employer" ? "applicants" : "employers"} — tap a conversation to open the chat.</p>
    </header>
    <div id="conversations-list" class="sh-conv-list">
      <div class="empty sh-empty"><div class="text-muted">Loading conversations…</div></div>
    </div>
    <div id="blocked-users" class="sh-blocked-section"></div>
  </div></section>`;
}

async function load(mySeq, cap) {
  const list = document.getElementById("conversations-list");
  if (!list) return;
  try {
    let result;
    try {
      result = await fetchConversations(0);
    } catch (e) {
      if (e.status !== 404 && e.status !== 405) throw e;
      state.fallback = true;
      result = { rows: await fallbackConversations(), hasMore: false };
    }
    if (mySeq !== seq || !list.isConnected || !isSessionCurrent(cap)) return;
    state.rows = result.rows;
    state.offset = result.rows.length;
    state.hasMore = result.hasMore && !state.fallback;
    paint(list, mySeq, cap);
  } catch (e) {
    if (mySeq !== seq || !list.isConnected) return;
    list.innerHTML = `<div class="empty sh-empty"><p class="text-danger">Could not load conversations. ${escape(e.message || "")}</p>
      <button class="btn btn--primary btn--sm mt-2" data-conv-retry>Try again</button></div>`;
    list.querySelector("[data-conv-retry]")?.addEventListener("click", () => load(mySeq, cap));
  }
}

function rowHTML(c) {
  return `
  <button type="button" class="sh-conv-row${c.unread ? " sh-conv-row--unread" : ""}" data-conversation="${escape(c.appId)}"
    data-name="${escape(c.name)}" data-job="${escape(c.jobTitle)}" data-other-id="${escape(c.otherUserId || "")}"
    data-blocked-by-me="${c.blockedByMe ? "1" : ""}" data-blocked-by-them="${c.blockedByThem ? "1" : ""}"
    data-blocked-unknown="${c.blockedUnknown ? "1" : ""}" data-direction-known="${c.directionKnown ? "1" : ""}"
    aria-label="Open conversation with ${escape(c.name)}">
    <span class="sh-conv-main">
      <span class="sh-avatar-disc ${shTone(c.name)}" aria-hidden="true">${escape(shInitials(c.name))}</span>
      <span class="sh-conv-body">
        <span class="sh-conv-top">
          <b>${escape(c.name)}${c.blockedByMe ? ` <span class="badge badge--rose" data-block-badge>You blocked</span>`
            : c.blockedByThem ? ` <span class="badge badge--rose" data-block-badge>Blocked you</span>`
            : c.blockedUnknown ? ` <span class="badge badge--rose" data-block-badge>Blocked</span>` : ""}</b>
        </span>
        <span class="sh-conv-job">${icons.briefcase}<span>Re: ${escape(c.jobTitle)}</span></span>
        ${c.lastMessage ? `<span class="sh-conv-preview">${escape(c.lastMessage)}</span>` : ""}
      </span>
      <span class="sh-conv-meta">
        <span class="sh-conv-time">${c.lastAt ? escape(formatDateTime(c.lastAt)) : ""}</span>
        ${c.unread ? `<span class="sh-unread-pill" aria-label="${c.unread} unread">${c.unread > 99 ? "99+" : c.unread}</span>` : ""}
      </span>
      <span class="sh-conv-chevron" aria-hidden="true">${icons.arrowRight}</span>
    </span>
  </button>`;
}

function paint(list, mySeq, cap) {
  if (!state.rows.length) {
    list.innerHTML = `<div class="empty sh-empty"><div class="empty__icon sh-empty-icon">${icons.chat}</div>
      <p>No conversations yet. ${session.user?.role === "employer"
        ? "When students apply, message them from View applicants."
        : "Apply to a job, then message the employer from your dashboard."}</p></div>`;
    return;
  }
  list.innerHTML = `
    ${state.fallback ? `<p class="text-xs text-muted">Showing conversations from your applications.</p>` : ""}
    <div data-conv-rows>${state.rows.map(rowHTML).join("")}</div>
    ${state.hasMore ? `<div class="text-center mt-4"><button class="btn btn--ghost" data-conv-more>Load more conversations</button></div>` : ""}`;
  bindRows(list);
  list.querySelector("[data-conv-more]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled || state.loadingMore) return;
    state.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    try {
      const result = await fetchConversations(state.offset);
      if (mySeq !== seq || !list.isConnected || !isSessionCurrent(cap)) return;
      const seen = new Set(state.rows.map(r => r.appId));
      const fresh = result.rows.filter(r => !seen.has(r.appId));
      state.rows = [...state.rows, ...fresh];
      state.offset += result.rows.length;
      state.hasMore = result.hasMore && fresh.length > 0;
      paint(list, mySeq, cap);
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message || "Could not load more conversations.");
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more conversations"; }
    } finally { state.loadingMore = false; }
  });
}

function bindRows(list) {
  list.querySelectorAll("[data-conversation]").forEach(btn => {
    if (btn.dataset.bound === "1") return;
    btn.dataset.bound = "1";
    btn.addEventListener("click", () => {
      openChatModal(Number(btn.dataset.conversation), btn.dataset.name,
        btn.dataset.job, Number(btn.dataset.otherId) || null, {
          blockedByMe: btn.dataset.blockedByMe === "1",
          blockedByThem: btn.dataset.blockedByThem === "1",
          blockedUnknown: btn.dataset.blockedUnknown === "1",
          directionKnown: btn.dataset.directionKnown === "1",
        });
    });
  });
}

// Blocked-users list: a block must be undoable without opening the
// chat (the chat may be unreachable / the other party blocked too).
async function fetchBlockedUsers() {
  try {
    return await api.get("/api/messages/blocked-users");
  } catch (e) {
    if (e.status !== 404 && e.status !== 405) throw e;
    return api.get("/api/users/me/blocked"); // older backend route
  }
}
async function loadBlockedUsers(mySeq, cap) {
  const mount = document.getElementById("blocked-users");
  if (!mount) return;
  try {
    const data = await fetchBlockedUsers();
    if (mySeq !== seq || !mount.isConnected || !isSessionCurrent(cap)) return;
    const rows = Array.isArray(data?.blocked) ? data.blocked
      : Array.isArray(data) ? data : [];
    if (!rows.length) { mount.innerHTML = ""; return; }
    mount.innerHTML = `
      <h2 class="sh-section-title">Blocked users</h2>
      <p class="text-muted text-sm">People you have blocked. They can't message you. Unblock to allow messages again.</p>
      ${rows.map(u => `
        <div class="sh-blocked-row" data-blocked-user="${escape(u.user_id)}">
          <span class="sh-avatar-disc sh-tone-5" aria-hidden="true">${escape(shInitials(u.full_name || `User ${u.user_id}`))}</span>
          <span class="sh-blocked-who"><b>${escape(u.full_name || `User #${u.user_id}`)}</b>
            <span class="text-xs text-muted sh-blocked-meta">${escape(u.role || "")}${u.blocked_at ? ` · blocked ${escape(formatDateTime(u.blocked_at))}` : ""}</span></span>
          <button type="button" class="btn btn--ghost btn--sm" data-unblock="${escape(u.user_id)}">Unblock</button>
        </div>`).join("")}`;
    mount.querySelectorAll("[data-unblock]").forEach(btn => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        btn.disabled = true;
        const userId = Number(btn.dataset.unblock);
        try {
          await api.del(`/api/users/${userId}/block`);
          if (!isSessionCurrent(cap)) return;
          toast.success("User unblocked.");
          emit(EVENTS.blockChanged, { userId, blocked: false });
        } catch (e) {
          if (isSessionCurrent(cap)) toast.error(e.message || "Could not unblock this user.");
          if (btn.isConnected) btn.disabled = false;
        }
      });
    });
  } catch {
    // Non-fatal: the inbox itself already loaded. Leave section empty
    // rather than erroring the whole page for a secondary list.
    if (mount.isConnected && isSessionCurrent(cap)) mount.innerHTML = "";
  }
}
