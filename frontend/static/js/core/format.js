// Shared display guards: invalid dates, null match scores, PKT dates,
// mailto/tel hrefs, grapheme-safe initials, list-shape normalization.

export function safeDate(value) {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
export function formatDate(value, opts) {
  const d = safeDate(value);
  return d ? d.toLocaleDateString(undefined, opts) : "—";
}
export function formatDateTime(value, opts) {
  const d = safeDate(value);
  return d ? d.toLocaleString(undefined, opts) : "—";
}
export function formatTime(value) {
  const d = safeDate(value);
  return d ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
}
// Interview instants are always shown in Pakistan time.
export function formatInterviewPKT(value) {
  const d = safeDate(value);
  if (!d) return "—";
  return `${d.toLocaleString("en-PK", {
    timeZone: "Asia/Karachi", weekday: "short", day: "numeric", month: "short",
    year: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  })} (PKT)`;
}
// "YYYY-MM-DD" for today in Pakistan time (deadline comparisons).
export function todayPKT(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t) => parts.find(x => x.type === t)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
export function addDaysDateStr(dateStr, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ""));
  if (!m) return dateStr;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days));
  return d.toISOString().slice(0, 10);
}
// Numeric match score clamped 0..100, or null when absent/non-numeric.
export function scorePercent(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : null;
}
export function matchScoreLabel(value) {
  const n = scorePercent(value);
  return n == null ? "—" : `${n}%`;
}
export function mailtoHref(email) {
  const e = String(email || "").trim();
  // Keep @ and dots readable/working; encode only unsafe characters.
  return "mailto:" + e.replace(/[^A-Za-z0-9@._%+\-]/g, c => encodeURIComponent(c));
}
export function telHref(phone) {
  const cleaned = String(phone || "").replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return "tel:" + cleaned;
}
export function initialsOfName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  const firstGrapheme = (word) => {
    try {
      if (typeof Intl !== "undefined" && Intl.Segmenter) {
        const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
        for (const s of seg.segment(word)) return s.segment;
      }
    } catch {}
    return Array.from(word)[0] || "";
  };
  return parts.slice(0, 2).map(w => firstGrapheme(w)).join("").toUpperCase() || "?";
}
// Normalize list endpoints that may return a bare array or an envelope
// {items|jobs|applications|messages|notifications|conversations|results|data,
//  total|count, has_more}. hasMore falls back to "full page returned".
export function normalizePage(data, { keys = [], limit = 0, offset = 0, headers = null } = {}) {
  const allKeys = [...keys, "items", "results", "data", "rows"];
  let rows = [];
  if (Array.isArray(data)) rows = data;
  else if (data && typeof data === "object") {
    for (const k of allKeys) if (Array.isArray(data[k])) { rows = data[k]; break; }
  }
  const totalRaw = data && !Array.isArray(data) ? (data.total ?? data.count ?? null) : null;
  let total = totalRaw == null || !Number.isFinite(Number(totalRaw)) ? null : Number(totalRaw);
  // Bare-array list endpoints carry totals in X-Total-Count/X-Has-More
  // headers instead of an envelope; honour them when provided.
  const headerTotal = headers?.get?.("x-total-count");
  if (headerTotal != null && headerTotal !== "" && Number.isFinite(Number(headerTotal))
      && Number(headerTotal) >= 0) total = Number(headerTotal);
  const headerHasMore = headers?.get?.("x-has-more");
  let hasMore;
  if (headerHasMore != null && headerHasMore !== "") hasMore = String(headerHasMore).toLowerCase() === "true";
  else if (data && !Array.isArray(data) && typeof data.has_more === "boolean") hasMore = data.has_more;
  else if (total != null) hasMore = offset + rows.length < total;
  else if (limit > 0) hasMore = rows.length >= limit;
  else hasMore = false;
  return { rows, total, hasMore, count: total ?? rows.length };
}

// Single precedence for account-status route guards: suspended wins
// over deactivated (a both-flags account lands on /suspended and can
// stay there — no /suspended <-> /deactivated bounce loop).
// Returns the hash to redirect to, or null to allow the path. The
// "already on the wrong status page" bounce for healthy accounts is
// the caller's job (it depends on role/login state).
export const SUSPENDED_ALLOWED_PATHS = ["/suspended", "/about", "/contact", "/privacy", "/confirm-email-change"];
export const DEACTIVATED_ALLOWED_PATHS = ["/deactivated", "/login", "/about", "/contact", "/privacy", "/confirm-email-change"];
export function accountStatusRedirect({ isSuspended = false, isDeactivated = false, path = "/" } = {}) {
  if (isSuspended) return SUSPENDED_ALLOWED_PATHS.includes(path) ? null : "#/suspended";
  if (isDeactivated) return DEACTIVATED_ALLOWED_PATHS.includes(path) ? null : "#/deactivated";
  return null;
}
// Linkify ONLY a whole-string http(s) URL (interview meeting links):
// returns escaped anchor HTML, or escaped plain text for anything
// else (javascript:, data:, bare domains, text with spaces/markup).
export function safeLinkHtml(value, escapeFn) {
  const text = String(value ?? "").trim();
  const esc = escapeFn || ((x) => String(x).replace(/[&<>"']/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])));
  if (!/^https?:\/\/[^\s<>"']+$/i.test(text)) return esc(text);
  let url;
  try { url = new URL(text); } catch { return esc(text); }
  if (url.protocol !== "http:" && url.protocol !== "https:") return esc(text);
  return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
}
