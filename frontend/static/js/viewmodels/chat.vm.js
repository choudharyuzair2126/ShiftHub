import { api } from "../core/api.js";
import { captureSession, isSessionCurrent } from "../core/store.js";
import { EVENTS, emit } from "../core/events.js";

let _refresh = () => {};
export function setChatRefresh(fn) { _refresh = fn; }

let chatGeneration = 0;

const GREETING = "Hi! 👋 I'm your ShiftHub assistant. Ask me about jobs, resumes, or applications.";
const PROPOSAL_TYPES = new Set(["apply_job", "post_job"]);

// Backend contract: a chat reply may carry
//   action_proposal: { id, type: "apply_job"|"post_job", summary,
//                      details: {...}, expires_at }
// Anything malformed (missing id, unknown type) is ignored so the reply
// renders as plain text with no buttons — same as guest / wrong-role
// replies, which simply carry no proposal.
export function normalizeProposal(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.id === null || raw.id === undefined || String(raw.id).trim() === "") return null;
  if (!PROPOSAL_TYPES.has(raw.type)) return null;
  return {
    id: String(raw.id),
    type: raw.type,
    summary: typeof raw.summary === "string" ? raw.summary : "",
    details: (raw.details && typeof raw.details === "object" && !Array.isArray(raw.details))
      ? raw.details : {},
    expires_at: typeof raw.expires_at === "string" ? raw.expires_at : null,
  };
}

function activeProposal(history) {
  for (const h of history) if (h.proposal) return h.proposal;
  return null;
}

// Default result text when the backend sends no message of its own.
function defaultResultMessage(kind, type) {
  if (kind === "cancel") return "Okay, cancelled. Nothing was submitted.";
  return type === "post_job"
    ? "Done — your job has been submitted."
    : "Done — your application has been submitted.";
}

// api.js falls back to "Request failed (NNN)" when the backend sends no
// detail/message — never show that raw string to the user.
function friendlyErrorMessage(e, fallback) {
  const msg = String(e?.message || "").trim();
  return msg && !/^Request failed \(\d+\)$/.test(msg) ? msg : fallback;
}

// A confirmed AI action changed data the page behind the chat is
// showing (employer job list / student applications / job detail):
// announce it so app.js refreshes that view in place — chat stays
// open with the success message. Typed "yes post" confirmations come
// back as res.action_result on the chat reply; button confirmations
// return the result directly.
export function announceActionResult(result, fallbackType) {
  if (!result || result.ok === false) return;
  const type = result.type || fallbackType;
  if (type === "post_job") emit(EVENTS.jobPosted, { jobId: result.job_id ?? null, source: "ai" });
  else if (type === "apply_job") emit(EVENTS.applicationCreated,
    { jobId: result.job_id ?? null, applicationId: result.application_id ?? null, source: "ai" });
}

const MAX_HISTORY = 60; // re-render cost stays bounded in long chats
const trimHistory = (h) => h.length > MAX_HISTORY
  ? [h[0], ...h.slice(-(MAX_HISTORY - 1))] : h;

export const chatVM = {
  open: false,
  loading: false,
  draft: "",
  proposalBusy: false, // a confirm/cancel request is in flight
  history: [
    { role: "assistant", content: GREETING },
  ],

  toggle() {
    this.open = !this.open;
    _refresh();
  },

  close() {
    this.open = false;
    _refresh();
  },

  // Logout / session expiry: the next user on this browser must not see
  // the previous conversation or draft.
  reset() {
    chatGeneration++; // drop any in-flight reply/action from before logout
    this.open = false;
    this.loading = false;
    this.proposalBusy = false;
    this.draft = "";
    this.history = [
      { role: "assistant", content: GREETING },
    ];
    _refresh();
  },

  async send() {
    const msg = (this.draft || "").trim();
    if (!msg || this.loading) return;

    const gen = chatGeneration;
    const cap = captureSession();
    const stale = () => gen !== chatGeneration || !isSessionCurrent(cap);
    this.history = trimHistory([...this.history, { role: "user", content: msg }]);
    this.draft = "";
    this.loading = true;
    _refresh();

    try {
      const history = this.history
        .slice(-9, -1)
        .map(h => ({ role: h.role === "assistant" ? "model" : "user", content: String(h.content || "").slice(0, 1000) })); // backend caps history content at 1000

      const res = await api.post("/api/ai/chat", { message: msg, history }, { timeoutMs: 90000 }); // AI generation
      if (stale()) return; // logged out / switched user meanwhile: drop reply
      const proposal = normalizeProposal(res?.action_proposal);
      // Only one active proposal card at a time: a new proposal replaces
      // any older card still sitting under an earlier bubble.
      const base = proposal
        ? this.history.map(h => h.proposal ? { role: h.role, content: h.content } : h)
        : this.history;
      this.history = trimHistory([...base, {
        role: "assistant",
        content: res?.reply || "…",
        ...(proposal ? { proposal } : {}),
      }]);
      // Typed confirmation ("yes post") executed server-side.
      announceActionResult(res?.action_result);
    } catch (e) {
      if (stale()) return;
      this.history = trimHistory([...this.history, { role: "assistant", content: "Sorry, I couldn't respond right now." }]);
    } finally {
      if (gen === chatGeneration) {
        this.loading = false;
        _refresh();
      }
    }
  },

  confirmProposal() { return this._actOnProposal("confirm"); },
  cancelProposal() { return this._actOnProposal("cancel"); },

  // POST /api/ai/actions/{id}/confirm|cancel -> { ok, message, ... }
  // 410 = proposal expired. Completion is session-guarded: a logout or
  // user switch while the request is in flight drops the result.
  async _actOnProposal(kind) {
    const proposal = activeProposal(this.history);
    if (!proposal || this.proposalBusy) return;

    const gen = chatGeneration;
    const cap = captureSession();
    const stale = () => gen !== chatGeneration || !isSessionCurrent(cap);
    this.proposalBusy = true; // buttons render disabled from here on
    _refresh();

    // Remove only THIS proposal's card: a newer proposal may have
    // replaced it while the request was in flight.
    const dropCard = () => {
      this.history = this.history.map(h =>
        h.proposal?.id === proposal.id ? { role: h.role, content: h.content } : h);
    };
    const appendAssistant = (content) => {
      this.history = trimHistory([...this.history, { role: "assistant", content }]);
    };

    try {
      const res = await api.post(
        `/api/ai/actions/${encodeURIComponent(proposal.id)}/${kind}`, {});
      if (stale()) return;
      if (res && res.ok === false) {
        const err = new Error(
          typeof res.message === "string" && res.message.trim()
            ? res.message : "That didn't go through. Please try again.");
        err.handled = true;
        throw err;
      }
      dropCard();
      appendAssistant(
        typeof res?.message === "string" && res.message.trim()
          ? res.message : defaultResultMessage(kind, proposal.type));
      if (kind === "confirm") announceActionResult(res, proposal.type);
    } catch (e) {
      if (stale()) return;
      if (e?.status === 410) {
        // Expired: card (and its buttons) go away, message stays.
        dropCard();
        appendAssistant(friendlyErrorMessage(e,
          "This proposal has expired — please ask me again and I'll prepare a fresh one."));
      } else {
        // Other failures: show the error, keep the card with buttons
        // re-enabled so the user can retry or cancel.
        appendAssistant(friendlyErrorMessage(e,
          "Sorry, that didn't go through. Please try again."));
      }
    } finally {
      if (gen === chatGeneration) {
        this.proposalBusy = false;
        _refresh();
      }
    }
  },
};
