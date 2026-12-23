import { cityDatalist } from "../core/cities.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";

const state = { filters: { city: "", category: "", q: "" }, jobs: [], loading: true, error: "" };
let searchSeq = 0;

// Logout / session change: filters and results must not carry over.
export function clearJobsState() {
  searchSeq++;
  state.filters = { city: "", category: "", q: "" };
  state.jobs = [];
  state.loading = true;
  state.error = "";
}

export async function jobsView() {
  const seq = ++searchSeq; // a filter submit during load supersedes this
  state.loading = true;
  state.error = "";
  const root = document.getElementById("view-root");
  if (root) { root.innerHTML = layout(); bindJobs(); } // bind NOW (H3): form must never native-submit during load
  try {
    const jobs = await jobsVM.list(state.filters);
    if (seq === searchSeq) state.jobs = jobs;
  } catch (err) {
    if (seq === searchSeq) {
      state.jobs = [];
      state.error = err.message || "Could not load jobs. Please try again.";
    }
  }
  if (seq === searchSeq) {
    state.loading = false;
    // Paint in place too: the boot path discards the returned HTML, so
    // without this the skeleton (and its form) would stay forever.
    const onJobs = window.location.hash.replace(/^#/, "").split("?")[0] === "/jobs";
    const r = document.getElementById("view-root");
    if (onJobs && r && r.isConnected && document.querySelector("[data-filter-form]")) {
      r.innerHTML = layout();
      bindJobs();
    }
  }
  return layout();
}

function layout() {
  const jobs = state.jobs;
  return `
    <section class="section" style="background:var(--c-bg-soft)">
      <div class="container">
        <div class="mb-4">
          <div class="badge badge--brand">Browse</div>
          <h1 class="mt-2">Find your next shift</h1>
          <p class="text-muted">Filter by city, category, or keyword to find your best match.</p>
        </div>
        <div class="card" style="padding:1rem">
          <form data-filter-form onsubmit="return false" class="grid jobs-filter" style="gap:.75rem;align-items:end">
            <div class="field" style="margin:0">
              <label>Search</label>
              <input class="input" name="q" placeholder="Job title…" value="${escape(state.filters.q)}" />
            </div>
            <div class="field" style="margin:0">
              <label>City</label>
              <input class="input" name="city" placeholder="Sahiwal" value="${escape(state.filters.city)}" list="city-suggestions" />${cityDatalist()}
            </div>
            <div class="field" style="margin:0">
              <label>Category</label>
              <select class="select" name="category">
                ${["", "General", "Cafe", "Restaurant", "Retail", "Tutoring", "Delivery", "Office", "Events"]
                  .map(c => `<option value="${c}" ${state.filters.category === c ? "selected" : ""}>${c || "All categories"}</option>`).join("")}
              </select>
            </div>
            <button class="btn btn--primary" type="submit">Search</button>
          </form>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="container">
        ${state.loading ? renderSkeletons() : state.error ? `<div class="empty"><div class="empty__icon">⚠️</div><h3>Could not load jobs</h3><p>${escape(state.error)}</p></div>` : renderList(jobs)}
      </div>
    </section>
  `;
}

export function bindJobs() {
  const form = document.querySelector("[data-filter-form]");
  if (!form || form.dataset.bound === "1") return;
  form.dataset.bound = "1";
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const seq = ++searchSeq;
    // Restore focus only when submitted from a field (Enter key); clicking
    // the Search button must not pop the mobile keyboard back open.
    const focusName = document.activeElement?.name || null;
    const fd = new FormData(form);
    state.filters = { q: (fd.get("q") || "").trim(), city: (fd.get("city") || "").trim(), category: fd.get("category") || "" };
    state.loading = true;
    state.error = "";
    const root = document.getElementById("view-root");
    if (root) { root.innerHTML = layout(); bindJobs(); restoreJobsFocus(focusName); }
    try {
      const jobs = await jobsVM.list(state.filters);
      if (seq !== searchSeq) return;
      state.jobs = jobs;
    } catch (err) {
      if (seq !== searchSeq) return;
      state.jobs = [];
      state.error = err.message || "Search failed. Please try again.";
    } finally {
      if (seq === searchSeq) {
        state.loading = false; // skeleton never spins forever
        // Only repaint if still on the jobs page — a late search result
        // must not overwrite the dashboard (or wherever the user went).
        const onJobs = window.location.hash.replace(/^#/, "").split("?")[0] === "/jobs";
        const r = document.getElementById("view-root");
        // form was replaced by the skeleton render, so check the new form
        const currentForm = document.querySelector("[data-filter-form]");
        if (onJobs && r && r.isConnected && currentForm) { r.innerHTML = layout(); bindJobs(); restoreJobsFocus(focusName); }
      }
    }
  });
}

function renderList(jobs) {
  if (!jobs.length) {
    return `<div class="empty"><div class="empty__icon">📭</div><h3>No jobs found</h3><p>Try changing your filters or check back later.</p></div>`;
  }
  return `<div class="grid grid--3">${jobs.map(jobCard).join("")}</div>`;
}

function jobCard(j) {
  return `
  <a href="#/jobs/${escape(j.id)}" style="text-decoration:none;color:inherit">
    <div class="card card--hover">
      <div class="card__head">
        <div>
          <div class="card__title">${escape(j.title)}</div>
          <div class="text-muted text-sm">${escape(j.company_name || j.employer_name || "Employer")}</div>
          <div class="mt-2">${verificationBadge(j.employer_verification_status)}</div>
        </div>
        <span class="badge badge--brand">${escape(j.job_type || "Part-time")}</span>
      </div>
      <p style="font-size:.9rem;margin:.5rem 0">${escape(truncate(j.description, 110))}</p>
      <div class="card__meta">
        <span>📍 ${escape(j.city)}</span>
        <span>💰 ${escape(j.payLabel)}</span>
        ${j.shift ? `<span>⏰ ${escape(j.shift)}</span>` : ""}
      </div>
      ${j.skillsList.length ? `<div class="chip-list mt-2">${j.skillsList.slice(0,4).map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>` : ""}
    </div>
  </a>`;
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

function escape(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c])); }
function truncate(s, n) { return s.length > n ? s.slice(0, n) + "…" : s; }
function restoreJobsFocus(name) {
  if (!name) return;
  const el = document.querySelector(`[data-filter-form] [name="${name}"]`);
  if (el) { el.focus(); const v = el.value; try { el.setSelectionRange(v.length, v.length); } catch {} }
}
