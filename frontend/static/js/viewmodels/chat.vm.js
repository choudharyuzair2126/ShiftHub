import { api } from "../core/api.js";

let _refresh = () => {};
export function setChatRefresh(fn) { _refresh = fn; }

let chatGeneration = 0;

export const chatVM = {
  open: false,
  loading: false,
  draft: "",
  history: [
    { role: "assistant", content: "Hi! 👋 I'm your ShiftHub assistant. Ask me about jobs, resumes, or applications." },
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
    chatGeneration++; // drop any in-flight reply from before logout
    this.open = false;
    this.loading = false;
    this.draft = "";
    this.history = [
      { role: "assistant", content: "Hi! 👋 I'm your ShiftHub assistant. Ask me about jobs, resumes, or applications." },
    ];
    _refresh();
  },

  async send() {
    const msg = (this.draft || "").trim();
    if (!msg || this.loading) return;

    const gen = chatGeneration;
    this.history = [...this.history, { role: "user", content: msg }];
    this.draft = "";
    this.loading = true;
    _refresh();

    try {
      const history = this.history
        .slice(-9, -1)
        .map(h => ({ role: h.role === "assistant" ? "model" : "user", content: String(h.content || "").slice(0, 1000) })); // backend caps history content at 1000

      const res = await api.post("/api/ai/chat", { message: msg, history }, { timeoutMs: 90000 }); // AI generation
      if (gen !== chatGeneration) return; // logged out meanwhile: drop reply
      this.history = [...this.history, { role: "assistant", content: res.reply || "…" }];
    } catch (e) {
      if (gen !== chatGeneration) return;
      this.history = [...this.history, { role: "assistant", content: "Sorry, I couldn't respond right now." }];
    } finally {
      if (gen === chatGeneration) {
        this.loading = false;
        _refresh();
      }
    }
  },
};