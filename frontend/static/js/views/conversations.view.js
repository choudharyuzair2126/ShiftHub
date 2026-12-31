import { api } from "../core/api.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { normalizePage, formatDateTime } from "../core/format.js";
import { openChatModal } from "./chat-modal.view.js";

// Conversations inbox (#/messages). Primary source:
// GET /api/messages/conversations (list or {conversations, has_more}).
// If that endpoint does not exist yet (404), derive the list from the
// user's applications so the inbox still works.

const PAGE = 30;
let seq = 0;
let state = { rows: [], offset: 0, hasMore: false, loadingMore: false, fallback: false };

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
    blocked: !!(c.is_blocked || c.blocked),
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

export function conversationsView() {
  const mySeq = ++seq;
  const cap = captureSession();
  state = { rows: [], offset: 0, hasMore: false, loadingMore: false, fallback: false };
  setTimeout(() => load(mySeq, cap), 0);
  return `
  <section class="section"><div class="container" style="max-width:820px">
    <div class="badge badge--brand">Inbox</div>
    <h1 class="mt-2">Messages</h1>
    <p class="text-muted">Your conversations with ${session.user?.role === "employer" ? "applicants" : "employers"}.</p>
    <div id="conversations-list" class="mt-4">
      <div class="empty"><div class="text-muted">Loading conversations…</div></div>
    </div>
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
    list.innerHTML = `<div class="empty"><p class="text-danger">Could not load conversations. ${escape(e.message || "")}</p>
      <button class="btn btn--primary btn--sm mt-2" data-conv-retry>Try again</button></div>`;
    list.querySelector("[data-conv-retry]")?.addEventListener("click", () => load(mySeq, cap));
  }
}

function rowHTML(c) {
  return `
  <button type="button" class="card" data-conversation="${escape(c.appId)}"
    data-name="${escape(c.name)}" data-job="${escape(c.jobTitle)}" data-other-id="${escape(c.otherUserId || "")}"
    style="display:block;width:100%;text-align:left;cursor:pointer;margin-bottom:.75rem">
    <div class="flex justify-between gap-2" style="flex-wrap:wrap">
      <b>${escape(c.name)}${c.blocked ? ` <span class="badge badge--rose">Blocked</span>` : ""}</b>
      <span class="text-xs text-muted">${c.lastAt ? escape(formatDateTime(c.lastAt)) : ""}</span>
    </div>
    <div class="text-sm text-muted">Re: ${escape(c.jobTitle)}</div>
    ${c.lastMessage ? `<div class="text-sm mt-1" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escape(c.lastMessage)}</div>` : ""}
    ${c.unread ? `<span class="badge badge--brand mt-1">${c.unread} unread</span>` : ""}
  </button>`;
}

function paint(list, mySeq, cap) {
  if (!state.rows.length) {
    list.innerHTML = `<div class="empty"><div class="empty__icon">💬</div>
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
        btn.dataset.job, Number(btn.dataset.otherId) || null);
    });
  });
}
