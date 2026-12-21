import { session } from "./store.js";
import { toast } from "./toast.js";

// Reads the API base URL from window.SHIFTHUB_API_BASE (set in index.html).
// Falls back to "" (same-origin) if not defined.
// Normalizes trailing slashes so we never produce "//api/..." URLs.
let BASE = "";
if (typeof window !== "undefined" && window.SHIFTHUB_API_BASE) {
  BASE = String(window.SHIFTHUB_API_BASE).replace(/\/+$/, ""); // strip all trailing slashes
}

export const tokenStore = {
  get() { return localStorage.getItem("sh_token") || ""; },
  set(t) { localStorage.setItem("sh_token", t); },
  clear() { localStorage.removeItem("sh_token"); },
};

let authRedirecting = false;
const AUTH_PATHS = ["/login", "/register", "/forgot", "/reset", "/verify", "/verify-pending"];
function handleAuthFailure(status, path, detail) {
  const suspended = status === 403 && /suspended/i.test(String(detail || ""));
  if (status !== 401 && !suspended) return;
  if (/\/api\/auth\/(login|register|forgot-password|reset-password|verify)/.test(path)) return;
  const currentPath = (window.location.hash.replace(/^#/, "").split("?")[0]) || "/";
  if (AUTH_PATHS.includes(currentPath)) return;
  if (!tokenStore.get() && !session.user) return;
  tokenStore.clear();
  session.user = null;
  session.token = "";
  if (!authRedirecting) {
    authRedirecting = true;
    toast.error(suspended ? "Your account has been suspended. Please contact ShiftHub support." : "Session expired — please sign in again.");
    window.dispatchEvent(new Event("sh-session-expired"));
    window.location.hash = "#/login";
    setTimeout(() => { authRedirecting = false; }, 1000);
  }
}

async function request(path, { method = "GET", body, formData, auth = true } = {}) {
  const headers = {};
  if (!formData) headers["Content-Type"] = "application/json";
  if (auth) {
    const t = tokenStore.get();
    if (t) headers["Authorization"] = `Bearer ${t}`;
  }

  // Ensure path always starts with a single slash
  const cleanPath = path.startsWith("/") ? path : `/${path}`;

  const res = await fetch(BASE + cleanPath, {
    method,
    headers,
    body: formData ? formData : body ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg =
      (data && (data.detail || data.message)) ||
      `Request failed (${res.status})`;
    if (auth) handleAuthFailure(res.status, cleanPath, msg);
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  return data;
}

async function requestBlob(path) {
  const headers = {};
  const t = tokenStore.get();
  if (t) headers["Authorization"] = `Bearer ${t}`;
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const res = await fetch(BASE + cleanPath, { headers });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.clone().json()).detail || ""; } catch {}
    handleAuthFailure(res.status, cleanPath, detail);
    throw new Error(detail || `Request failed (${res.status})`);
  }
  return res.blob();
}

export const api = {
  blob: (p) => requestBlob(p),
  get:    (p, o)       => request(p, { ...o, method: "GET" }),
  post:   (p, body, o) => request(p, { ...o, method: "POST", body }),
  patch:  (p, body, o) => request(p, { ...o, method: "PATCH", body }),
  del:    (p, o)       => request(p, { ...o, method: "DELETE" }),
  upload: (p, formData, o) => request(p, { ...o, method: "POST", formData }),
};