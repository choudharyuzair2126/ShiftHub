import { cityDatalist } from "../core/cities.js";
import { icons } from "../core/icons.js";
import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { api } from "../core/api.js";
import { authVM } from "../viewmodels/auth.vm.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { studentVM } from "../viewmodels/employer.vm.js";
import { toast } from "../core/toast.js";
import { openChatModal } from "./chat-modal.view.js";
import { verificationCardHTML, bindVerificationCard } from "./verification.view.js";
import { changePasswordHTML, bindChangePassword } from "./change-password.view.js";
import { avatarSectionHTML, bindAvatarSection, emailChangeHTML, bindEmailChange, emailPrefsHTML, bindEmailPrefs, dangerZoneHTML, bindDangerZone, securitySectionHTML, bindSecuritySection } from "./account-sections.view.js";
import { saveJobButtonHTML, bindSaveJobButtons } from "./save-job.view.js";
import { deadlineHtml, shareJobButtonHTML, bindShareJobButtons } from "./jobs.view.js";
import { formatDate, formatInterviewPKT, matchScoreLabel, scorePercent, todayPKT, safeLinkHtml } from "../core/format.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent, anyModalOpen } from "../core/modal.js";
import { avatarHtml } from "./avatar.view.js";

const skillsText = (u) => (Array.isArray(u?.skills) ? u.skills : []).join(", ");

// Expired check that tolerates both shapes: fields flat on the
// application/saved job, or nested under application.job. is_expired
// is authoritative; otherwise the deadline date decides (a job stays
// open through its deadline day).
function jobExpired(obj) {
  const job = obj?.job && typeof obj.job === "object" ? obj.job : {};
  for (const v of [obj?.is_expired, obj?.job_is_expired, job.is_expired]) {
    if (typeof v === "boolean") return v;
  }
  const deadline = obj?.deadline || obj?.job_deadline || job.deadline || "";
  const d = String(deadline).slice(0, 10);
  return !!d && d < todayPKT();
}
const expiredBadge = (obj) => jobExpired(obj)
  ? ` <span class="badge badge--rose sh-pill sh-pill--expired">Expired</span>` : "";

// ---- editorial presentation helpers (slice 3) (real data only) ----
const APP_STATUS_META = {
  pending:     { label: "Pending",     color: "var(--amber)" },
  shortlisted: { label: "Shortlisted", color: "var(--sky)" },
  hired:       { label: "Hired",       color: "var(--teal)" },
  rejected:    { label: "Rejected",    color: "var(--rose)" },
  withdrawn:   { label: "Withdrawn",   color: "var(--muted)" },
};
const appStatusMeta = (status) => APP_STATUS_META[status] || {
  label: String(status || "Update").replace(/[_-]+/g, " "),
  color: "var(--primary)",
};
// Flat empty-state mark: one line icon in a tinted disc (no emoji).
function emptyArt(kind = "doc") {
  const icon = { doc: icons.doc, bookmark: icons.bookmark, search: icons.search }[kind] || icons.doc;
  return `<span class="sh-empty-art" aria-hidden="true">${icon}</span>`;
}
function profileChecklistHTML() {
  const u = session.user || {};
  const items = [
    ["City added", !!u.city],
    ["Education added", !!u.education],
    ["Skills listed", Array.isArray(u.skills) && u.skills.length > 0],
    ["CV uploaded", !!u.has_resume],
    ["Bio written", !!(u.bio && String(u.bio).trim())],
    ["Identity verified", u.verification_status === "verified"],
  ];
  const done = items.filter(([, ok]) => ok).length;
  const pct = Math.round((done / items.length) * 100);
  return `<div class="sh-progress__row"><span>Profile strength</span><b>${pct}%</b></div>
    <div class="sh-progress" role="img" aria-label="Profile ${pct}% complete">
      <div class="sh-progress__fill" style="width:${pct}%"></div>
    </div>
    <ul class="sh-check">${items.map(([label, ok]) => `
      <li class="${ok ? "" : "is-todo"}"><span class="${ok ? "sh-check__done" : "sh-check__todo"}">${ok ? icons.check : icons.clock}</span>${escape(label)}</li>`).join("")}
    </ul>
    ${done < items.length ? `<button class="btn btn--soft btn--sm mt-4" data-profile>Complete your profile</button>` : ""}`;
}
// Donut + bars + recent list, computed only from applications already
// loaded in this view (appsState.apps). The note says so when more
// pages exist, so partial counts are never presented as totals.
function paintAppPanels() {
  const chart = document.getElementById("sh-app-chart");
  const recent = document.getElementById("sh-app-recent");
  if (!chart && !recent) return;
  const apps = appsState.apps || [];
  const partial = appsState.hasMore || (appsState.total != null && appsState.total > apps.length);
  const note = partial
    ? `Based on the ${apps.length} application${apps.length === 1 ? "" : "s"} loaded so far — load more below to include the rest.`
    : "Every application you have sent, by current status.";
  if (chart) {
    if (!apps.length) {
      chart.innerHTML = `<div class="sh-chart-empty">${emptyArt("doc")}
        <p>No applications yet, so there is nothing to chart. Your first application will show up here.</p>
        <a href="#/jobs" class="btn btn--primary btn--sm">Browse jobs</a></div>`;
    } else {
      const counts = {};
      apps.forEach(a => { counts[a.status] = (counts[a.status] || 0) + 1; });
      const order = ["pending", "shortlisted", "hired", "rejected", "withdrawn"]
        .filter(k => counts[k]).concat(Object.keys(counts).filter(k => !APP_STATUS_META[k]));
      let acc = 0;
      const segments = order.map(k => {
        const from = (acc / apps.length) * 100;
        acc += counts[k];
        const to = (acc / apps.length) * 100;
        return `${appStatusMeta(k).color} ${from.toFixed(2)}% ${to.toFixed(2)}%`;
      }).join(", ");
      const max = Math.max(...order.map(k => counts[k]));
      chart.innerHTML = `
        <div class="sh-donut-wrap">
          <div class="sh-donut" style="background:conic-gradient(${segments})" role="img"
               aria-label="Applications by status: ${order.map(k => `${escape(appStatusMeta(k).label)} ${counts[k]}`).join(", ")}">
            <div class="sh-donut__center"><span class="sh-donut__num">${apps.length}</span>
            <span class="sh-donut__cap">Loaded applications</span></div>
          </div>
          <ul class="sh-legend">${order.map(k => `
            <li><span class="sh-legend__dot" style="background:${appStatusMeta(k).color}"></span>
            ${escape(appStatusMeta(k).label)}<span class="sh-legend__n">${counts[k]}</span></li>`).join("")}
          </ul>
        </div>
        <div class="sh-bars">${order.map(k => `
          <div><div class="sh-bar__row"><span class="sh-bar__label">${escape(appStatusMeta(k).label)}</span>
            <span class="sh-bar__n">${counts[k]}</span></div>
            <div class="sh-bar__track"><div class="sh-bar__fill"
              style="width:${Math.round((counts[k] / max) * 100)}%;background:${appStatusMeta(k).color}"></div></div>
          </div>`).join("")}
        </div>
        <p class="sh-panel__note mt-3">${escape(note)}</p>`;
    }
  }
  if (recent) {
    if (!apps.length) {
      recent.innerHTML = `<div class="sh-chart-empty"><p>Nothing here yet — when you apply, your latest applications will appear in this list.</p></div>`;
    } else {
      const latest = [...apps]
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .slice(0, 5);
      recent.innerHTML = `<ul class="sh-recent">${latest.map(a => `
        <li><span class="sh-recent__dot" style="background:${appStatusMeta(a.status).color}"></span>
          <div class="sh-recent__main">
            <div class="sh-recent__title"><a href="#/jobs/${escape(a.job_id)}">${escape(a.job_title || `Job #${a.job_id}`)}</a></div>
            <div class="sh-recent__meta">${escape(a.company_name || a.employer_name || "")}${a.created_at ? ` · Applied ${escape(formatDate(a.created_at))}` : ""}</div>
          </div>
          <span class="badge ${escape(a.statusBadge)} sh-pill sh-pill--${escape(a.status)}">${escape(a.status)}</span>
        </li>`).join("")}</ul>`;
    }
  }
}
function paintSavedCount(count) {
  document.querySelectorAll("[data-saved-count]").forEach(el => {
    el.textContent = `(${count})`;
  });
  const stat = document.getElementById("stat-saved");
  if (stat) stat.textContent = count;
}

