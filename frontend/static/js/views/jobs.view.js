import { cityDatalist } from "../core/cities.js";
import { toast } from "../core/toast.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { session } from "../core/store.js";
import { todayPKT } from "../core/format.js";

// Shared job-card helpers (also used by home, job detail similar-jobs,
// employer profile, and importable by the student dashboard's
// recommended cards): jobCardHTML, deadlineHtml, isJobExpired,
// shareJobButtonHTML, bindShareJobButtons, employerLinkHTML.

const SORTS = [
  ["newest", "Newest first"],
  ["oldest", "Oldest first"],
  ["pay_high", "Pay: high to low"],
  ["pay_low", "Pay: low to high"],
];
const JOB_TYPES = ["Part-time", "Full-time", "Internship", "Gig"]; // post-job allowlist
// Employers type the shift by hand ("5-9 PM"); the backend stores it
// canonically ("Evening (5–9 PM)") and the filter also infers the
// period from legacy stored times.
const SHIFTS = ["Morning", "Afternoon", "Evening", "Night", "Flexible", "Weekend"];
const CATEGORIES = ["", "General", "Cafe", "Restaurant", "Retail", "Tutoring", "Delivery", "Office", "Events"];

const DEFAULT_FILTERS = { q: "", city: "", category: "", sort: "newest", job_type: "", shift: "", min_pay: "" };
const PAGE_SIZE = 24;
const state = { filters: { ...DEFAULT_FILTERS }, jobs: [], loading: true, error: "",
                total: null, hasMore: false, loadingMore: false, nextOffset: 0 };
let searchSeq = 0;
let lastAppliedQuery = null; // hash query already folded into state.filters

// Logout / session change: filters and results must not carry over.
export function clearJobsState() {
  searchSeq++;
  state.filters = { ...DEFAULT_FILTERS };
  state.jobs = [];
  state.loading = true;
  state.error = "";
  state.total = null;
  state.hasMore = false;
  state.loadingMore = false;
  lastAppliedQuery = null;
}

function sanitizeFilters(raw = {}) {
  const f = { ...DEFAULT_FILTERS };
  f.q = String(raw.q || "").trim().slice(0, 120);
  f.city = String(raw.city || "").trim().slice(0, 80);
  f.category = CATEGORIES.includes(raw.category) ? raw.category : "";
  f.sort = SORTS.some(([v]) => v === raw.sort) ? raw.sort : "newest";
  f.job_type = JOB_TYPES.includes(raw.job_type) ? raw.job_type : "";
  f.shift = SHIFTS.includes(raw.shift) ? raw.shift : "";
  const minPay = Number(raw.min_pay);
  f.min_pay = Number.isFinite(minPay) && minPay > 0 ? String(minPay) : "";
  return f;
}

// Deep links (#/jobs?sort=pay_high&city=Sahiwal) seed the filters.
// Plain #/jobs keeps whatever module state already has (existing
// behaviour), so returning to the page doesn't lose your filters.
function applyHashQuery() {
  const qs = window.location.hash.split("?")[1] || "";
  if (!qs || qs === lastAppliedQuery) return;
  lastAppliedQuery = qs;
  state.filters = sanitizeFilters(Object.fromEntries(new URLSearchParams(qs)));
}

// Mirror filters into the hash WITHOUT firing hashchange (replaceState),
// so the URL is shareable/bookmarkable but doesn't trigger a re-render.
function syncHashQuery() {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(state.filters)) {
    if (v && v !== DEFAULT_FILTERS[k]) params.set(k, v);
  }
  const qs = params.toString();
  lastAppliedQuery = qs;
  try {
    history.replaceState(null, "", `#/jobs${qs ? "?" + qs : ""}`);
    // replaceState fires no hashchange: tell app.js the painted page's
    // scroll-memory key changed, or it saves this filter set's scroll
    // position under the previous query (and never under this one).
    window.dispatchEvent(new CustomEvent("sh-jobs-query-changed"));
  } catch { /* file:// etc. — module state still holds the filters */ }
}

