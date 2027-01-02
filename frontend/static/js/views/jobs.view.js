import { cityDatalist } from "../core/cities.js";
import { toast } from "../core/toast.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { session } from "../core/store.js";
import { icons } from "../core/icons.js";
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
                total: null, hasMore: false, loadingMore: false };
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
      state.jobs = page.jobs; state.total = page.total; state.hasMore = page.hasMore;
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
  bindEmptyCtas(el);
  el.querySelector("[data-jobs-load-more]")?.addEventListener("click", loadMoreJobs);
  return true;
}

function resultsHTML() {
  if (state.loading) return renderSkeletons();
  if (state.error) {
    return `<div class="empty jobs-empty">${emptyArt("error")}<h3>Could not load jobs</h3><p>${escape(state.error)}</p><p>Check your connection and try searching again.</p><div class="jobs-empty__cta"><button type="button" class="btn btn--primary" data-jobs-retry>${icons.search} Try again</button></div></div>`;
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
      { ...state.filters, limit: PAGE_SIZE, offset: state.jobs.length });
    if (seq !== searchSeq) return;
    const seen = new Set(state.jobs.map(j => String(j.id)));
    const fresh = page.jobs.filter(j => !seen.has(String(j.id)));
    state.jobs = [...state.jobs, ...fresh];
    state.total = page.total ?? state.total;
    state.hasMore = page.hasMore && fresh.length > 0;
    paintResults();
  } catch (err) {
    if (seq === searchSeq) {
      toast.error(err.message || "Could not load more jobs.");
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more jobs"; }
    }
  } finally {
    state.loadingMore = false;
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
    <section class="jobs-head">
      <div class="container">
        <div class="jobs-hero">
          <span class="jobs-hero__orb jobs-hero__orb--a" aria-hidden="true"></span>
          <span class="jobs-hero__orb jobs-hero__orb--b" aria-hidden="true"></span>
          <div class="pg-eyebrow">Browse jobs</div>
          <h1>Part-time jobs <span class="jobs-hero__hl">near you</span></h1>
          <p class="jobs-hero__lead">Every listing here has been checked by an admin before going live. Filter by city, shift and pay to find work that fits around your classes. A Verified Employer badge means the business identity was reviewed; Not Verified means it has not been yet.</p>
          <div class="jobs-hero__trust">
            <span>${icons.shield} Admin-checked listings</span>
            <span>${icons.check} Verified Employer badges</span>
            <span>${icons.clock} Shifts that fit your classes</span>
          </div>
        </div>
        <div class="card jobs-filter-card${hasActiveFilters ? "" : " is-collapsed"}">
          <div class="jobs-filter__head">
            <span class="jobs-filter__head-icon">${icons.search}</span>
            <div>
              <h2>Find your shift</h2>
              <p>Search by keyword, then narrow by city, category, shift and pay.</p>
            </div>
            <div class="jobs-active-chips" data-active-chips>${activeChipsHTML()}</div>
          </div>
          <button type="button" class="jobs-filter-toggle" data-filter-toggle aria-expanded="${hasActiveFilters ? "true" : "false"}">
            <span>Filters${hasActiveFilters ? " (on)" : ""}</span><span data-filter-toggle-label>${hasActiveFilters ? "Hide" : "Show"}</span>
          </button>
          <form data-filter-form onsubmit="return false" class="jobs-filter">
            <div class="field jobs-filter__search jobs-field--search">
              <label for="jobs-q">Search by keyword</label>
              <div class="jobs-search-wrap">${icons.search}<input class="input" id="jobs-q" name="q" placeholder="Job title, shop, skill…" value="${escape(f.q)}" /></div>
            </div>
            <div class="field jobs-field--city">
              <label for="jobs-city">City</label>
              <input class="input" id="jobs-city" name="city" placeholder="Your city" value="${escape(f.city)}" list="city-suggestions" />${cityDatalist()}
            </div>
            <div class="field jobs-field--category">
              <label for="jobs-category">Category</label>
              <select class="select" id="jobs-category" name="category">${optionsHTML(CATEGORIES, f.category, "All categories")}</select>
            </div>
            <div class="field jobs-field--type">
              <label for="jobs-type">Job type</label>
              <select class="select" id="jobs-type" name="job_type">${optionsHTML(["", ...JOB_TYPES], f.job_type, "All types")}</select>
            </div>
            <div class="field jobs-field--shift">
              <label for="jobs-shift">Shift</label>
              <select class="select" id="jobs-shift" name="shift">${optionsHTML(["", ...SHIFTS], f.shift, "Any shift")}</select>
            </div>
            <div class="field jobs-field--pay">
              <label for="jobs-min-pay">Minimum pay (Rs)</label>
              <input class="input" id="jobs-min-pay" name="min_pay" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 300" value="${escape(f.min_pay)}" />
            </div>
            <div class="field jobs-field--sort">
              <label for="jobs-sort">Sort by</label>
              <select class="select" id="jobs-sort" name="sort">${optionsHTML(SORTS, f.sort)}</select>
            </div>
            <div class="jobs-filter__actions">
              <button class="btn btn--primary" type="submit">${icons.search} Search</button>
              <button class="btn btn--ghost" type="button" data-clear-filters ${hasActiveFilters ? "" : "disabled"}>Clear filters</button>
            </div>
          </form>
        </div>
      </div>
    </section>

    <section class="jobs-results-section">
      <div class="container" id="jobs-results">
        ${resultsHTML()}
      </div>
    </section>
  `;
}

// Presentation-only chips mirroring the applied filters (state.filters
// is the single source of truth; chips never mutate it).
function activeChipsHTML() {
  const f = state.filters;
  const chips = [];
  const add = (icon, label, value) => {
    if (value) chips.push(`<span class="jobs-active-chip">${icon}<b>${escape(label)}</b> ${escape(value)}</span>`);
  };
  add(icons.search, "Search", f.q);
  add(icons.pin, "City", f.city);
  add(icons.briefcase, "Category", f.category);
  add(icons.doc, "Type", f.job_type);
  add(icons.clock, "Shift", f.shift);
  add(icons.wallet, "Min pay", f.min_pay ? `Rs ${f.min_pay}` : "");
  if (f.sort && f.sort !== DEFAULT_FILTERS.sort) {
    add(icons.arrowRight, "Sort", SORTS.find(([v]) => v === f.sort)?.[1] || f.sort);
  }
  return chips.join("");
}

function syncActiveChips() {
  const el = document.querySelector("[data-active-chips]");
  if (el) el.innerHTML = activeChipsHTML();
}

// Empty-state CTAs reuse the existing filter controls: "Clear filters"
// clicks the real clear button, "Try again" resubmits the real form.
function bindEmptyCtas(root = document) {
  root.querySelectorAll("[data-jobs-clear-empty]").forEach(btn => {
    if (btn.dataset.boundEmpty === "1") return;
    btn.dataset.boundEmpty = "1";
    btn.addEventListener("click", () => {
      document.querySelector("[data-clear-filters]")?.click();
    });
  });
  root.querySelectorAll("[data-jobs-retry]").forEach(btn => {
    if (btn.dataset.boundEmpty === "1") return;
    btn.dataset.boundEmpty = "1";
    btn.addEventListener("click", () => {
      document.querySelector("[data-filter-form]")?.requestSubmit();
    });
  });
}

// Illustrated empty state (decorative SVG scene, no emoji).
function emptyArt(kind = "search") {
  const accent = kind === "error" ? "#f97316" : "#7c3aed";
  return `<svg class="jobs-empty__art" viewBox="0 0 260 150" fill="none" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="vj-empty-brand" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#4f46e5"/><stop offset=".55" stop-color="#7c3aed"/><stop offset="1" stop-color="#14b8a6"/>
      </linearGradient>
      <linearGradient id="vj-empty-warm" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#f97316"/><stop offset="1" stop-color="#ec4899"/>
      </linearGradient>
    </defs>
    <circle cx="216" cy="30" r="17" fill="url(#vj-empty-warm)" opacity=".9"/>
    <circle cx="38" cy="118" r="10" fill="#06b6d4" opacity=".75"/>
    <circle cx="232" cy="112" r="7" fill="#14b8a6" opacity=".8"/>
    <rect x="52" y="26" width="156" height="102" rx="16" fill="url(#vj-empty-brand)"/>
    <rect x="52" y="26" width="156" height="102" rx="16" fill="white" opacity=".08"/>
    <rect x="70" y="46" width="74" height="11" rx="5.5" fill="white" opacity=".92"/>
    <rect x="70" y="66" width="104" height="8" rx="4" fill="white" opacity=".55"/>
    <rect x="70" y="82" width="88" height="8" rx="4" fill="white" opacity=".4"/>
    <rect x="70" y="102" width="52" height="14" rx="7" fill="url(#vj-empty-warm)"/>
    <circle cx="176" cy="98" r="27" fill="white" opacity=".16"/>
    <circle cx="176" cy="98" r="21" stroke="white" stroke-width="6"/>
    <path d="M191 113l18 18" stroke="${accent}" stroke-width="9" stroke-linecap="round"/>
    <path d="M166 98h20M176 88v20" stroke="white" stroke-width="5" stroke-linecap="round" opacity=".9"/>
  </svg>`;
}

async function runSearch(focusName) {
  const seq = ++searchSeq;
  state.loading = true;
  state.error = "";
  state.jobs = [];
  state.total = null;
  state.hasMore = false;
  syncHashQuery();
  syncClearButton();
  // Results only: the filter form (typing, focus, caret) is untouched.
  if (!paintResults()) {
    const root = document.getElementById("view-root");
    if (root) { root.innerHTML = layout(); bindJobs(); restoreJobsFocus(focusName); }
  }
  try {
    const page = await jobsVM.listPage({ ...state.filters, limit: PAGE_SIZE, offset: 0 });
    if (seq !== searchSeq) return;
    state.jobs = page.jobs; state.total = page.total; state.hasMore = page.hasMore;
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
  syncActiveChips();
  const btn = document.querySelector("[data-clear-filters]");
  if (!btn) return;
  const hasActive = Object.entries(state.filters)
    .some(([k, v]) => v && v !== DEFAULT_FILTERS[k]);
  btn.disabled = !hasActive;
}

export function bindJobs() {
  bindSaveJobButtons(document); // idempotent per button; cards repaint often
  bindShareJobButtons(document);
  bindEmptyCtas(document);
  // Mobile filter collapse (the toggle is hidden on wider screens,
  // where the form is always shown regardless of is-collapsed).
  const toggle = document.querySelector("[data-filter-toggle]");
  if (toggle && toggle.dataset.bound !== "1") {
    toggle.dataset.bound = "1";
    toggle.addEventListener("click", () => {
      const card = toggle.closest(".jobs-filter-card");
      const collapsed = card?.classList.toggle("is-collapsed");
      toggle.setAttribute("aria-expanded", String(!collapsed));
      const label = toggle.querySelector("[data-filter-toggle-label]");
      if (label) label.textContent = collapsed ? "Show" : "Hide";
    });
  }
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
    const filtered = Object.entries(state.filters)
      .some(([k, v]) => v && v !== DEFAULT_FILTERS[k]);
    return filtered
      ? `<div class="empty jobs-empty">${emptyArt("search")}<h3>No jobs match those filters</h3><p>Try a nearby city, a lower minimum pay, or clear the filters to see everything that is live right now.</p><div class="jobs-empty__cta"><button type="button" class="btn btn--primary" data-jobs-clear-empty>${icons.x} Clear filters</button></div></div>`
      : `<div class="empty jobs-empty">${emptyArt("briefcase")}<h3>No jobs are live right now</h3><p>New jobs appear here after an admin has checked and published them. Check back soon, or post a job if you are hiring.</p><div class="jobs-empty__cta">${session.user ? `<a href="#/dashboard" class="btn btn--primary">${icons.briefcase} Open dashboard</a>` : `<a href="#/login" class="btn btn--primary">${icons.briefcase} Sign in</a>`}</div></div>`;
  }
  const countLabel = state.total != null
    ? `Showing ${jobs.length} of ${state.total} job${state.total === 1 ? "" : "s"}`
    : `Showing ${jobs.length} job${jobs.length === 1 ? "" : "s"}${state.hasMore ? "+" : ""}`;
  return `<div class="jobs-countbar"><span class="jobs-countbar__icon">${icons.briefcase}</span><p class="jobs-count">${countLabel}</p><span class="jobs-countbar__hint">${icons.shield} Admin-checked before going live</span></div>
    <div class="job-grid">${jobs.map(jobCardHTML).join("")}</div>
    ${state.hasMore ? `<div class="jobs-load-more-wrap"><button class="btn jobs-load-more" data-jobs-load-more>Load more jobs</button></div>` : ""}`;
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
    return `<span class="job-deadline job-deadline--expired">${icons.calendar}<span class="badge badge--rose">Expired</span>${label ? `<span>Apply by ${escape(label)}</span>` : ""}</span>`;
  }
  if (!label) return "";
  const left = daysLeft(job);
  const chip = left === 0 ? `<span class="badge badge--amber">Last day</span>`
    : left === 1 ? `<span class="badge badge--amber">1 day left</span>`
    : left !== null && left <= 3 ? `<span class="badge badge--amber">${left} days left</span>`
    : left !== null ? `<span class="badge badge--slate">${left} days left</span>` : "";
  return `<span class="job-deadline">${icons.calendar}<span>Apply by ${escape(label)}</span>${chip}</span>`;
}

// --- Share --------------------------------------------------------------
export function shareJobButtonHTML(job, { size = "sm" } = {}) {
  return `<button type="button" class="btn btn--ghost btn--${size} job-action-btn job-action-btn--share"
    data-share-job="${escape(job.id)}" data-share-title="${escape(job.title || "Job")}"
    aria-label="Share this job" title="Share this job">${icons.arrowRight} Share</button>`;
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
  return `<a class="employer-link" href="#/employers/${escape(job.employer_id)}">${escape(name)}</a>`;
}

function categorySlug(category) {
  return String(category || "general").toLowerCase().replace(/[^a-z]/g, "") || "general";
}

function postedLabel(job) {
  const raw = String(job?.created_at || "");
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) return "";
  const opts = { day: "numeric", month: "short" };
  if (d.getFullYear() !== Number(todayPKT().slice(0, 4))) opts.year = "numeric";
  return `Posted ${d.toLocaleDateString("en-GB", opts)}`;
}

export function jobCardHTML(j) {
  // Not an <a> wrapper: the save/share toggles are <button>s, which must
  // not nest inside a link. Title + View job carry the navigation.
  const expired = isJobExpired(j);
  const deadline = deadlineHtml(j);
  const posted = postedLabel(j);
  const skills = j.skillsList || [];
  return `
    <article class="card card--hover job-card${expired ? " job-card--expired" : ""}" data-category="${escape(categorySlug(j.category))}">
      <div class="job-card__strip">
        ${j.category ? `<span class="badge badge--cat">${escape(j.category)}</span>` : ""}
        <span class="badge badge--brand">${escape(j.job_type || "Part-time")}</span>
        ${posted ? `<span class="job-card__posted">${icons.calendar}${escape(posted)}</span>` : ""}
      </div>
      <div class="card__head">
        <div class="job-card__who">
          <span class="job-card__avatar">${avatarHtml(j, { size: 48 })}</span>
          <div style="min-width:0">
            <div class="card__title job-card__title">${session.user?.role === "admin" ? escape(j.title) : `<a href="#/jobs/${escape(j.id)}">${escape(j.title)}</a>`}</div>
            <div class="job-card__company">${employerLinkHTML(j)}</div>
            <div class="job-card__badge">${verificationBadge(j.employer_verification_status)}</div>
          </div>
        </div>
      </div>
      ${j.description ? `<p class="job-card__desc">${escape(truncate(j.description, 140))}</p>` : ""}
      <ul class="job-card__facts">
        <li class="job-card__pay">${icons.wallet}<span>${escape(j.payLabel || j.pay || "Negotiable")}</span></li>
        <li class="job-card__fact--city">${icons.pin}<span>${escape(j.city)}${j.category ? ` · ${escape(j.category)}` : ""}</span></li>
        ${j.shift ? `<li class="job-card__fact--shift">${icons.clock}<span>${escape(j.shift)}</span></li>` : ""}
      </ul>
      ${deadline ? `<div class="job-card__deadline">${deadline}</div>` : ""}
      ${skills.length ? `<div class="chip-list">${skills.slice(0,4).map(s => `<span class="chip">${escape(s)}</span>`).join("")}${skills.length > 4 ? `<span class="chip chip--more">+${skills.length - 4} more</span>` : ""}</div>` : ""}
      <div class="job-card__foot">
        <a href="#/jobs/${escape(j.id)}" class="btn btn--primary btn--sm job-card__view">View job ${icons.arrowRight}</a>
        ${saveJobButtonHTML(j)}
        ${shareJobButtonHTML(j)}
      </div>
    </article>`;
}

function renderSkeletons() {
  return `<div class="job-grid">${Array.from({ length: 6 }).map(() => `
    <div class="card job-card job-card--skeleton" aria-hidden="true">
      <div class="job-card__strip"><div class="sk sk--line" style="width:38%;margin:0"></div></div>
      <div class="job-card__who">
        <div class="sk sk--avatar"></div>
        <div style="flex:1;min-width:0">
          <div class="sk sk--line" style="width:72%"></div>
          <div class="sk sk--line short"></div>
        </div>
      </div>
      <div class="sk sk--line" style="margin-top:1rem"></div>
      <div class="sk sk--line" style="width:84%"></div>
      <div class="sk sk--line" style="width:56%;margin-top:1rem"></div>
    </div>`).join("")}</div>`;
}

function escape(s) { return String(s ?? "").replace(/[&<>\"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c])); }
function truncate(s, n) { return s.length > n ? s.slice(0, n) + "…" : s; }
function restoreJobsFocus(name) {
  if (!name) return;
  const el = document.querySelector(`[data-filter-form] [name="${name}"]`);
  if (el) { el.focus(); const v = el.value; try { el.setSelectionRange(v.length, v.length); } catch {} }
}
