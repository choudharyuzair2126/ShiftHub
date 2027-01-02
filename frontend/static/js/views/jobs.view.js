import { cityDatalist } from "../core/cities.js";
import { toast } from "../core/toast.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { avatarHtml } from "./avatar.view.js";
import { session } from "../core/store.js";
import { icons } from "../core/icons.js";
import { todayPKT } from "../core/format.js";

// Shared job-row helpers (also used by home, job detail similar-jobs,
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
    return `<div class="empty sh-empty">${emptyArt("error")}<h3>Could not load jobs</h3><p>${escape(state.error)}</p><p>Check your connection and try searching again.</p><div class="sh-empty__cta"><button type="button" class="btn btn--primary" data-jobs-retry>${icons.search} Try again</button></div></div>`;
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
  const f = state.filters;
  const hasActiveFilters = Object.entries(f).some(([k, v]) => v && v !== DEFAULT_FILTERS[k]);
  return `
    <section class="sh-jobs">
      <div class="container">
        <header class="sh-jobs__head">
          <div class="sh-jobs__head-main">
            <p class="sh-eyebrow">Browse jobs</p>
            <h1>Part-time jobs near you</h1>
            <p class="sh-jobs__lead">Every listing is checked by an admin before it goes live. Filter by city, shift and pay to find work that fits around your classes.</p>
          </div>
          <ul class="sh-jobs__trust">
            <li>${icons.shield}<span><b>Admin-checked</b> listings only</span></li>
            <li>${icons.check}<span><b>Verified Employer</b> badge = business identity reviewed</span></li>
            <li>${icons.alert}<span><b>Not Verified</b> = identity not reviewed yet — take care</span></li>
          </ul>
        </header>

        <div class="sh-jobs__layout">
          <aside class="sh-rail${hasActiveFilters ? "" : " is-collapsed"}" aria-label="Job filters">
            <div class="sh-rail__head">
              <h2>Filters</h2>
              <button type="button" class="sh-rail__toggle" data-filter-toggle aria-expanded="${hasActiveFilters ? "true" : "false"}">
                <span>Filters${hasActiveFilters ? " (on)" : ""}</span><span data-filter-toggle-label>${hasActiveFilters ? "Hide" : "Show"}</span>
              </button>
            </div>
            <div class="sh-rail__chips" data-active-chips>${activeChipsHTML()}</div>
            <form data-filter-form onsubmit="return false" class="sh-rail__form">
              <div class="field">
                <label for="jobs-q">Search by keyword</label>
                <div class="sh-search">${icons.search}<input class="input" id="jobs-q" name="q" placeholder="Job title, shop, skill…" value="${escape(f.q)}" /></div>
              </div>
              <div class="field">
                <label for="jobs-city">City</label>
                <input class="input" id="jobs-city" name="city" placeholder="Your city" value="${escape(f.city)}" list="city-suggestions" />${cityDatalist()}
              </div>
              <div class="field">
                <label for="jobs-category">Category</label>
                <select class="select" id="jobs-category" name="category">${optionsHTML(CATEGORIES, f.category, "All categories")}</select>
              </div>
              <div class="field">
                <label for="jobs-type">Job type</label>
                <select class="select" id="jobs-type" name="job_type">${optionsHTML(["", ...JOB_TYPES], f.job_type, "All types")}</select>
              </div>
              <div class="field">
                <label for="jobs-shift">Shift</label>
                <select class="select" id="jobs-shift" name="shift">${optionsHTML(["", ...SHIFTS], f.shift, "Any shift")}</select>
              </div>
              <div class="field">
                <label for="jobs-min-pay">Minimum pay (Rs)</label>
                <input class="input" id="jobs-min-pay" name="min_pay" type="number" min="0" step="any" inputmode="decimal" placeholder="e.g. 300" value="${escape(f.min_pay)}" />
              </div>
              <div class="field">
                <label for="jobs-sort">Sort by</label>
                <select class="select" id="jobs-sort" name="sort">${optionsHTML(SORTS, f.sort)}</select>
              </div>
              <div class="sh-rail__actions">
                <button class="btn btn--primary" type="submit">${icons.search} Search</button>
                <button class="btn btn--ghost" type="button" data-clear-filters ${hasActiveFilters ? "" : "disabled"}>Clear filters</button>
              </div>
            </form>
          </aside>

          <div class="sh-jobs__main" id="jobs-results">
            ${resultsHTML()}
          </div>
        </div>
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
    if (value) chips.push(`<span class="sh-chip-active">${icon}<b>${escape(label)}</b> ${escape(value)}</span>`);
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

// Flat icon disc for empty/error states (no illustration, no emoji).
function emptyArt(kind = "search") {
  const icon = kind === "error" ? icons.alert : kind === "briefcase" ? icons.briefcase : icons.search;
  return `<div class="empty__icon sh-empty__icon${kind === "error" ? " sh-empty__icon--error" : ""}">${icon}</div>`;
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
      const card = toggle.closest(".sh-rail");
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
      ? `<div class="empty sh-empty">${emptyArt("search")}<h3>No jobs match those filters</h3><p>Try a nearby city, a lower minimum pay, or clear the filters to see everything that is live right now.</p><div class="sh-empty__cta"><button type="button" class="btn btn--primary" data-jobs-clear-empty>${icons.x} Clear filters</button></div></div>`
      : `<div class="empty sh-empty">${emptyArt("briefcase")}<h3>No jobs are live right now</h3><p>New jobs appear here after an admin has checked and published them. Check back soon, or post a job if you are hiring.</p><div class="sh-empty__cta">${session.user ? `<a href="#/dashboard" class="btn btn--primary">${icons.briefcase} Open dashboard</a>` : `<a href="#/login" class="btn btn--primary">${icons.briefcase} Sign in</a>`}</div></div>`;
  }
  const countLabel = state.total != null
    ? `Showing ${jobs.length} of ${state.total} job${state.total === 1 ? "" : "s"}`
    : `Showing ${jobs.length} job${jobs.length === 1 ? "" : "s"}${state.hasMore ? "+" : ""}`;
  return `<div class="sh-jobs__toolbar"><p class="sh-jobs__count">${countLabel}</p><span class="sh-jobs__checked">${icons.shield} Admin-checked before going live</span></div>
    <div class="sh-job-list">${jobs.map(jobCardHTML).join("")}</div>
    ${state.hasMore ? `<div class="sh-load-more"><button class="btn btn--ghost" data-jobs-load-more>Load more jobs</button></div>` : ""}`;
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
    return `<span class="job-deadline sh-deadline sh-deadline--expired">${icons.calendar}<span class="badge badge--rose">Expired</span>${label ? `<span>Apply by ${escape(label)}</span>` : ""}</span>`;
  }
  if (!label) return "";
  const left = daysLeft(job);
  const chip = left === 0 ? `<span class="badge badge--amber">Last day</span>`
    : left === 1 ? `<span class="badge badge--amber">1 day left</span>`
    : left !== null && left <= 3 ? `<span class="badge badge--amber">${left} days left</span>`
    : left !== null ? `<span class="badge badge--slate">${left} days left</span>` : "";
  return `<span class="job-deadline sh-deadline">${icons.calendar}<span>Apply by ${escape(label)}</span>${chip}</span>`;
}

// --- Share --------------------------------------------------------------
export function shareJobButtonHTML(job, { size = "sm" } = {}) {
  return `<button type="button" class="btn btn--ghost btn--${size} job-action-btn job-action-btn--share sh-action-btn"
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
  return `<a class="employer-link sh-employer-link" href="#/employers/${escape(job.employer_id)}">${escape(name)}</a>`;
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
  // A list row, not a card and not an <a> wrapper: the save/share
  // toggles are <button>s, which must not nest inside a link.
  // Title + View job carry the navigation.
  const expired = isJobExpired(j);
  const deadline = deadlineHtml(j);
  const posted = postedLabel(j);
  const skills = j.skillsList || [];
  return `
    <article class="sh-job-row${expired ? " sh-job-row--expired" : ""}" data-category="${escape(categorySlug(j.category))}">
      <span class="sh-job-row__avatar">${avatarHtml(j, { size: 48 })}</span>
      <div class="sh-job-row__main">
        <div class="sh-job-row__tags">
          ${j.category ? `<span class="badge badge--cat">${escape(j.category)}</span>` : ""}
          <span class="badge badge--brand">${escape(j.job_type || "Part-time")}</span>
          ${posted ? `<span class="sh-job-row__posted">${escape(posted)}</span>` : ""}
        </div>
        <h3 class="sh-job-row__title">${session.user?.role === "admin" ? escape(j.title) : `<a href="#/jobs/${escape(j.id)}">${escape(j.title)}</a>`}</h3>
        <p class="sh-job-row__company">${employerLinkHTML(j)} ${verificationBadge(j.employer_verification_status)}</p>
        <p class="sh-job-row__meta">
          <span>${icons.pin}${escape(j.city)}${j.category ? ` · ${escape(j.category)}` : ""}</span>
          ${j.shift ? `<span>${icons.clock}${escape(j.shift)}</span>` : ""}
        </p>
        ${j.description ? `<p class="sh-job-row__desc">${escape(truncate(j.description, 140))}</p>` : ""}
        ${skills.length ? `<div class="chip-list sh-job-row__skills">${skills.slice(0,4).map(s => `<span class="chip">${escape(s)}</span>`).join("")}${skills.length > 4 ? `<span class="chip chip--more">+${skills.length - 4} more</span>` : ""}</div>` : ""}
      </div>
      <div class="sh-job-row__side">
        <p class="sh-job-row__pay">${icons.wallet}<span>${escape(j.payLabel || j.pay || "Negotiable")}</span></p>
        ${deadline ? `<div class="sh-job-row__deadline">${deadline}</div>` : ""}
        <div class="sh-job-row__actions">
          <a href="#/jobs/${escape(j.id)}" class="btn btn--primary btn--sm">View job ${icons.arrowRight}</a>
          ${saveJobButtonHTML(j)}
          ${shareJobButtonHTML(j)}
        </div>
      </div>
    </article>`;
}

function renderSkeletons() {
  return `<div class="sh-job-list" aria-hidden="true">${Array.from({ length: 6 }).map(() => `
    <div class="sh-job-row sh-job-row--skeleton">
      <div class="sk sk--avatar"></div>
      <div class="sh-job-row__main">
        <div class="sk sk--line" style="width:34%"></div>
        <div class="sk sk--line" style="width:68%"></div>
        <div class="sk sk--line short"></div>
        <div class="sk sk--line" style="width:84%;margin-bottom:0"></div>
      </div>
      <div class="sh-job-row__side">
        <div class="sk sk--line" style="width:90px"></div>
        <div class="sk sk--line" style="width:120px;margin-bottom:0"></div>
      </div>
    </div>`).join("")}</div>`;
}

function escape(s) { return String(s ?? "").replace(/[&<>\"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c])); }
function truncate(s, n) { return s.length > n ? s.slice(0, n) + "…" : s; }
function restoreJobsFocus(name) {
  if (!name) return;
  const el = document.querySelector(`[data-filter-form] [name="${name}"]`);
  if (el) { el.focus(); const v = el.value; try { el.setSelectionRange(v.length, v.length); } catch {} }
}