export async function jobsView() {
  applyHashQuery();
  const seq = ++searchSeq; // a filter submit during load supersedes this
  state.loading = true;
  state.error = "";
  const root = document.getElementById("view-root");
  const formAlreadyPainted = !!document.querySelector("[data-filter-form]");
  if (root && !formAlreadyPainted) { root.innerHTML = layout(); bindJobs(); }
  else if (formAlreadyPainted) { paintResults(); bindJobs(); }
  try {
    const page = await jobsVM.listPage({ ...state.filters, limit: PAGE_SIZE, offset: 0 });
    if (seq === searchSeq) {
      state.jobs = page.jobs; state.total = page.total; state.hasMore = page.hasMore; state.nextOffset = page.jobs.length;
    }
  } catch (err) {
    if (seq === searchSeq) {
      state.jobs = [];
      state.error = err.message || "Could not load jobs. Please try again.";
    }
  }
  if (seq === searchSeq) {
    state.loading = false;
    // Update ONLY the results region: replacing the whole view would
    // destroy filter typing/focus that happened during the load.
    const onJobs = window.location.hash.replace(/^#/, "").split("?")[0] === "/jobs";
    if (onJobs && document.querySelector("[data-filter-form]")) {
      paintResults();
      bindJobs();
    }
  }
  return layout();
}

// Repaint only #jobs-results (never the filter form).
function paintResults() {
  const el = document.getElementById("jobs-results");
  if (!el) return false;
  el.innerHTML = resultsHTML();
  bindSaveJobButtons(el);
  bindShareJobButtons(el);
  el.querySelector("[data-jobs-load-more]")?.addEventListener("click", loadMoreJobs);
  return true;
}

function resultsHTML() {
  if (state.loading) return renderSkeletons();
  if (state.error) {
    return `<div class="empty"><div class="empty__icon">⚠️</div><h3>Could not load jobs</h3><p>${escape(state.error)}</p></div>`;
  }
  return renderList(state.jobs);
}

async function loadMoreJobs(e) {
  const btn = e.currentTarget;
  if (btn.disabled || state.loadingMore || !state.hasMore) return;
  const seq = searchSeq; // a new search supersedes this page
  state.loadingMore = true;
  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const page = await jobsVM.listPage(
      { ...state.filters, limit: PAGE_SIZE, offset: state.nextOffset });
    if (seq !== searchSeq) return;
    const seen = new Set(state.jobs.map(j => String(j.id)));
    const fresh = page.jobs.filter(j => !seen.has(String(j.id)));
    state.nextOffset += page.jobs.length; // raw server count: dedupe must not undercount
    state.jobs = [...state.jobs, ...fresh];
    state.total = page.total ?? state.total;
    state.hasMore = page.hasMore && page.jobs.length > 0;
    paintResults();
  } catch (err) {
    if (seq === searchSeq) {
      toast.error(err.message || "Could not load more jobs.");
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more jobs"; }
    }
  } finally {
    if (seq === searchSeq) state.loadingMore = false;
  }
}

function optionsHTML(values, current, allLabel) {
  return values.map(v => {
    const [value, label] = Array.isArray(v) ? v : [v, v || allLabel];
    return `<option value="${escape(value)}" ${current === value ? "selected" : ""}>${escape(label)}</option>`;
  }).join("");
}