const TIMELINE_LABELS = {
  applied: "Application submitted",
  application_submitted: "Application submitted",
  submitted: "Application submitted",
  pending: "Application received",
  shortlisted: "Shortlisted",
  rejected: "Rejected",
  hired: "Hired",
  withdrawn: "Application withdrawn",
  interview_scheduled: "Interview scheduled",
  interview_rescheduled: "Interview rescheduled",
  interview_cancelled: "Interview cancelled",
  interview_canceled: "Interview cancelled",
  status_changed: "Status updated",
  cover_note_updated: "Cover note updated",
};
function timelineLabel(event) {
  const key = String(event || "").toLowerCase();
  if (TIMELINE_LABELS[key]) return TIMELINE_LABELS[key];
  const pretty = key.replace(/[_-]+/g, " ").trim();
  return pretty ? pretty.charAt(0).toUpperCase() + pretty.slice(1) : "Update";
}
function interviewRowHTML(a) {
  if (!a.interview_at || a.status === "withdrawn" || a.status === "rejected") return "";
  const response = a.interview_response || a.interview_status || "";
  const responseLabel = { accepted: "You accepted this interview",
    declined: "You declined this interview",
    reschedule_requested: "You asked to reschedule",
    reschedule: "You asked to reschedule" }[response] || "";
  const location = a.interview_location || a.location || "";
  const interviewPast = new Date(a.interview_at).getTime() <= Date.now();
  return `<tr class="sh-subrow"><td colspan="5">
    <div class="sh-interview" data-interview-banner="${escape(a.id)}">
      <div class="sh-inline-title">${icons.calendar} Interview ${interviewPast ? "(time has passed)" : "scheduled"}</div>
      <div class="text-sm mt-1">${escape(formatInterviewPKT(a.interview_at))}</div>
      ${location ? `<div class="text-sm mt-1 sh-meta-line">${icons.pin} ${safeLinkHtml(location, escape)}</div>` : ""}
      ${a.interview_note ? `<div class="text-sm text-muted mt-1 sh-prewrap">${escape(a.interview_note)}</div>` : ""}
      ${responseLabel ? `<div class="text-sm mt-2 sh-strong">${escape(responseLabel)}</div>` : ""}
      ${interviewPast
        ? `<div class="text-sm text-muted mt-2">This interview time has passed, so it can no longer be accepted or declined.</div>`
        : `<div class="sh-actions mt-2">
        <button class="btn btn--primary btn--sm" data-interview-respond="accept" data-app-id="${escape(a.id)}" ${response === "accepted" ? "disabled" : ""}>Accept</button>
        <button class="btn btn--ghost btn--sm" data-interview-respond="decline" data-app-id="${escape(a.id)}" ${response === "declined" ? "disabled" : ""}>Decline</button>
        <button class="btn btn--ghost btn--sm" data-interview-respond="reschedule" data-app-id="${escape(a.id)}">Request reschedule</button>
      </div>`}
    </div>
  </td></tr>`;
}
function timelineRowHTML(a) {
  if (!Array.isArray(a.timeline) || !a.timeline.length) return "";
  return `<tr data-timeline-row="${escape(a.id)}" style="display:none">
    <td colspan="5">${timelineHTML(a)}</td></tr>`;
}
function timelineHTML(a) {
  const events = Array.isArray(a.timeline) ? a.timeline : [];
  if (!events.length) return "";
  return `<ol class="sh-timeline">
    ${events.map(ev => `<li class="text-sm">
      <b>${escape(timelineLabel(ev?.event))}</b>
      ${ev?.created_at ? `<span class="text-xs text-muted"> · ${escape(formatInterviewPKT(ev.created_at))}</span>` : ""}
      ${ev?.note ? `<div class="text-xs text-muted sh-prewrap">${escape(ev.note)}</div>` : ""}
    </li>`).join("")}
  </ol>`;
}

