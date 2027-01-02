import { chatVM } from "../viewmodels/chat.vm.js";
import { session } from "../core/store.js";

export function renderChatWidget() {
  // AI chat is for signed-in students/employers: hidden for admins,
  // and guests get a sign-in prompt instead of an erroring chat.
  if (session.user?.role === "admin" || session.user?.is_suspended || session.user?.is_deactivated) return "";
  if (!session.user) {
    return `<a class="chat-fab" href="#/login" aria-label="Sign in to chat" title="Sign in to use the ShiftHub assistant" style="text-decoration:none">💬</a>`;
  }
  const { open, loading, history, draft, proposalBusy } = chatVM;
  return `
    ${open ? `
      <div class="chat-panel" role="region" aria-label="ShiftHub Assistant chat">
        <div class="chat-panel__head">
          <div style="display:flex;align-items:center;gap:.6rem">
            <div class="brand__mark" style="width:28px;height:28px;font-size:.75rem">AI</div>
            <div>
              <div style="font-weight:700;font-family:var(--font-display);font-size:.95rem">ShiftHub Assistant</div>
              <div style="font-size:.72rem;opacity:.85">Powered by AI</div>
            </div>
          </div>
          <button type="button" class="btn btn--icon" data-chat-close aria-label="Close chat" style="background:rgba(255,255,255,.15);color:#fff">✕</button>
        </div>
        <div class="chat-panel__body" id="chat-body" aria-live="polite">
          ${history.map(h => `
            <div class="chat-bubble chat-bubble--${h.role === "user" ? "user" : "ai"}">${h.role === "user" ? escapeHtml(h.content) : renderAssistantHtml(h.content)}</div>
            ${h.proposal ? renderProposalCard(h.proposal, proposalBusy) : ""}
          `).join("")}
          ${loading ? `<div class="chat-bubble chat-bubble--ai">Typing…</div>` : ""}
        </div>
        <form class="chat-panel__input" data-chat-form>
          <input class="input" placeholder="Ask about jobs…" aria-label="Ask about jobs" data-chat-input autocomplete="off" maxlength="1000" value="${escapeHtml(draft || "")}" />
          <button class="btn btn--primary" type="submit" ${loading ? "disabled" : ""}>Send</button>
        </form>
      </div>
    ` : `
      <button class="chat-fab" data-chat-open aria-label="Open chat">💬</button>
    `}
  `;
}

// Assistant replies only: escape HTML FIRST, then render the one
// markdown form the assistant actually emits (**bold**) plus line
// breaks. No other markdown, no raw HTML — an injected <script> or
// <img onerror> in a reply stays inert escaped text, and unmatched
// ** stays literal.
export function renderAssistantHtml(content) {
  return escapeHtml(content ?? "")
    .replace(/\*\*([^\n*]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/\r\n|\r|\n/g, "<br>");
}

export function proposalConfirmLabel(type) {
  return type === "post_job" ? "Confirm & post job" : "Confirm application";
}

function proposalTitle(type) {
  return type === "post_job" ? "Post this job?" : "Apply for this job?";
}

// Action-proposal card under the assistant bubble that proposed it.
// Everything from the backend (summary, detail keys/values) is escaped;
// the summary keeps the same safe **bold** rendering as chat replies.
export function renderProposalCard(proposal, busy = false) {
  const rows = Object.entries(proposal.details || {})
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .slice(0, 16)
    .map(([k, v]) => `
      <div class="chat-action__row">
        <dt>${escapeHtml(humanizeKey(k))}</dt>
        <dd>${escapeHtml(formatDetailValue(v))}</dd>
      </div>`)
    .join("");
  const expiry = formatExpiry(proposal.expires_at);
  const disabled = busy ? "disabled" : "";
  return `
    <div class="chat-action" data-chat-action-card ${busy ? 'aria-busy="true"' : ""}>
      <div class="chat-action__title">${escapeHtml(proposalTitle(proposal.type))}</div>
      ${proposal.summary ? `<div class="chat-action__summary">${renderAssistantHtml(proposal.summary)}</div>` : ""}
      ${rows ? `<dl class="chat-action__details">${rows}</dl>` : ""}
      ${expiry ? `<div class="chat-action__expiry">Expires ${escapeHtml(expiry)}</div>` : ""}
      <div class="chat-action__buttons">
        <button class="btn btn--primary btn--sm chat-action__confirm" type="button" data-chat-action-confirm ${disabled}>${escapeHtml(proposalConfirmLabel(proposal.type))}</button>
        <button class="btn btn--ghost btn--sm" type="button" data-chat-action-cancel ${disabled}>Cancel</button>
      </div>
    </div>`;
}

function humanizeKey(key) {
  const words = String(key).replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Detail";
}

function formatDetailValue(v) {
  let s;
  if (typeof v === "boolean") s = v ? "Yes" : "No";
  else if (Array.isArray(v)) s = v.map(x => formatDetailValue(x)).join(", ");
  else if (typeof v === "object") s = JSON.stringify(v);
  else s = String(v);
  return s.length > 1000 ? s.slice(0, 1000) + "…" : s;
}

// Display only — the backend's 410 is the authority on expiry, so an
// unparseable/absent expires_at just hides the line.
function formatExpiry(expiresAt) {
  if (!expiresAt) return "";
  const d = new Date(expiresAt);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

let wasOpen = false; // focus the input only when the panel opens, not every render

export function bindChatWidget(root, { restoreFocus = false } = {}) {
  // FAB — open via VM method so refresh fires
  const open = root.querySelector("[data-chat-open]");
  if (open) open.addEventListener("click", () => { chatVM.toggle(); });

  // Close button — also via VM
  const close = root.querySelector("[data-chat-close]");
  if (close) close.addEventListener("click", () => { chatVM.close(); });

  // Send form
  const form = root.querySelector("[data-chat-form]");
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      await chatVM.send();
    });
  }

  // Action proposal confirm/cancel. Disable both buttons synchronously
  // on click (the VM re-render keeps them disabled while in flight), so
  // a double-click can never fire the action twice.
  const confirmBtn = root.querySelector("[data-chat-action-confirm]");
  const cancelBtn = root.querySelector("[data-chat-action-cancel]");
  const act = (fn) => () => {
    if (confirmBtn) confirmBtn.disabled = true;
    if (cancelBtn) cancelBtn.disabled = true;
    fn();
  };
  if (confirmBtn) confirmBtn.addEventListener("click", act(() => chatVM.confirmProposal()));
  if (cancelBtn) cancelBtn.addEventListener("click", act(() => chatVM.cancelProposal()));

  // Input — free typing updates draft WITHOUT triggering a refresh
  const input = root.querySelector("[data-chat-input]");
  if (input) {
    input.addEventListener("input", e => { chatVM.draft = e.target.value; });
    if (chatVM.open && (!wasOpen || restoreFocus)) {
      input.focus();
      const end = input.value.length;
      try { input.setSelectionRange(end, end); } catch {}
    }
  }
  wasOpen = chatVM.open;

  // Auto-scroll to newest message
  const body = root.querySelector("#chat-body");
  if (body) body.scrollTop = body.scrollHeight;
}