function layout() {
  const jobs = state.jobs;
  const f = state.filters;
  const hasActiveFilters = Object.entries(f).some(([k, v]) => v && v !== DEFAULT_FILTERS[k]);
  return `
    <section class="section" style="background:var(--c-bg-soft)">
      <div class="container">
        <div class="mb-4">
          <div class="badge badge--brand">Browse</div>
          <h1 class="mt-2">Find your next shift</h1>
          <p class="text-muted">Filter by city, category, or keyword to find your best match.</p>
        </div>
        <div class="card" style="padding:1rem">
          <form data-filter-form class="grid jobs-filter" style="gap:.75rem;align-items:end;grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
            <div class="field" style="margin:0">
              <label>Search</label>
              <input class="input" name="q" placeholder="Job title…" value="${escape(f.q)}" />
            </div>
            <div class="field" style="margin:0">
              <label>City</label>
              <input class="input" name="city" placeholder="Sahiwal" value="${escape(f.city)}" list="city-suggestions" />${cityDatalist()}
            </div>
            <div class="field" style="margin:0">
              <label>Category</label>
              <select class="select" name="category">${optionsHTML(CATEGORIES, f.category, "All categories")}</select>
            </div>
            <div class="field" style="margin:0">
              <label>Job type</label>
              <select class="select" name="job_type">${optionsHTML(["", ...JOB_TYPES], f.job_type, "All types")}</select>
            </div>
            <div class="field" style="margin:0">
              <label>Shift</label>
              <select class="select" name="shift">${optionsHTML(["", ...SHIFTS], f.shift, "Any shift")}</select>
            </div>
            <div class="field" style="margin:0">
              <label>Min pay (Rs)</label>
              <input class="input" name="min_pay" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 300" value="${escape(f.min_pay)}" />
            </div>
            <div class="field" style="margin:0">
              <label>Sort by</label>
              <select class="select" name="sort">${optionsHTML(SORTS, f.sort)}</select>
            </div>
            <div class="flex gap-2" style="flex-wrap:wrap">
              <button class="btn btn--primary" type="submit">Search</button>
              <button class="btn btn--ghost" type="button" data-clear-filters ${hasActiveFilters ? "" : "disabled"}>Clear filters</button>
            </div>
          </form>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container" id="jobs-results">
        ${resultsHTML()}
      </div>
    </section>
  `;
}

async function runSearch(focusName) {
  const seq = ++searchSeq;
  state.loading = true;
  state.error = "";
  state.jobs = [];
  state.total = null;
  state.hasMore = false;
  syncHashQuery();
  // New filter set = new result set: go to the top of the results
  // (scroll memory for the old query stays saved under its own key).
  document.getElementById("jobs-results")?.scrollIntoView({ block: "start" });
  // Results only: the filter form (typing, focus, caret) is untouched.
  if (!paintResults()) {
    const root = document.getElementById("view-root");
    if (root) { root.innerHTML = layout(); bindJobs(); restoreJobsFocus(focusName); }
  }
  try {
    const page = await jobsVM.listPage({ ...state.filters, limit: PAGE_SIZE, offset: 0 });
    if (seq !== searchSeq) return;
    state.jobs = page.jobs; state.total = page.total; state.hasMore = page.hasMore; state.nextOffset = page.jobs.length;
  } catch (err) {
    if (seq !== searchSeq) return;
    state.jobs = [];
    state.error = err.message || "Search failed. Please try again.";
  } finally {
    if (seq === searchSeq) {
      state.loading = false;
      const onJobs = window.location.hash.replace(/^#/, "").split("?")[0] === "/jobs";
      if (onJobs && document.querySelector("[data-filter-form]")) {
        paintResults(); // form + focus preserved; no restore needed
        bindJobs();
        syncClearButton();
      }
    }
  }
}

function syncClearButton() {
  const btn = document.querySelector("[data-clear-filters]");
  if (!btn) return;
  const hasActive = Object.entries(state.filters)
    .some(([k, v]) => v && v !== DEFAULT_FILTERS[k]);
  btn.disabled = !hasActive;
}

export function bindJobs() {
  bindSaveJobButtons(document); // idempotent per button; cards repaint often
  bindShareJobButtons(document);
  const form = document.querySelector("[data-filter-form]");
  if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  // Selects apply immediately; text/number fields apply on Search/Enter.
  form.querySelectorAll("select").forEach(sel => {
    sel.addEventListener("change", () => form.requestSubmit());
  });
  form.querySelector("[data-clear-filters]")?.addEventListener("click", () => {
    state.filters = { ...DEFAULT_FILTERS };
    // Reset field values in place; never replace the form node.
    for (const [name, value] of Object.entries(DEFAULT_FILTERS)) {
      const el = form.elements.namedItem(name);
      if (el) el.value = value;
    }
    runSearch(null);
  });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    // Restore focus only when submitted from a field (Enter key); clicking
    // the Search button must not pop the mobile keyboard back open.
    const focusName = document.activeElement?.name || null;
    const fd = new FormData(form);
    state.filters = sanitizeFilters({
      q: fd.get("q"), city: fd.get("city"), category: fd.get("category"),
      sort: fd.get("sort"), job_type: fd.get("job_type"),
      shift: fd.get("shift"), min_pay: fd.get("min_pay"),
    });
    runSearch(focusName);
  });
}