let dashboardSeq = 0;
let lastCtx = null;
const onDashboard = () => (window.location.hash.replace(/^#/, "").split("?")[0]) === "/dashboard";
const isCurrent = (seq) => seq === dashboardSeq && onDashboard();

export async function studentDashboardView(ctx) {
  if (!session.user) return redirectLogin();
  const seq = ++dashboardSeq;
  lastCtx = ctx;

  // Render the page instantly with loading skeletons
  setTimeout(() => {
    if (!isCurrent(seq)) return; // navigated away before bind
    bindProfileAction(); // H1: Edit profile works immediately, even if applications load slow/fail
    loadDashboardData(ctx, seq);
    bindVerificationCard();
  }, 0);

  return `
  <section class="sh-dash sh-dash--student">
    <div class="container">
      <div class="sh-dash-head">
        <div class="sh-dash-head__top">
          <div>
            <p class="sh-eyebrow">Student dashboard</p>
            <h1 class="sh-dash-title">Hi, ${escape(session.user.full_name.split(" ")[0])}</h1>
            <p class="sh-dash-head__sub">Your applications, saved jobs and recommendations — everything in one place.</p>
          </div>
          <div class="sh-dash-head__actions">
            <button class="btn btn--ghost" data-profile>${icons.doc} Edit profile</button>
            <a href="#/messages" class="btn btn--ghost">${icons.chat} Messages</a>
            <a href="#/jobs" class="btn btn--primary">${icons.search} Browse all jobs</a>
          </div>
        </div>
        <div class="sh-identity">
          ${avatarHtml(session.user, { size: 64 })}
          <div class="sh-identity__main">
            <div class="sh-identity__name">${escape(session.user.full_name)}</div>
            <div class="text-sm text-muted">${[session.user.city, session.user.education].filter(Boolean).map(escape).join(" · ") || "Add your city and education so employers can find you."}</div>
            ${Array.isArray(session.user.skills) && session.user.skills.length ? `<div class="chip-list mt-1">${session.user.skills.slice(0, 6).map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>` : ""}
          </div>
          <span class="sh-dash-head__badges">
            ${verificationBadge(session.user.verification_status, "student")}
            <span class="badge ${session.user.has_resume ? "badge--mint" : "badge--slate"}">${session.user.has_resume ? "CV uploaded" : "No CV yet"}</span>
          </span>
        </div>
      </div>

      ${verificationCardHTML()}
      <div class="sh-metrics">
        <div class="sh-metric sh-metric--primary"><span class="sh-disc">${icons.doc}</span><div>
          <div class="stat__label">Applications</div><div class="stat__value" id="stat-apps">-</div>
          <div class="sh-metric__sub">Jobs you have applied to</div></div></div>
        <div class="sh-metric sh-metric--teal"><span class="sh-disc sh-disc--teal">${icons.star}</span><div>
          <div class="stat__label">Recommended</div><div class="stat__value" id="stat-recs">-</div>
          <div class="sh-metric__sub">Strong matches for your profile</div></div></div>
        <div class="sh-metric sh-metric--amber"><span class="sh-disc sh-disc--amber">${icons.bookmark}</span><div>
          <div class="stat__label">Saved jobs</div><div class="stat__value" id="stat-saved">-</div>
          <div class="sh-metric__sub">Kept here for later</div></div></div>
        <div class="sh-metric sh-metric--primary"><span class="sh-disc sh-disc--primary">${icons.shield}</span><div>
          <div class="stat__label">Identity verification</div><div class="stat__value stat__value--text" id="stat-identity">${({verified:"Verified",pending:"Pending",rejected:"Rejected"})[session.user.verification_status] || "Not verified"}</div>
          <div class="sh-metric__sub">Verified students stand out</div></div></div>
      </div>

      <div class="sh-dash-layout">
        <div class="sh-dash-main">
          <div class="sh-section-head"><h2 class="sh-section-title">Your applications</h2><a class="sh-section-link" href="#/jobs">Browse jobs ${icons.arrowRight}</a></div>
          <div id="applications-container">
            <div class="empty mt-2"><div class="text-muted">Loading your applications...</div></div>
          </div>

          <div class="sh-section-head mt-6"><h2 class="sh-section-title">Recommended for you</h2><span class="sh-section-note">Match score 50% or higher</span></div>
          <div id="recommended-container" class="sh-job-grid">
            ${Array(3).fill(`
              <div class="card">
                <div class="sk sk--line" style="width:60%"></div>
                <div class="sk sk--line short"></div>
                <div class="sk sk--line" style="margin-top:1rem;height:40px"></div>
                <div class="sk sk--line" style="width:80%"></div>
              </div>
            `).join("")}
            <div class="sh-grid-span sh-loading-note">
              <span>Finding jobs that match your profile…</span>
            </div>
          </div>

          <div class="sh-section-head mt-6"><h2 class="sh-section-title">Saved jobs <span class="sh-section-count" data-saved-count></span></h2></div>
          <div id="saved-container" class="mt-2">
            <div class="empty mt-2"><div class="text-muted">Loading your saved jobs...</div></div>
          </div>
        </div>

        <aside class="sh-dash-rail">
          <div class="sh-panel">
            <div class="sh-panel__head"><div><h3 class="sh-panel__title">Recent activity</h3>
              <div class="sh-panel__note">Your latest applications</div></div></div>
            <div id="sh-app-recent"><div class="sh-chart-empty"><p>Loading recent activity…</p></div></div>
          </div>
          <div class="sh-panel">
            <div class="sh-panel__head"><div><h3 class="sh-panel__title">Applications by status</h3>
              <div class="sh-panel__note">Where your applications stand right now</div></div></div>
            <div id="sh-app-chart"><div class="sh-chart-empty"><p>Loading your application chart…</p></div></div>
          </div>
          <div class="sh-panel">
            <div class="sh-panel__head"><div><h3 class="sh-panel__title">Your profile</h3>
              <div class="sh-panel__note">A complete profile gets better matches</div></div></div>
            ${profileChecklistHTML()}
          </div>
        </aside>
      </div>
    </div>
  </section>`;
}

// ---------------------------------------------------------------------------
// Data Fetching & DOM Updating
// ---------------------------------------------------------------------------

// Saved jobs section. Closed / pending / rejected jobs stay listed
// (badged, no detail link — students cannot open them) so they can
// still be unsaved.
let savedSeq = 0;
const SAVED_PAGE_SIZE = 9;
let savedState = { offset: 0, hasMore: false, loadingMore: false };
async function fetchSavedPage(offset) {
  // jobsVM.savedJobs() takes no pagination params, so call the API
  // client directly with limit/offset.
  const data = await api.get(
    `/api/users/me/saved-jobs?limit=${SAVED_PAGE_SIZE}&offset=${offset}`);
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  const count = data?.count ?? jobs.length;
  return {
    count,
    jobs,
    hasMore: typeof data?.has_more === "boolean"
      ? data.has_more : offset + jobs.length < count,
  };
}
async function loadSavedJobs(seq = dashboardSeq) {
  const mySeq = ++savedSeq;
  savedState = { offset: 0, hasMore: false, loadingMore: false };
  let data;
  try {
    data = await fetchSavedPage(0);
  } catch (err) {
    if (mySeq !== savedSeq || !isCurrent(seq)) return;
    const c = document.getElementById("saved-container");
    if (c) {
      c.innerHTML = `<div class="empty mt-2"><p class="text-danger">Failed to load saved jobs.</p>
        <button class="btn btn--primary btn--sm mt-2" data-saved-retry>Try again</button></div>`;
      c.querySelector("[data-saved-retry]")?.addEventListener("click", () => loadSavedJobs(seq));
    }
    return;
  }
  if (mySeq !== savedSeq || !isCurrent(seq)) return;
  const container = document.getElementById("saved-container");
  if (!container) return;
  paintSavedCount(data.count);
  savedState.offset = data.jobs.length;
  savedState.hasMore = data.hasMore;
  container.innerHTML = data.jobs.length
    ? `<div class="sh-job-grid" data-saved-grid>${data.jobs.map(savedJobCard).join("")}</div>
       <div class="sh-load-more" data-saved-more-wrap>
         ${data.hasMore ? `<button class="btn btn--ghost" data-saved-load-more>Load more saved jobs</button>` : ""}
       </div>`
    : savedEmptyHTML();
  bindSaveJobButtons(container);
  bindShareJobButtons(container);
  bindSavedLoadMore(container, seq);
}

function bindSavedLoadMore(container, seq) {
  const btn = container.querySelector("[data-saved-load-more]");
  if (!btn || btn.dataset.bound === "1") return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", async () => {
    if (btn.disabled || savedState.loadingMore || !savedState.hasMore) return;
    savedState.loadingMore = true;
    btn.disabled = true;
    btn.textContent = "Loading…";
    const mySeq = savedSeq; // a full reload meanwhile supersedes this page
    const requestedOffset = savedState.offset;
    try {
      const data = await fetchSavedPage(requestedOffset);
      if (mySeq !== savedSeq || !isCurrent(seq) || !container.isConnected) return;
      const grid = container.querySelector("[data-saved-grid]");
      if (!grid) return;
      const seen = new Set([...grid.querySelectorAll("[data-saved-card]")]
        .map(el => Number(el.dataset.savedCard)));
      const fresh = data.jobs.filter(j => !seen.has(Number(j.id)));
      grid.insertAdjacentHTML("beforeend", fresh.map(savedJobCard).join(""));
      // Offset may have shifted while loading (unsave removed a card):
      // advance from the CURRENT offset, never rewind it.
      savedState.offset = Math.max(savedState.offset, requestedOffset) + data.jobs.length
        - Math.max(0, requestedOffset - savedState.offset);
      savedState.hasMore = data.hasMore && data.jobs.length > 0;
      paintSavedCount(data.count);
      bindSaveJobButtons(grid);
      bindShareJobButtons(grid);
      if (!savedState.hasMore) {
        container.querySelector("[data-saved-more-wrap]")?.remove();
      } else {
        btn.disabled = false;
        btn.textContent = "Load more saved jobs";
      }
    } catch (err) {
      if (mySeq === savedSeq && container.isConnected) {
        toast.error(err.message || "Could not load more saved jobs.");
        btn.disabled = false;
        btn.textContent = "Load more saved jobs";
      }
    } finally {
      savedState.loadingMore = false;
    }
  });
}

function savedEmptyHTML() {
  return `<div class="empty mt-2">${emptyArt("bookmark")}
    <h3>No saved jobs yet</h3>
    <p>Tap “Save” on any job to keep it here, then come back and apply when you are ready.</p>
    <a href="#/jobs" class="btn btn--primary mt-4">${icons.search} Browse jobs to save</a></div>`;
}

function savedJobCard(j) {
  const approved = !j.moderation_status || j.moderation_status === "approved";
  const viewable = j.is_active !== false && approved;
  const badge = j.moderation_status === "rejected"
    ? `<span class="badge badge--rose sh-pill sh-pill--rejected">Not approved</span>`
    : j.moderation_status === "pending"
      ? `<span class="badge badge--amber sh-pill sh-pill--pending">Pending approval</span>`
      : j.is_active === false
        ? `<span class="badge badge--slate sh-pill sh-pill--closed">Closed</span>` : "";
  const title = viewable
    ? `<a class="sh-title-link" href="#/jobs/${escape(j.id)}">${escape(j.title)}</a>`
    : escape(j.title);
  return `
  <div class="sh-job-card${viewable ? "" : " is-dimmed"}" data-saved-card="${escape(j.id)}">
    <div class="card__head">
      <div>
        <div class="card__title">${title}</div>
        <div class="text-muted text-sm">${escape(j.company_name || j.employer_name || "Employer")} · ${icons.pin} ${escape(j.city)}</div>
      </div>
      <span class="sh-actions sh-actions--end">${expiredBadge(j)}${badge}</span>
    </div>
    ${j.category || j.job_type ? `<div class="sh-actions mt-2">${j.category ? `<span class="sh-cat-chip">${escape(j.category)}</span>` : ""}${j.job_type ? `<span class="sh-cat-chip">${escape(j.job_type)}</span>` : ""}</div>` : ""}
    <div class="card__meta"><span class="sh-meta-line">${icons.wallet} <span class="sh-pay">${escape(j.payLabel || j.pay || "Negotiable")}</span></span>${j.shift ? `<span class="sh-meta-line">${icons.clock} ${escape(j.shift)}</span>` : ""}</div>
    ${j.saved_at ? `<div class="text-xs text-muted mt-2">Saved ${escape(formatDate(j.saved_at))}</div>` : ""}
    <div class="sh-actions sh-job-card__actions">
      ${viewable ? `<a href="#/jobs/${escape(j.id)}" class="btn btn--soft btn--sm">View job</a>` : ""}
      ${saveJobButtonHTML(j)}
      ${viewable ? shareJobButtonHTML(j) : ""}
    </div>
  </div>`;
}

// Keep this section in sync when a save toggle happens anywhere on the
// page (recommended cards here, or another copy of the same job):
// unsaving removes the card at once; saving refetches so the new card
// appears with full data. Count is painted by the toggle itself.
window.addEventListener("sh-saved-jobs-changed", (e) => {
  if (!onDashboard()) return;
  const container = document.getElementById("saved-container");
  if (!container) return;
  if (e.detail.is_saved) { loadSavedJobs(dashboardSeq); return; }
  const removed = container.querySelector(`[data-saved-card="${Number(e.detail.jobId)}"]`);
  if (removed) {
    const stat = document.getElementById("stat-saved");
    const n = Number(stat?.textContent);
    if (stat && Number.isFinite(n) && n > 0) stat.textContent = n - 1;
    removed.remove();
    // The server list shrank by one: shift the next page back so
    // Load more never skips a job.
    savedState.offset = Math.max(0, savedState.offset - 1);
  }
  if (!container.querySelector("[data-saved-card]") && !savedState.hasMore) {
    container.innerHTML = savedEmptyHTML();
  }
});

const APPS_PAGE_SIZE = 20;
let appsState = { offset: 0, hasMore: false, total: null, loadingMore: false, apps: [] };
function applicationRowHTML(a) {
  return `
    <tr>
      <td>
        <a class="sh-row-title" href="#/jobs/${escape(a.job_id)}">
          ${escape(a.job_title || `Job #${a.job_id}`)}
        </a>${expiredBadge(a)}
        <div class="text-xs text-muted sh-row-sub">
          ${escape(a.company_name || a.employer_name || "—")}${a.job_city ? ` · ${escape(a.job_city)}` : ""}${a.job_pay ? ` · ${escape(a.job_pay)}` : ""}
        </div>
      </td>
      <td><span class="badge badge--brand">${escape(matchScoreLabel(a.match_score))}</span></td>
      <td><span class="badge ${escape(a.statusBadge)} sh-pill sh-pill--${escape(a.status)}">${escape(a.status)}</span></td>
      <td>${escape(formatDate(a.created_at))}</td>
      <td class="sh-cell-actions">
        ${Array.isArray(a.timeline) && a.timeline.length ? `<button class="btn btn--ghost btn--sm" data-timeline-toggle="${escape(a.id)}" aria-expanded="false">Timeline</button>` : ""}
        ${a.status === "withdrawn" ? `<span class="text-xs text-muted">Withdrawn by you</span>` : `
        ${a.status !== "rejected" ? `<button class="btn btn--primary btn--sm" data-chat="${escape(a.id)}" data-name="${escape(a.company_name || a.employer_name)}" data-job="${escape(a.job_title)}">
          ${icons.chat} Message
        </button>` : ""}
        ${a.status === "pending" ? `<button class="btn btn--ghost btn--sm" data-cover-note="${escape(a.id)}" data-note="${escape(a.cover_note || "")}">Cover note</button>` : ""}
        ${a.status !== "rejected" && a.status !== "hired" ? `<button class="btn btn--ghost btn--sm" data-withdraw="${escape(a.id)}" data-job="${escape(a.job_title || "")}">Cancel application</button>` : ""}`}
      </td>
    </tr>${interviewRowHTML(a)}${timelineRowHTML(a)}`;
}

async function loadDashboardData(ctx, seq = dashboardSeq) {
  loadSavedJobs(seq); // independent: never waits on applications/AI recs
  // 1. Load Applications first (Fast)
  try {
    const page = await studentVM.myApplications(APPS_PAGE_SIZE, 0);
    const apps = page.apps;
    appsState = { offset: apps.length, hasMore: page.hasMore, total: page.total,
                  loadingMore: false, apps: [...apps] };
    if (!isCurrent(seq)) return; // stale load must not write into a newer page
    const appContainer = document.getElementById("applications-container");
    const statApps = document.getElementById("stat-apps");
    
    if (statApps) statApps.textContent = appsState.total != null
      ? appsState.total
      : `${apps.filter(a => a.status !== "withdrawn").length}${appsState.hasMore ? "+" : ""}`;
    
    if (appContainer) {
      if (!apps.length) {
        appContainer.innerHTML = `<div class="empty mt-2">${emptyArt("doc")}
          <h3>You haven't applied to any jobs yet</h3>
          <p>Browse open jobs near you and send your first application — it will be tracked right here.</p>
          <a href="#/jobs" class="btn btn--primary mt-4">${icons.search} Browse all jobs</a></div>`;
      } else {
        appContainer.innerHTML = `
          <div class="table-wrap mt-2 sh-table-wrap">
            <table>
              <thead><tr><th>Job</th><th>Match</th><th>Status</th><th>Applied</th>
              <th class="sh-cell-actions">Actions</th></tr></thead>
              <tbody data-apps-tbody>${apps.map(applicationRowHTML).join("")}</tbody>
            </table>
          </div>
          <div class="sh-list-foot">
            <span class="text-muted text-sm" data-apps-count>${appsCountLabel()}</span>
            ${appsState.hasMore ? `<button class="btn btn--ghost btn--sm" data-apps-load-more>Load more applications</button>` : ""}
          </div>`;
      }
      bindActions();
      bindAppsLoadMore(seq);
    }
    paintAppPanels();

    // Auto-open chat if URL has ?chat=xxx (only if still on this dashboard).
    // Consume the param BEFORE opening so later reloads (e.g. CV-upload
    // reopen refreshing dashboard data) never retrigger it (M4), and never
    // overwrite a modal the user already opened (e.g. Edit profile).
    if (isCurrent(seq) && ctx && ctx.params && ctx.params.chat) {
      const appId = Number(ctx.params.chat);
      ctx.params.chat = null;
      if (lastCtx?.params) lastCtx.params.chat = null;
      const app = apps.find(a => a.id === appId);
      if (app && !anyModalOpen()) {
        openChatModal(appId, app.company_name || app.employer_name, app.job_title);
        window.history.replaceState(null, null, window.location.pathname + "#/dashboard");
      }
    }
  } catch (err) {
    if (!isCurrent(seq)) return;
    const c = document.getElementById("applications-container");
    if (c) c.innerHTML = `<p class="text-danger">Failed to load applications.</p>`;
    const chart = document.getElementById("sh-app-chart");
    if (chart) chart.innerHTML = `<div class="sh-chart-empty"><p>Your application chart could not be loaded.</p></div>`;
    const recent = document.getElementById("sh-app-recent");
    if (recent) recent.innerHTML = `<div class="sh-chart-empty"><p>Recent activity could not be loaded.</p></div>`;
  }

  // 2. Load AI Recommendations (Slow)
  try {
    const recs = await jobsVM.recommended();
    if (!isCurrent(seq)) return;
    const recContainer = document.getElementById("recommended-container");
    const statRecs = document.getElementById("stat-recs");
    
    if (statRecs) statRecs.textContent = recs.length;
    
    if (recContainer) {
      if (!recs.length) {
        recContainer.innerHTML = `
          <div class="empty sh-grid-span">
            ${emptyArt("search")}
            <h3>No strong matches found</h3>
            <p>We only show jobs where your match score is 50% or higher. Add more skills, your latest education, or your city in your profile to get better recommendations.</p>
            <button class="btn btn--primary mt-4" data-profile>Update Profile</button>
          </div>`;
        bindProfileAction();
      } else {
        recContainer.innerHTML = recs.slice(0, 6).map(r => `
            <div class="sh-job-card sh-job-card--hover">
              <div class="card__head">
                <div>
                  <div class="card__title"><a class="sh-title-link" href="#/jobs/${escape(r.job.id)}">${escape(r.job.title)}</a></div>
                  <div class="text-muted text-sm">${escape(r.job.company_name || r.job.employer_name || "Employer")} · ${icons.pin} ${escape(r.job.city)}</div>
                  ${r.job.category || r.job.job_type ? `<div class="sh-actions mt-2">${r.job.category ? `<span class="sh-cat-chip">${escape(r.job.category)}</span>` : ""}${r.job.job_type ? `<span class="sh-cat-chip">${escape(r.job.job_type)}</span>` : ""}</div>` : ""}
                </div>
                <div class="sh-match" style="--p:${scorePercent(r.score) ?? 0}" title="Match score">${scorePercent(r.score) ?? "—"}</div>
              </div>
              
              ${r.job.match_reason ? `
                <div class="sh-insight">
                  <span class="sh-insight__label">Why this matches:</span> ${escape(r.job.match_reason)}
                </div>
              ` : ""}
              
              <div class="mt-2">${verificationBadge(r.job.employer_verification_status)}</div>
              <div class="card__meta mt-2"><span class="sh-meta-line">${icons.wallet} <span class="sh-pay">${escape(r.job.payLabel)}</span></span>${r.job.shift ? `<span class="sh-meta-line">${icons.clock} ${escape(r.job.shift)}</span>` : ""}</div>
              <div class="mt-1">${deadlineHtml(r.job)}</div>
              <div class="sh-actions sh-job-card__actions">
                <a href="#/jobs/${escape(r.job.id)}" class="btn btn--soft btn--sm">View job</a>
                ${saveJobButtonHTML(r.job)}
                ${shareJobButtonHTML(r.job)}
              </div>
            </div>`).join("");
        bindSaveJobButtons(recContainer);
        bindShareJobButtons(recContainer);
      }
    }
  } catch (err) {
    if (!isCurrent(seq)) return;
    const c = document.getElementById("recommended-container");
    if (c) c.innerHTML = `<p class="text-danger sh-grid-span">Failed to load AI recommendations.</p>`;
  }
}

function appsCountLabel() {
  return appsState.total != null
    ? `Showing ${appsState.apps.length} of ${appsState.total} applications`
    : `Showing ${appsState.apps.length} application${appsState.apps.length === 1 ? "" : "s"}${appsState.hasMore ? "+" : ""}`;
}
function bindAppsLoadMore(seq) {
  const btn = document.querySelector("[data-apps-load-more]");
  if (!btn || btn.dataset.bound === "1") return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", async () => {
    if (btn.disabled || appsState.loadingMore || !appsState.hasMore) return;
    appsState.loadingMore = true;
    btn.disabled = true; btn.textContent = "Loading…";
    const requestedOffset = appsState.offset;
    try {
      const page = await studentVM.myApplications(APPS_PAGE_SIZE, requestedOffset);
      if (!isCurrent(seq) || !btn.isConnected) return;
      const seen = new Set(appsState.apps.map(a => String(a.id)));
      const fresh = page.apps.filter(a => !seen.has(String(a.id)));
      appsState.apps = [...appsState.apps, ...fresh];
      appsState.offset = requestedOffset + page.apps.length;
      appsState.total = page.total ?? appsState.total;
      appsState.hasMore = page.hasMore && fresh.length > 0;
      const tbody = document.querySelector("[data-apps-tbody]");
      if (tbody) tbody.insertAdjacentHTML("beforeend", fresh.map(applicationRowHTML).join(""));
      const count = document.querySelector("[data-apps-count]");
      if (count) count.textContent = appsCountLabel();
      bindActions();
      paintAppPanels();
      if (!appsState.hasMore) btn.remove();
      else { btn.disabled = false; btn.textContent = "Load more applications"; }
    } catch (e) {
      if (isCurrent(seq)) toast.error(e.message || "Could not load more applications.");
      if (btn.isConnected) { btn.disabled = false; btn.textContent = "Load more applications"; }
    } finally { appsState.loadingMore = false; }
  });
}

// ---------------------------------------------------------------------------
// Event Bindings
// ---------------------------------------------------------------------------

function bindActions() {
  document.querySelectorAll("[data-timeline-toggle]").forEach(b => {
    if (b.dataset.bound === "1") return;
    b.dataset.bound = "1";
    b.addEventListener("click", () => {
      const row = document.querySelector(
        `[data-timeline-row="${Number(b.dataset.timelineToggle)}"]`);
      if (!row) return;
      const opening = row.style.display === "none";
      row.style.display = opening ? "" : "none";
      b.setAttribute("aria-expanded", String(opening));
      b.textContent = opening ? "Hide timeline" : "Timeline";
    });
  });
  document.querySelectorAll("[data-chat]").forEach(b => {
    if (b.dataset.bound === "1") return;
    b.dataset.bound = "1";
    b.addEventListener("click", () => {
      openChatModal(Number(b.dataset.chat), b.dataset.name, b.dataset.job);
    });
  });
  document.querySelectorAll("[data-interview-respond]").forEach(b => {
    if (b.dataset.bound === "1") return;
    b.dataset.bound = "1";
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      const action = b.dataset.interviewRespond;
      const appId = Number(b.dataset.appId);
      let note = "";
      if (action === "reschedule") {
        const input = prompt("Ask to reschedule — what time works for you? (optional note)");
        if (input === null) return;
        note = input.trim().slice(0, 500);
      } else if (action === "decline") {
        if (!confirm("Decline this interview? The employer will be notified.")) return;
      }
      const cap = captureSession();
      const banner = b.closest("[data-interview-banner]");
      banner?.querySelectorAll("[data-interview-respond]").forEach(x => { x.disabled = true; });
      try {
        await studentVM.respondInterview(appId, action, note);
        if (!isSessionCurrent(cap)) return;
        toast.success(action === "accept" ? "Interview accepted — see you there!"
          : action === "decline" ? "Interview declined — employer notified."
          : "Reschedule request sent to the employer.");
        if (onDashboard()) loadDashboardData(lastCtx, dashboardSeq);
      } catch (e) {
        if (!isSessionCurrent(cap)) return;
        toast.error(e.message || "Could not send your interview response.");
        banner?.querySelectorAll("[data-interview-respond]").forEach(x => { x.disabled = false; });
      }
    });
  });

  document.querySelectorAll("[data-withdraw]").forEach(b => {
    if (b.dataset.bound === "1") return;
    b.dataset.bound = "1";
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      if (!confirm(`Cancel your application for "${b.dataset.job || "this job"}"? The employer will be notified. You can apply again later.`)) return;
      b.disabled = true;
      b.textContent = "Cancelling…";
      try {
        await studentVM.withdraw(Number(b.dataset.withdraw));
        toast.success("Application cancelled.");
        if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
      } catch (e) {
        toast.error(e.message);
        b.disabled = false;
        b.textContent = "Cancel application";
      }
    });
  });

  document.querySelectorAll("[data-cover-note]").forEach(b => {
    if (b.dataset.bound === "1") return;
    b.dataset.bound = "1";
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      let note = prompt("Edit your cover note (max 2000 characters):", b.dataset.note || "");
      if (note === null) return;
      while (note.trim().length > 2000) {
        note = prompt(`Cover note is ${note.trim().length} characters — maximum is 2000. Please shorten it:`, note);
        if (note === null) return;
      }
      b.disabled = true;
      try {
        const updated = await studentVM.editCoverNote(Number(b.dataset.coverNote), note.trim());
        b.dataset.note = updated.cover_note || "";
        toast.success("Cover note updated.");
      } catch (e) { toast.error(e.message); }
      finally { b.disabled = false; }
    });
  });
  
  bindProfileAction();
}

function bindProfileAction() {
  document.querySelectorAll("[data-profile]").forEach(btn => {
    btn.replaceWith(btn.cloneNode(true));
  });
  document.querySelectorAll("[data-profile]").forEach(btn => {
    btn.addEventListener("click", openProfile);
  });
}

// ---------------------------------------------------------------------------
// Profile Modal
// ---------------------------------------------------------------------------

function openProfile(preserved = {}) {
  const u = session.user;
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop sh-dash-backdrop" data-close>
      <div class="modal sh-dash-modal" data-modal>
        <div class="modal__head">
          <h3 class="sh-modal-title">Edit profile</h3>
          <button class="btn btn--icon btn--ghost sh-modal-close" data-close aria-label="Close">${icons.x}</button>
        </div>
        
        <div class="sh-callout">
          <span class="sh-callout__icon" aria-hidden="true">${icons.doc}</span>
          <span><b>Tip:</b> Upload your CV below and we will fill in your profile details from it.</span>
        </div>

        ${avatarSectionHTML()}
        <form class="sh-modal-form" data-profile-form>
          <div class="field"><label>Full name</label><input class="input" name="full_name" maxlength="120" value="${escape(u.full_name)}" /></div>
          <div class="field"><label>City</label><input class="input" name="city" required maxlength="80" value="${escape(u.city || "")}" list="city-suggestions" />${cityDatalist()}<div class="text-xs text-muted mt-1">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div></div>
          <div class="field"><label>Phone</label><input class="input" name="phone" maxlength="30" value="${escape(u.phone || "")}" /></div>
          <div class="field"><label>Latest Education / Degree</label><input class="input" name="education" maxlength="255" value="${escape(u.education || "")}" placeholder="e.g. BS Computer Science" /></div>
          <div class="field"><label>Total Experience</label><input class="input" name="experience" maxlength="255" value="${escape(u.experience || "")}" placeholder="e.g. 2 years" /></div>
          <div class="field"><label>Skills (comma-separated)</label><input class="input" name="skills" value="${escape(skillsText(u))}" /></div>
          <div class="field"><label>Bio</label><textarea class="textarea" name="bio" maxlength="2000">${escape(u.bio || "")}</textarea></div>
          
          <div class="field sh-field--divided">
            <label>Resume / CV</label>
            <input class="input" type="file" name="resume" accept=".pdf,.docx" />
            <div class="text-xs text-muted mt-1" id="cv-status-text">
              ${u.has_resume ? `Current resume uploaded. <button type="button" class="btn btn--ghost btn--sm" data-view-resume>${icons.doc} View resume</button> <button type="button" class="btn btn--ghost btn--sm" data-download-resume>Download CV</button> <button type="button" class="btn btn--ghost btn--sm" data-delete-resume>Delete resume</button>` : "Select a PDF or Word file to auto-fill your profile."}
            </div>
          </div>
          
          <div class="sh-actions sh-actions--end mt-6">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary" id="save-profile-btn">Save changes</button>
          </div>
        </form>
        ${changePasswordHTML()}
        ${emailChangeHTML()}
        ${emailPrefsHTML()}
        ${securitySectionHTML()}
        ${dangerZoneHTML()}
      </div>
    </div>`;

  // Restore fields the user had edited but not saved before a resume upload
  const profileForm = root.querySelector("[data-profile-form]");
  for (const [name, value] of Object.entries(preserved)) {
    const el = profileForm.elements.namedItem(name);
    if (el) el.value = value;
  }

  const modalEl = currentModalEl(); // identity: completions act only if THIS modal is still open
  bindAvatarSection(root);
  bindChangePassword(root);
  bindEmailChange(root);
  bindEmailPrefs(root);
  bindSecuritySection(root);
  bindDangerZone(root);
  root.querySelector("[data-delete-resume]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    if (!confirm("Delete your uploaded resume? Employers will no longer be able to open it.")) return;
    const cap = captureSession();
    // Preserve unsaved profile edits across the reopen.
    const preservedEdits = {};
    profileForm.querySelectorAll("input:not([type=file]), textarea").forEach(el => {
      if (el.name) preservedEdits[el.name] = el.value;
    });
    btn.disabled = true;
    try {
      const res = await authVM.deleteResume();
      if (!res || !isSessionCurrent(cap)) return;
      toast.success("Resume deleted.");
      if (isModalCurrent(modalEl)) { root.innerHTML = ""; openProfile(preservedEdits); }
    } catch (err) {
      if (isSessionCurrent(cap)) toast.error(err.message);
      if (btn.isConnected) btn.disabled = false;
    }
  });
  let modalClosed = false;
  let isUploadingResume = false;
  let isSavingProfile = false;
  const stillOpen = () => !modalClosed && isModalCurrent(modalEl);
  // Dirty check shared by backdrop, ✕ and Cancel.
  const initialProfile = {};
  profileForm.querySelectorAll("input:not([type=file]), textarea").forEach(el => {
    if (el.name) initialProfile[el.name] = el.value;
  });
  const accountFieldDirty = () =>
    [...root.querySelectorAll("[data-cp-current], [data-cp-new], [data-email-new], [data-email-password], [data-delete-password], [data-delete-confirm], [data-deactivate-password]")]
      .some(el => el.value !== "")
    || [...root.querySelectorAll("[data-avatar-file]")].some(i => i.files.length > 0);
  const profileDirty = () =>
    [...profileForm.querySelectorAll('input[type="file"]')].some(i => i.files.length > 0)
    || [...profileForm.querySelectorAll("input:not([type=file]), textarea")]
      .some(el => el.name && el.value !== (initialProfile[el.name] ?? ""))
    || accountFieldDirty();
  function requestClose() {
    if (isUploadingResume || isSavingProfile) return; // never close mid-save/upload
    if (profileDirty() && !confirm("Discard your profile changes?")) return;
    close();
  }
  root.querySelectorAll("button[data-close]").forEach(el => el.addEventListener("click", requestClose));
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target !== e.currentTarget) return;
    requestClose();
  });
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() {
    if (isUploadingResume || isSavingProfile) return;
    modalClosed = true;
    if (isModalCurrent(modalEl)) root.innerHTML = "";
  }
  const setCloseDisabled = (disabled) =>
    root.querySelectorAll("button[data-close]").forEach(el => { el.disabled = disabled; });

  const fileInput = root.querySelector('input[name="resume"]');
  const saveBtn = root.querySelector("#save-profile-btn");
  const statusText = root.querySelector("#cv-status-text");
  const resumeBtns = () => [root.querySelector("[data-view-resume]"),
                             root.querySelector("[data-download-resume]")].filter(Boolean);
  function downloadResumeBlob(blob) {
    const isDocx = (blob.type || "").includes("wordprocessingml");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = isDocx ? "resume.docx" : "resume.pdf";
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  async function fetchOwnResume() {
    resumeBtns().forEach(x => { x.disabled = true; });
    try { return await api.blob("/api/users/me/resume-file"); }
    finally { resumeBtns().forEach(x => { x.disabled = false; }); }
  }
  root.querySelector("[data-view-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return; // double-click: one fetch, one tab
    const win = window.open("", "_blank");
    try {
      const blob = await fetchOwnResume();
      if (!stillOpen()) { if (win) win.close(); return; } // closed during fetch: cancel open
      if ((blob.type || "").includes("wordprocessingml")) {
        if (win) win.close();
        downloadResumeBlob(blob);
        toast.success("CV is a Word file — downloaded instead");
        return;
      }
      const pdfBlob = blob.type === "application/pdf"
        ? blob : new Blob([blob], { type: "application/pdf" });
      const url = URL.createObjectURL(pdfBlob);
      if (win && !win.closed) {
        win.location.href = url;
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } else if (window.open(url, "_blank")) {
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      } else {
        URL.revokeObjectURL(url);
        toast.error("Popup blocked — please allow popups for this site to view your resume.");
      }
    } catch (err) {
      if (win) win.close();
      if (stillOpen()) toast.error(err.message || "Could not open your resume");
    }
  });
  root.querySelector("[data-download-resume]")?.addEventListener("click", async (e) => {
    if (e.currentTarget.disabled) return;
    try {
      const blob = await fetchOwnResume();
      if (!stillOpen()) return; // closed during fetch: cancel download
      downloadResumeBlob(blob);
    } catch (err) {
      if (stillOpen()) toast.error(err.message || "Could not download your resume");
    }
  });

  fileInput.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file || isUploadingResume || isSavingProfile) return; // ignore second selection while busy
    isUploadingResume = true;
    fileInput.disabled = true;
    setCloseDisabled(true);
    resumeBtns().forEach(x => { x.disabled = true; });

    // Capture unsaved edits (fields differing from the saved profile) so the
    // resume auto-fill reopen does not discard them.
    const saved = {
      full_name: u.full_name || "", city: u.city || "", phone: u.phone || "",
      education: u.education || "", experience: u.experience || "",
      skills: skillsText(u), bio: u.bio || "",
    };
    const preserved = {};
    for (const [name, savedValue] of Object.entries(saved)) {
      const el = profileForm.elements.namedItem(name);
      if (el && el.value !== savedValue) preserved[name] = el.value;
    }

    saveBtn.disabled = true;
    saveBtn.textContent = "Processing CV...";
    statusText.innerHTML = `<span class="sh-strong sh-text-primary">Reading your resume…</span>`;

    const cap = captureSession();
    try {
      const uploaded = await authVM.uploadResume(file);
      if (!uploaded || !isSessionCurrent(cap)) return;
      toast.success("CV processed! Profile updated automatically.");
      await authVM.loadMe();
      if (!isSessionCurrent(cap)) return;
      // Closed or navigated away during upload: never resurrect the modal.
      if (!stillOpen() || !onDashboard()) return;
      openProfile(preserved); // reopen with extracted data + unsaved edits kept
      // Refresh dashboard data behind the modal WITHOUT a fake hashchange
      // (that closed modal-root and instantly killed the reopened profile).
      // Chat auto-open param was consumed on first load, so this reload
      // cannot retrigger the chat modal over the profile.
      loadDashboardData(lastCtx, dashboardSeq);
    } catch (err) {
      if (!isSessionCurrent(cap)) return;
      toast.error(err.message || "Failed to process CV");
      if (stillOpen()) {
        statusText.innerHTML = `Current: <span class="sh-required">Failed to process.</span>`;
        saveBtn.disabled = false;
        saveBtn.textContent = "Save changes";
      }
    } finally {
      isUploadingResume = false;
      if (stillOpen()) {
        fileInput.disabled = false;
        fileInput.value = "";
        setCloseDisabled(false);
        resumeBtns().forEach(x => { x.disabled = false; });
      }
    }
  });

  root.querySelector("[data-profile-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSavingProfile || isUploadingResume) return;
    const cityInput = profileForm.querySelector('[name="city"]');
    cityInput.value = cityInput.value.trim();
    if (!cityInput.value) { toast.error("Please enter your city."); cityInput.focus(); return; }
    isSavingProfile = true;
    setCloseDisabled(true);
    fileInput.disabled = true; // M4: no CV upload racing the save
    resumeBtns().forEach(x => { x.disabled = true; });
    const fd = new FormData(e.target);

    saveBtn.disabled = true;
    saveBtn.textContent = "Saving...";

    const cap = captureSession();
    try {
      const savedProfile = await authVM.updateProfile({
        full_name: fd.get("full_name"),
        city: fd.get("city"),
        phone: fd.get("phone"),
        education: fd.get("education"),
        experience: fd.get("experience"),
        bio: fd.get("bio"),
        skills: (fd.get("skills") || "").split(",").map(s => s.trim()).filter(Boolean),
      });
      isSavingProfile = false; // allow close() past its mid-save guard
      if (!savedProfile || !isSessionCurrent(cap)) return;
      const wasOpen = stillOpen();
      if (wasOpen) close(); // only close if this same modal is still open
      // Re-render only if still on the originating route (dashboard).
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      isSavingProfile = false;
      if (!isSessionCurrent(cap)) return;
      if (stillOpen()) {
        toast.error(err.message);
        setCloseDisabled(false);
        fileInput.disabled = false;
        resumeBtns().forEach(x => { x.disabled = false; });
        saveBtn.disabled = false;
        saveBtn.textContent = "Save changes";
      }
    }
  });
}

function redirectLogin() {
  setTimeout(() => { window.location.hash = "#/login"; }, 0);
  return `<div class="container section"><p>Redirecting…</p></div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}