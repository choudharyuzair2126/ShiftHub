import { api } from "../core/api.js";
import { session } from "../core/store.js";
import { toast } from "../core/toast.js";
import { currentModalEl, isModalCurrent } from "../core/modal.js";

let pollInterval = null;
let chatGeneration = 0; // bumped on open/close so stale async work dies
let fetchSeq = 0; // overlapping polls: only the newest response may render
let lastRenderedSig = "";
let lastReadThroughId = 0; // mark-read only when newer unread messages arrive

function stopPolling() {
  if (pollInterval) { clearInterval(pollInterval); pollInterval = null; }
}
function isChatActive(gen, appId) {
  const modal = document.querySelector("[data-chat-app-id]");
  return gen === chatGeneration && modal && Number(modal.dataset.chatAppId) === Number(appId)
    && document.getElementById("chat-messages");
}

export async function openChatModal(appId, otherPersonName = null, jobTitle = null) {
  stopPolling(); // never leak the previous chat's interval
  const gen = ++chatGeneration;
  lastRenderedSig = "";
  lastReadThroughId = 0;
  const root = document.getElementById("modal-root");
  
  // Show loading state immediately
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,560px);height:min(600px, 90vh);display:flex;align-items:center;justify-content:center;background:var(--c-surface)">
        <div class="text-muted">Loading chat…</div>
      </div>
    </div>`;
  const loadingEl = currentModalEl();
  root.querySelector(".modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeChatModal(); // Escape/backdrop cancels load
  });

  if (!otherPersonName || !jobTitle) {
     try {
        const appData = await api.get(`/api/applications/${appId}`);
        const isMeStudent = session.user.role === 'student';
        otherPersonName = isMeStudent ? (appData.company_name || appData.employer_name) : appData.student_name;
        jobTitle = appData.job_title;
     } catch(e) {
        otherPersonName = "Chat";
        jobTitle = "Job Application";
     }
     if (gen !== chatGeneration || !isModalCurrent(loadingEl)) return; // closed/replaced while loading
  }

  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal data-chat-app-id="${appId}" style="width:min(100%,560px);height:min(600px, 90vh);display:flex;flex-direction:column;padding:0;overflow:hidden;text-align:left;">
        
        <div style="padding:1rem;border-bottom:1px solid var(--c-border);display:flex;justify-content:space-between;align-items:center;background:var(--c-surface)">
          <div>
            <h3 style="margin:0;font-size:1.1rem">${escape(otherPersonName || "Chat")}</h3>
            <div class="text-xs text-muted">Re: ${escape(jobTitle || "Job")}</div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <div id="chat-messages" style="flex:1;overflow-y:auto;padding:1rem;display:flex;flex-direction:column;gap:.75rem;background:var(--c-bg-soft)">
          <div class="text-center text-muted text-sm mt-4">Loading…</div>
        </div>

        <form id="chat-form" style="padding:1rem;border-top:1px solid var(--c-border);display:flex;gap:.5rem;background:var(--c-surface)">
          <input class="input" id="chat-input" placeholder="Type a message…" autocomplete="off" maxlength="2000" required />
          <button class="btn btn--primary" type="submit" id="chat-send-btn">Send</button>
        </form>

      </div>
    </div>`;

  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", closeChatModal));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());

  fetchMessages(appId, true, gen); // marks read itself if there are unread messages

  stopPolling();
  pollInterval = setInterval(() => {
    if (!isChatActive(gen, appId)) { stopPolling(); return; } // modal gone: never mark read
    fetchMessages(appId, false, gen);
  }, 3000);

  const form = document.getElementById("chat-form");
  let isSending = false; // Enter during a send must not fire a parallel send
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSending) return;
    const input = document.getElementById("chat-input");
    const btn = document.getElementById("chat-send-btn");
    const content = input.value.trim();
    if (!content) return;

    isSending = true;
    input.value = "";
    btn.disabled = true;

    try {
      await api.post(`/api/messages/application/${appId}`, { content });
      await fetchMessages(appId, false, gen);
    } catch (err) {
      toast.error("Failed to send message");
      input.value = content;
    } finally {
      isSending = false;
      btn.disabled = false;
      if (isChatActive(gen, appId)) input.focus();
    }
  });
}