function renderList(jobs) {
  if (!jobs.length) {
    return `<div class="empty"><div class="empty__icon">📭</div><h3>No jobs found</h3><p>Try changing your filters or check back later.</p></div>`;
  }
  const countLabel = state.total != null
    ? `Showing ${jobs.length} of ${state.total} job${state.total === 1 ? "" : "s"}`
    : `Showing ${jobs.length} job${jobs.length === 1 ? "" : "s"}${state.hasMore ? "+" : ""}`;
  return `<p class="text-muted text-sm mb-4">${countLabel}</p>
    <div class="grid grid--3">${jobs.map(jobCardHTML).join("")}</div>
    ${state.hasMore ? `<div class="text-center mt-6"><button class="btn btn--ghost" data-jobs-load-more>Load more jobs</button></div>` : ""}`;
}

// --- Deadline -----------------------------------------------------------
// deadline is "YYYY-MM-DD" (or null); is_expired is backend truth, with
// a local date check as backstop for stale payloads.
export function parseDeadline(job) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(job?.deadline || ""));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1
    && d.getDate() === Number(m[3]) ? d : null;
}

export function daysLeft(job) {
  const deadline = String(job?.deadline || "").slice(0, 10);
  if (!parseDeadline(job)) return null;
  // Compare calendar dates in Pakistan time, so "Expired" vs
  // "Apply by / Last day" never flips early/late in another timezone.
  const toDays = (s) => {
    const [y, m, d] = s.split("-").map(Number);
    return Date.UTC(y, m - 1, d) / 86400000;
  };
  return Math.round(toDays(deadline) - toDays(todayPKT()));
}

export function isJobExpired(job) {
  if (typeof job?.is_expired === "boolean") return job.is_expired; // backend truth
  const left = daysLeft(job);
  return left !== null && left < 0;
}

export function formatDeadline(job) {
  const d = parseDeadline(job);
  if (!d) return "";
  const opts = { day: "numeric", month: "short" };
  if (d.getFullYear() !== Number(todayPKT().slice(0, 4))) opts.year = "numeric";
  return d.toLocaleDateString("en-GB", opts); // "12 Jan"
}

export function deadlineHtml(job) {
  const label = formatDeadline(job);
  if (isJobExpired(job)) {
    return `<span class="badge badge--rose">Expired</span>${label ? ` <span class="text-muted text-sm">Apply by ${escape(label)}</span>` : ""}`;
  }
  if (!label) return "";
  const left = daysLeft(job);
  const chip = left === 0 ? `<span class="badge badge--amber">Last day</span>`
    : left === 1 ? `<span class="badge badge--amber">1 day left</span>`
    : left !== null && left <= 3 ? `<span class="badge badge--amber">${left} days left</span>`
    : left !== null ? `<span class="badge badge--slate">${left} days left</span>` : "";
  return `<span class="text-sm">📅 Apply by ${escape(label)}</span>${chip ? " " + chip : ""}`;
}

// --- Share --------------------------------------------------------------
export function shareJobButtonHTML(job, { size = "sm" } = {}) {
  return `<button type="button" class="btn btn--ghost btn--${size}"
    data-share-job="${escape(job.id)}" data-share-title="${escape(job.title || "Job")}"
    title="Share this job">↗ Share</button>`;
}

const shareInFlight = new Set();
export function bindShareJobButtons(root = document) {
  root.querySelectorAll("[data-share-job]").forEach(btn => {
    if (btn.dataset.boundShare === "1") return;
    btn.dataset.boundShare = "1";
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const shareKey = String(btn.dataset.shareJob);
      if (btn.disabled || shareInFlight.has(shareKey)) return; // double-click guard
      shareInFlight.add(shareKey);
      btn.disabled = true;
      try { await shareJob(btn); }
      finally {
        shareInFlight.delete(shareKey);
        if (btn.isConnected) btn.disabled = false;
      }
    });
  });
}

