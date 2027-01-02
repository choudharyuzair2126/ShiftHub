import { session, bumpSessionGeneration } from "./store.js";
import { toast } from "./toast.js";

// Reads the API base URL from window.SHIFTHUB_API_BASE (set in index.html).
// Falls back to "" (same-origin) if not defined.
// Normalizes trailing slashes so we never produce "//api/..." URLs.
let BASE = "";
if (typeof window !== "undefined" && window.SHIFTHUB_API_BASE) {
  BASE = String(window.SHIFTHUB_API_BASE).replace(/\/+$/, ""); // strip all trailing slashes
}
// For building direct resource URLs (e.g. avatar <img> src) outside fetch.
export const API_BASE = BASE;

// Storage can throw (private mode / disabled cookies): a token that
// cannot persist still works for this page via session.token.
export const tokenStore = {
  get() { try { return localStorage.getItem("sh_token") || ""; } catch { return ""; } },
  set(t) { try { localStorage.setItem("sh_token", t); } catch {} },
  clear() { try { localStorage.removeItem("sh_token"); } catch {} },
};

let authRedirecting = false;
const AUTH_PATHS = ["/login", "/register", "/forgot", "/reset", "/verify", "/verify-pending", "/confirm-email-change"];
// capturedToken: the token the failing request was SENT with. A stale
// request (started before logout / user-switch / token rotation) must
// never clear or mark the CURRENT session — only act when the token
// is still the stored one. Callers that omit it keep the old behaviour.
export function handleApiAuthFailure(status, path, detail, capturedToken) {
  if (capturedToken !== undefined && tokenStore.get() !== capturedToken) return;
  const suspended = status === 403 && /suspended/i.test(String(detail || ""));
  if (status !== 401 && !suspended) return;
  if (/\/api\/auth\/(login|register|forgot-password|reset-password|verify)/.test(path)) return;
  const currentPath = (window.location.hash.replace(/^#/, "").split("?")[0]) || "/";
  if (suspended) {
    // Limited-access mode: keep the session, mark it suspended, and go
    // to the account-status page (reason + appeal + verification).
    if (session.user) session.user.is_suspended = true;
    if (currentPath !== "/suspended" && !authRedirecting) {
      authRedirecting = true;
      toast.error(String(detail));
      window.location.hash = "#/suspended";
      setTimeout(() => { authRedirecting = false; }, 1000);
    }
    return;
  }
  const onAuthPage = AUTH_PATHS.includes(currentPath);
  if (!tokenStore.get() && !session.user) return;
  tokenStore.clear();
  bumpSessionGeneration();
  session.user = null;
  session.token = "";
  if (!authRedirecting) {
    authRedirecting = true;
    if (!onAuthPage) {
        // Suspension/deactivation/role-change revocation carries a
        // specific detail — show it; generic expiry otherwise.
        const specific = /suspended|deactivated/i.test(String(detail || ""));
        toast.error(specific ? String(detail)
                             : "Session expired — please sign in again.");
      }
    window.dispatchEvent(new Event("sh-session-expired"));
    if (onAuthPage) {
      // Already on an auth page: stay, but re-render so nav drops the
      // stale signed-in state.
      window.dispatchEvent(new Event("sh-session-cleared-on-auth-page"));
    } else {
      window.location.hash = "#/login";
    }
    setTimeout(() => { authRedirecting = false; }, 1000);
  }
}

// The timer stays armed while readBody(res) consumes the response, so a
// stalled body/blob download times out too — not just the headers.
async function fetchWithTimeout(url, options, timeoutMs, readBody) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return await readBody(res);
  } catch (err) {
    if (err && err.name === "AbortError") {
      const timeoutErr = new Error("Request timed out — the server may be waking up. Please try again.");
      timeoutErr.code = "timeout";
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function request(path, { method = "GET", body, formData, auth = true, timeoutMs, returnHeaders = false } = {}) {
  const headers = {};
  if (!formData) headers["Content-Type"] = "application/json";
  const capturedToken = auth ? tokenStore.get() : "";
  if (auth && capturedToken) headers["Authorization"] = `Bearer ${capturedToken}`;

  // Ensure path always starts with a single slash
  const cleanPath = path.startsWith("/") ? path : `/${path}`;

  const { res, text } = await fetchWithTimeout(BASE + cleanPath, {
    method,
    headers,
    body: formData ? formData : body !== undefined && body !== null ? JSON.stringify(body) : undefined,
  }, timeoutMs ?? (formData ? 120000 : 60000), // 60s default (cold starts); uploads/AI longer
  async (r) => ({ res: r, text: await r.text() }));
  const responseHeaders = res.headers;
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg = prettifyDetail(data && (data.detail || data.message))
      || `Request failed (${res.status})`;
    if (auth) handleApiAuthFailure(res.status, cleanPath, msg, capturedToken);
    const err = new Error(msg);
    err.status = res.status; // callers distinguish 401/403 from network/5xx
    throw err;
  }

  if (returnHeaders) return { data, headers: responseHeaders };
  return data;
}

async function requestBlob(path) {
  const headers = {};
  const capturedToken = tokenStore.get();
  if (capturedToken) headers["Authorization"] = `Bearer ${capturedToken}`;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const { res, blob, detail } = await fetchWithTimeout(BASE + cleanPath, { headers }, 60000,
    async (r) => {
      if (!r.ok) {
        let d = "";
        try { d = prettifyDetail((await r.json()).detail); } catch {}
        return { res: r, blob: null, detail: d };
      }
      return { res: r, blob: await r.blob(), detail: "" };
    });
  if (!res.ok) {
    handleApiAuthFailure(res.status, cleanPath, detail, capturedToken);
    const err = new Error(detail || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return blob;
}

// FastAPI 422s arrive as detail: [{loc:["body","password"], msg:"..."}] —
// turn that into "Password: String should have at least 8 characters"
// instead of dumping raw JSON into a toast.
function prettifyDetail(detail) {
  if (!detail) return "";
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const parts = detail.map(item => {
      if (!item || typeof item !== "object") return String(item);
      const loc = Array.isArray(item.loc) ? item.loc.filter(x => x !== "body") : [];
      const field = loc.length ? String(loc[loc.length - 1]).replace(/_/g, " ") : "";
      const msg = String(item.msg || "is invalid").replace(/^Value error,\s*/i, "");
      return field ? `${field.charAt(0).toUpperCase() + field.slice(1)}: ${msg}` : msg;
    }).filter(Boolean);
    return parts.join("; ");
  }
  return JSON.stringify(detail);
}

export const api = {
  blob: (p) => requestBlob(p),
  get:    (p, o)       => request(p, { ...o, method: "GET" }),
  // GET returning {data, headers} for X-Total-Count / X-Has-More lists.
  getWithHeaders: (p, o) => request(p, { ...o, method: "GET", returnHeaders: true }),
  post:   (p, body, o) => request(p, { ...o, method: "POST", body }),
  patch:  (p, body, o) => request(p, { ...o, method: "PATCH", body }),
  put:    (p, body, o) => request(p, { ...o, method: "PUT", body }),
  // DELETE may carry an optional JSON body (e.g. admin delete-user
  // reason); omit body entirely when there is nothing to send.
  del:    (p, body, o) => request(p, { ...o, method: "DELETE", body }),
  upload: (p, formData, o) => request(p, { ...o, method: "POST", formData }),
  // Job listing with filter/sort params passthrough: q, city, category,
  // sort (newest|oldest|pay_high|pay_low), job_type, shift, min_pay,
  // limit, offset. Empty values are dropped; 0 (offset) is kept.
  listJobs: (params = {}, o) => {
    const cleaned = Object.fromEntries(
      Object.entries(params)
        .map(([k, v]) => [k, typeof v === "string" ? v.trim() : v])
        .filter(([, v]) => v !== "" && v !== null && v !== undefined && v !== false));
    const qs = new URLSearchParams(cleaned).toString();
    return request(`/api/jobs${qs ? "?" + qs : ""}`, { ...o, method: "GET" });
  },
  // Public employer profile: {id, company_name, full_name, city, bio,
  // verification_status, member_since, has_avatar, jobs: [JobOut]}.
  getEmployer: (id, o) =>
    request(`/api/employers/${encodeURIComponent(id)}`, { ...o, method: "GET" }),
  // Similar jobs for a job detail page: [JobOut].
  similarJobs: (id, o) =>
    request(`/api/jobs/${encodeURIComponent(id)}/similar`, { ...o, method: "GET" }),
};