export function closeChatModal() {
  chatGeneration++; // invalidate in-flight fetch/markRead
  lastRenderedSig = "";
  lastReadThroughId = 0;
  stopPolling();
  const root = document.getElementById("modal-root");
  if (root) root.innerHTML = "";
}

async function fetchMessages(appId, isInitial = false, gen = chatGeneration) {
  const seq = ++fetchSeq;
  try {
    const msgs = await api.get(`/api/messages/application/${appId}`);
    if (seq !== fetchSeq) return; // a newer fetch already won
    if (!isChatActive(gen, appId)) return;
    const container = document.getElementById("chat-messages");
    if (!container) return;

    const last = msgs[msgs.length - 1];
    const sig = msgs.length ? `${msgs.length}:${last.id}:${(last.content || "").length}` : "empty";
    if (!isInitial && sig === lastRenderedSig) return; // unchanged: keep scroll/DOM

    // Mark read only when there are actually new unread messages from the
    // other person — not on every 3s poll.
    const maxId = msgs.length ? Math.max(...msgs.map(m => m.id)) : 0;
    if (msgs.some(m => m.sender_id !== session.user.id && m.id > lastReadThroughId)) {
      lastReadThroughId = maxId;
      markRead(appId, gen);
    } else if (maxId > lastReadThroughId) {
      lastReadThroughId = maxId;
    }

    if (msgs.length === 0) {
      lastRenderedSig = sig;
      container.innerHTML = `<div class="text-center text-muted text-sm" style="margin-top:2rem">No messages yet. Say hello!</div>`;
      return;
    }

    const prevScrollTop = container.scrollTop;
    const isAtBottom = container.scrollHeight - container.scrollTop <= container.clientHeight + 50;
    lastRenderedSig = sig;

    container.innerHTML = msgs.map(m => {
      const isMe = m.sender_id === session.user.id;
      return `
        <div style="display:flex; flex-direction:column; align-items:${isMe ? "flex-end" : "flex-start"}; width: 100%; margin-bottom: 0.5rem;">
          <div style="font-size:.7rem;color:var(--c-text-muted);margin-bottom:.2rem;width:100%;text-align:${isMe ? "right" : "left"};">
            ${isMe ? "You" : escape(m.sender_name)} · ${new Date(m.created_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}
          </div>
          <div style="background:${isMe ? "var(--brand-600)" : "var(--c-surface)"};color:${isMe ? "#fff" : "var(--c-text)"};padding:.6rem .85rem;border-radius:var(--radius-md);border-bottom-${isMe ? "right" : "left"}-radius:4px;border:1px solid ${isMe ? "transparent" : "var(--c-border)"};max-width:85%;box-sizing:border-box;">
            <div style="text-align: left !important; white-space: pre-wrap; word-break: break-word;">${escape(m.content)}</div>
          </div>
        </div>`;
    }).join("");

    if (isInitial || isAtBottom) {
      container.scrollTop = container.scrollHeight;
    } else {
      container.scrollTop = prevScrollTop; // reading history: don't yank scroll
    }
  } catch (err) {
    console.error("Chat fetch error:", err);
    if (isInitial && seq === fetchSeq && isChatActive(gen, appId)) {
      const container = document.getElementById("chat-messages");
      if (container) container.innerHTML = `<div class="text-center text-danger text-sm" style="margin-top:2rem">Could not load messages. Retrying…</div>`;
    }
  }
}

async function markRead(appId, gen = chatGeneration) {
  if (!isChatActive(gen, appId)) return;
  try { await api.post(`/api/messages/application/${appId}/read`); } catch {}
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}