async function shareJob(btn) {
      const url = `${window.location.origin}${window.location.pathname}#/jobs/${btn.dataset.shareJob}`;
      const title = btn.dataset.shareTitle || "Job on ShiftHub";
      if (navigator.share) {
        try {
          await navigator.share({ title, text: `${title} on ShiftHub`, url });
          return;
        } catch (err) {
          if (err && err.name === "AbortError") return; // user dismissed
          // fall through to copy
        }
      }
      if (await copyText(url)) toast.success("Link copied");
      else toast.error("Could not copy the link — copy it from the address bar.");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* clipboard API needs a secure context; try the old way */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

// --- Cards --------------------------------------------------------------
export function employerLinkHTML(job) {
  const name = job.company_name || job.employer_name || "Employer";
  // Admins only use the Admin Panel: no employer-profile leak links.
  if (!job.employer_id || session.user?.role === "admin" || session.user?.is_suspended) return escape(name);
  return `<a href="#/employers/${escape(job.employer_id)}" style="color:inherit">${escape(name)}</a>`;
}

export function jobCardHTML(j) {
  // Not an <a> wrapper: the save/share toggles are <button>s, which must
  // not nest inside a link. Title + View job carry the navigation.
  const expired = isJobExpired(j);
  const deadline = deadlineHtml(j);
  return `
    <div class="card card--hover" style="display:flex;flex-direction:column;height:100%${expired ? ";opacity:.75" : ""}">
      <div class="card__head">
        <div style="display:flex;gap:.6rem;align-items:flex-start;min-width:0">
          ${avatarHtml(j, { size: 40 })}
          <div style="min-width:0">
            <div class="card__title">${session.user?.role === "admin" ? escape(j.title) : `<a href="#/jobs/${escape(j.id)}" style="color:inherit;text-decoration:none">${escape(j.title)}</a>`}</div>
            <div class="text-muted text-sm">${employerLinkHTML(j)}</div>
            <div class="mt-2">${verificationBadge(j.employer_verification_status)}</div>
          </div>
        </div>
        <span class="badge badge--brand">${escape(j.job_type || "Part-time")}</span>
      </div>
      <p style="font-size:.9rem;margin:.5rem 0">${escape(truncate(j.description || "", 110))}</p>
      <div class="card__meta">
        <span>📍 ${escape(j.city)}</span>
        <span>💰 ${escape(j.payLabel || j.pay || "Negotiable")}</span>
        ${j.shift ? `<span>⏰ ${escape(j.shift)}</span>` : ""}
      </div>
      ${deadline ? `<div class="mt-2">${deadline}</div>` : ""}
      ${j.skillsList?.length ? `<div class="chip-list mt-2">${j.skillsList.slice(0,4).map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>` : ""}
      <div class="flex gap-2 mt-4" style="margin-top:auto;padding-top:1rem;flex-wrap:wrap">
        <a href="#/jobs/${escape(j.id)}" class="btn btn--soft btn--sm">View job</a>
        ${saveJobButtonHTML(j)}
        ${shareJobButtonHTML(j)}
      </div>
    </div>`;
}

function renderSkeletons() {
  return `<div class="grid grid--3">${Array.from({ length: 6 }).map(() => `
    <div class="card">
      <div class="sk sk--line" style="width:60%"></div>
      <div class="sk sk--line short"></div>
      <div class="sk sk--line" style="margin-top:1rem"></div>
      <div class="sk sk--line" style="width:80%"></div>
    </div>`).join("")}</div>`;
}

function escape(s) { return String(s ?? "").replace(/[&<>\"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c])); }
function truncate(s, n) { const text = String(s ?? ""); return text.length > n ? text.slice(0, n) + "…" : text; }
function restoreJobsFocus(name) {
  if (!name) return;
  const el = document.querySelector(`[data-filter-form] [name="${name}"]`);
  if (el) { el.focus(); const v = el.value; try { el.setSelectionRange(v.length, v.length); } catch {} }
}
