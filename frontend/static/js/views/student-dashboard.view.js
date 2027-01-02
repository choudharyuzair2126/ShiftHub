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
  ? ` <span class="badge badge--rose vd-pill vd-pill--expired">Expired</span>` : "";

// ---- v32 vibrant presentation helpers (real data only) ----
const APP_STATUS_META = {
  pending:     { label: "Pending",     color: "#d97706" },
  shortlisted: { label: "Shortlisted", color: "#0891b2" },
  hired:       { label: "Hired",       color: "#059669" },
  rejected:    { label: "Rejected",    color: "#e11d48" },
  withdrawn:   { label: "Withdrawn",   color: "#64748b" },
};
const appStatusMeta = (status) => APP_STATUS_META[status] || {
  label: String(status || "Update").replace(/[_-]+/g, " "),
  color: "#7c3aed",
};
// Decorative inline-SVG illustration for empty states (no emoji).
function emptyArt(kind = "doc") {
  const glyph = {
    doc: `<rect class="a-indigo" x="46" y="30" width="52" height="66" rx="9"/><path class="a-stroke" d="M58 50h28M58 63h28M58 76h17"/>`,
    bookmark: `<path class="a-violet" d="M52 28h40v70l-20-15-20 15z"/><path class="a-stroke" d="M63 44h18"/>`,
    search: `<circle class="a-teal" cx="66" cy="58" r="27"/><circle cx="66" cy="58" r="17" fill="none" stroke="#fff" stroke-width="5"/><path class="a-stroke" d="M84 78l18 18" stroke="#ea580c"/>`,
  }[kind] || "";
  return `<svg class="vd-art" viewBox="0 0 144 112" aria-hidden="true" focusable="false">
    <circle class="a-soft" cx="72" cy="56" r="50"/>
    <circle class="a-amber" cx="24" cy="30" r="7" opacity=".85"/>
    <circle class="a-cyan" cx="122" cy="82" r="6" opacity=".85"/>
    <circle class="a-orange" cx="116" cy="24" r="4.5"/>
    <path class="a-line" d="M18 96h108" fill="none"/>
    ${glyph}
  </svg>`;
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
  return `<div class="vd-progress__row"><span>Profile strength</span><b>${pct}%</b></div>
    <div class="vd-progress" role="img" aria-label="Profile ${pct}% complete">
      <div class="vd-progress__fill" style="width:${pct}%"></div>
    </div>
    <ul class="vd-check">${items.map(([label, ok]) => `
      <li class="${ok ? "" : "is-todo"}"><span class="${ok ? "vd-check__done" : "vd-check__todo"}">${ok ? icons.check : icons.clock}</span>${escape(label)}</li>`).join("")}
    </ul>
    ${done < items.length ? `<button class="btn btn--soft btn--sm mt-4" data-profile>Complete your profile</button>` : ""}`;
}
// Donut + bars + recent list, computed only from applications already
// loaded in this view (appsState.apps). The note says so when more
// pages exist, so partial counts are never presented as totals.
function paintAppPanels() {
  const chart = document.getElementById("vd-app-chart");
  const recent = document.getElementById("vd-app-recent");
  if (!chart && !recent) return;
  const apps = appsState.apps || [];
  const partial = appsState.hasMore || (appsState.total != null && appsState.total > apps.length);
  const note = partial
    ? `Based on the ${apps.length} application${apps.length === 1 ? "" : "s"} loaded so far — load more below to include the rest.`
    : "Every application you have sent, by current status.";
  if (chart) {
    if (!apps.length) {
      chart.innerHTML = `<div class="vd-chart-empty">${emptyArt("doc")}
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
        <div class="vd-donut-wrap">
          <div class="vd-donut" style="background:conic-gradient(${segments})" role="img"
               aria-label="Applications by status: ${order.map(k => `${escape(appStatusMeta(k).label)} ${counts[k]}`).join(", ")}">
            <div class="vd-donut__center"><span class="vd-donut__num">${apps.length}</span>
            <span class="vd-donut__cap">Loaded applications</span></div>
          </div>
          <ul class="vd-legend">${order.map(k => `
            <li><span class="vd-legend__dot" style="background:${appStatusMeta(k).color}"></span>
            ${escape(appStatusMeta(k).label)}<span class="vd-legend__n">${counts[k]}</span></li>`).join("")}
          </ul>
        </div>
        <div class="vd-bars">${order.map(k => `
          <div><div class="vd-bar__row"><span class="vd-bar__label">${escape(appStatusMeta(k).label)}</span>
            <span class="vd-bar__n">${counts[k]}</span></div>
            <div class="vd-bar__track"><div class="vd-bar__fill"
              style="width:${Math.round((counts[k] / max) * 100)}%;background:${appStatusMeta(k).color}"></div></div>
          </div>`).join("")}
        </div>
        <p class="vd-panel__note mt-3">${escape(note)}</p>`;
    }
  }
  if (recent) {
    if (!apps.length) {
      recent.innerHTML = `<div class="vd-chart-empty"><p>Nothing here yet — when you apply, your latest applications will appear in this list.</p></div>`;
    } else {
      const latest = [...apps]
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .slice(0, 5);
      recent.innerHTML = `<ul class="vd-recent">${latest.map(a => `
        <li><span class="vd-recent__dot" style="background:${appStatusMeta(a.status).color}"></span>
          <div class="vd-recent__main">
            <div class="vd-recent__title"><a href="#/jobs/${escape(a.job_id)}">${escape(a.job_title || `Job #${a.job_id}`)}</a></div>
            <div class="vd-recent__meta">${escape(a.company_name || a.employer_name || "")}${a.created_at ? ` · Applied ${escape(formatDate(a.created_at))}` : ""}</div>
          </div>
          <span class="badge ${escape(a.statusBadge)} vd-pill vd-pill--${escape(a.status)}">${escape(a.status)}</span>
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
  return `<tr><td colspan="5" style="padding-top:0">
    <div class="card ap-interview" data-interview-banner="${escape(a.id)}" style="background:var(--c-bg-soft);border:1px solid var(--brand-300);padding:.85rem 1rem">
      <div class="ap-inline-title">${icons.calendar} Interview ${interviewPast ? "(time has passed)" : "scheduled"}</div>
      <div class="text-sm mt-1">${escape(formatInterviewPKT(a.interview_at))}</div>
      ${location ? `<div class="text-sm mt-1 ap-meta-line">${icons.pin} ${safeLinkHtml(location, escape)}</div>` : ""}
      ${a.interview_note ? `<div class="text-sm text-muted mt-1" style="white-space:pre-wrap;word-break:break-word">${escape(a.interview_note)}</div>` : ""}
      ${responseLabel ? `<div class="text-sm mt-2" style="font-weight:600">${escape(responseLabel)}</div>` : ""}
      ${interviewPast
        ? `<div class="text-sm text-muted mt-2">This interview time has passed, so it can no longer be accepted or declined.</div>`
        : `<div class="flex gap-2 mt-2" style="flex-wrap:wrap">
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
    <td colspan="5" style="padding-top:0">${timelineHTML(a)}</td></tr>`;
}
function timelineHTML(a) {
  const events = Array.isArray(a.timeline) ? a.timeline : [];
  if (!events.length) return "";
  return `<ol class="ap-timeline">
    ${events.map(ev => `<li class="text-sm">
      <b>${escape(timelineLabel(ev?.event))}</b>
      ${ev?.created_at ? `<span class="text-xs text-muted"> · ${escape(formatInterviewPKT(ev.created_at))}</span>` : ""}
      ${ev?.note ? `<div class="text-xs text-muted" style="white-space:pre-wrap;word-break:break-word">${escape(ev.note)}</div>` : ""}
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
  <section class="section ap-page ap-dash vdash vdash--student">
    <div class="container">
      <div class="vd-hero">
        <div class="vd-hero__top">
          <div>
            <span class="badge badge--brand vd-eyebrow">${icons.briefcase} Student dashboard</span>
            <h1 class="mt-2 ap-dash-title">Hi, ${escape(session.user.full_name.split(" ")[0])}</h1>
            <p class="vd-hero__sub">Your applications, saved jobs and recommendations — everything in one place.</p>
          </div>
          <div class="flex gap-2 vd-hero__actions">
            <button class="btn btn--ghost" data-profile>${icons.doc} Edit profile</button>
            <a href="#/messages" class="btn btn--ghost">${icons.chat} Messages</a>
            <a href="#/jobs" class="btn btn--primary">${icons.search} Browse all jobs</a>
          </div>
        </div>
        <div class="ap-profile-summary">
          ${avatarHtml(session.user, { size: 64 })}
          <div class="ap-profile-summary__main">
            <div class="ap-profile-summary__name">${escape(session.user.full_name)}</div>
            <div class="text-sm text-muted">${[session.user.city, session.user.education].filter(Boolean).map(escape).join(" · ") || "Add your city and education so employers can find you."}</div>
            ${Array.isArray(session.user.skills) && session.user.skills.length ? `<div class="chip-list mt-1">${session.user.skills.slice(0, 6).map(s => `<span class="chip">${escape(s)}</span>`).join("")}</div>` : ""}
          </div>
          <span class="vd-hero__badges">
            ${verificationBadge(session.user.verification_status, "student")}
            <span class="badge ${session.user.has_resume ? "badge--mint" : "badge--slate"}">${session.user.has_resume ? "CV uploaded" : "No CV yet"}</span>
          </span>
        </div>
      </div>

      ${verificationCardHTML()}
      <div class="grid grid--3 mb-6 ap-stats vd-metrics">
        <div class="stat vd-metric"><span class="vd-disc">${icons.doc}</span><div>
          <div class="stat__label">Applications</div><div class="stat__value" id="stat-apps">-</div>
          <div class="vd-metric__sub">Jobs you have applied to</div></div></div>
        <div class="stat vd-metric vd-metric--teal"><span class="vd-disc vd-disc--teal">${icons.star}</span><div>
          <div class="stat__label">Recommended</div><div class="stat__value" id="stat-recs">-</div>
          <div class="vd-metric__sub">Strong matches for your profile</div></div></div>
        <div class="stat vd-metric vd-metric--orange"><span class="vd-disc vd-disc--orange">${icons.bookmark}</span><div>
          <div class="stat__label">Saved jobs</div><div class="stat__value" id="stat-saved">-</div>
          <div class="vd-metric__sub">Kept here for later</div></div></div>
        <div class="stat vd-metric vd-metric--violet"><span class="vd-disc vd-disc--violet">${icons.shield}</span><div>
          <div class="stat__label">Identity verification</div><div class="stat__value stat__value--text" id="stat-identity">${({verified:"Verified",pending:"Pending",rejected:"Rejected"})[session.user.verification_status] || "Not verified"}</div>
          <div class="vd-metric__sub">Verified students stand out</div></div></div>
      </div>

      <div class="vd-layout">
        <div class="vd-main">
          <h2 class="ap-section-title"><span class="vd-disc vd-disc--sm">${icons.doc}</span>Your applications</h2>
          <div id="applications-container">
            <div class="empty mt-2"><div class="text-muted">Loading your applications...</div></div>
          </div>

          <h2 class="mt-6 ap-section-title"><span class="vd-disc vd-disc--sm vd-disc--orange">${icons.bookmark}</span>Saved jobs <span class="text-muted" data-saved-count></span></h2>
          <div id="saved-container" class="mt-2">
            <div class="empty mt-2"><div class="text-muted">Loading your saved jobs...</div></div>
          </div>

          <h2 class="mt-6 ap-section-title"><span class="vd-disc vd-disc--sm vd-disc--teal">${icons.star}</span>Recommended for you</h2>
          <div id="recommended-container" class="grid grid--3 mt-2">
            ${Array(3).fill(`
              <div class="card">
                <div class="sk sk--line" style="width:60%"></div>
                <div class="sk sk--line short"></div>
                <div class="sk sk--line" style="margin-top:1rem;height:40px"></div>
                <div class="sk sk--line" style="width:80%"></div>
              </div>
            `).join("")}
            <div style="grid-column: 1 / -1; text-align:center; padding: 1rem;">
              <span class="text-sm text-brand" style="font-weight: 600; color: var(--c-brand-text);">Finding jobs that match your profile…</span>
            </div>
          </div>
        </div>

        <aside class="vd-side">
          <div class="vd-panel">
            <div class="vd-panel__head"><span class="vd-disc vd-disc--sm vd-disc--violet">${icons.eye || icons.search}</span>
              <div><h3 class="vd-panel__title">Applications by status</h3>
              <div class="vd-panel__note">Where your applications stand right now</div></div></div>
            <div id="vd-app-chart"><div class="vd-chart-empty"><p>Loading your application chart…</p></div></div>
          </div>
          <div class="vd-panel">
            <div class="vd-panel__head"><span class="vd-disc vd-disc--sm vd-disc--teal">${icons.clock}</span>
              <div><h3 class="vd-panel__title">Recent activity</h3>
              <div class="vd-panel__note">Your latest applications</div></div></div>
            <div id="vd-app-recent"><div class="vd-chart-empty"><p>Loading recent activity…</p></div></div>
          </div>
          <div class="vd-panel">
            <div class="vd-panel__head"><span class="vd-disc vd-disc--sm">${icons.shield}</span>
              <div><h3 class="vd-panel__title">Your profile</h3>
              <div class="vd-panel__note">A complete profile gets better matches</div></div></div>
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
    ? `<div class="grid grid--3" data-saved-grid>${data.jobs.map(savedJobCard).join("")}</div>
       <div class="flex mt-4" style="justify-content:center" data-saved-more-wrap>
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
    ? `<span class="badge badge--rose vd-pill vd-pill--rejected">Not approved</span>`
    : j.moderation_status === "pending"
      ? `<span class="badge badge--amber vd-pill vd-pill--pending">Pending approval</span>`
      : j.is_active === false
        ? `<span class="badge badge--slate vd-pill vd-pill--closed">Closed</span>` : "";
  const title = viewable
    ? `<a href="#/jobs/${escape(j.id)}" style="color:inherit;text-decoration:none">${escape(j.title)}</a>`
    : escape(j.title);
  return `
  <div class="card ap-job-card" data-saved-card="${escape(j.id)}" style="display:flex;flex-direction:column;height:100%${viewable ? "" : ";opacity:.75"}">
    <div class="card__head">
      <div>
        <div class="card__title">${title}</div>
        <div class="text-muted text-sm">${escape(j.company_name || j.employer_name || "Employer")} · ${icons.pin} ${escape(j.city)}</div>
      </div>
      <span class="flex gap-2" style="flex-wrap:wrap;justify-content:flex-end">${expiredBadge(j)}${badge}</span>
    </div>
    ${j.category || j.job_type ? `<div class="flex gap-2 mt-2" style="flex-wrap:wrap">${j.category ? `<span class="vd-cat-chip">${escape(j.category)}</span>` : ""}${j.job_type ? `<span class="vd-cat-chip">${escape(j.job_type)}</span>` : ""}</div>` : ""}
    <div class="card__meta"><span class="ap-meta-line">${icons.wallet} <span class="vd-pay">${escape(j.payLabel || j.pay || "Negotiable")}</span></span>${j.shift ? `<span class="ap-meta-line">${icons.clock} ${escape(j.shift)}</span>` : ""}</div>
    ${j.saved_at ? `<div class="text-xs text-muted mt-2">Saved ${escape(formatDate(j.saved_at))}</div>` : ""}
    <div class="flex gap-2 mt-4" style="margin-top:auto;padding-top:1rem;flex-wrap:wrap">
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
        <a href="#/jobs/${escape(a.job_id)}" style="font-weight:600;color:var(--c-text);text-decoration:none">
          ${escape(a.job_title || `Job #${a.job_id}`)}
        </a>${expiredBadge(a)}
        <div class="text-xs text-muted" style="margin-top:.15rem">
          ${escape(a.company_name || a.employer_name || "—")}${a.job_city ? ` · ${escape(a.job_city)}` : ""}${a.job_pay ? ` · ${escape(a.job_pay)}` : ""}
        </div>
      </td>
      <td><span class="badge badge--brand">${escape(matchScoreLabel(a.match_score))}</span></td>
      <td><span class="badge ${escape(a.statusBadge)} vd-pill vd-pill--${escape(a.status)}">${escape(a.status)}</span></td>
      <td>${escape(formatDate(a.created_at))}</td>
      <td style="text-align:right;white-space:nowrap">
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
          <div class="table-wrap mt-2 ap-table">
            <table>
              <thead><tr><th>Job</th><th>Match</th><th>Status</th><th>Applied</th>
              <th style="text-align:right">Actions</th></tr></thead>
              <tbody data-apps-tbody>${apps.map(applicationRowHTML).join("")}</tbody>
            </table>
          </div>
          <div class="flex gap-2 mt-3" style="align-items:center;justify-content:space-between;flex-wrap:wrap">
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
    const chart = document.getElementById("vd-app-chart");
    if (chart) chart.innerHTML = `<div class="vd-chart-empty"><p>Your application chart could not be loaded.</p></div>`;
    const recent = document.getElementById("vd-app-recent");
    if (recent) recent.innerHTML = `<div class="vd-chart-empty"><p>Recent activity could not be loaded.</p></div>`;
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
          <div class="empty" style="padding: 3rem 1rem; grid-column: 1 / -1;">
            ${emptyArt("search")}
            <h3>No strong matches found</h3>
            <p style="max-width: 400px; margin: 0 auto;">We only show jobs where your match score is 50% or higher. Add more skills, your latest education, or your city in your profile to get better recommendations.</p>
            <button class="btn btn--primary mt-4" data-profile>Update Profile</button>
          </div>`;
        bindProfileAction();
      } else {
        recContainer.innerHTML = recs.slice(0, 6).map(r => `
            <div class="card card--hover ap-job-card" style="display:flex;flex-direction:column;height:100%">
              <div class="card__head">
                <div>
                  <div class="card__title"><a href="#/jobs/${escape(r.job.id)}" style="color:inherit;text-decoration:none">${escape(r.job.title)}</a></div>
                  <div class="text-muted text-sm">${escape(r.job.company_name || r.job.employer_name || "Employer")} · ${icons.pin} ${escape(r.job.city)}</div>
                  ${r.job.category || r.job.job_type ? `<div class="flex gap-2 mt-2" style="flex-wrap:wrap">${r.job.category ? `<span class="vd-cat-chip">${escape(r.job.category)}</span>` : ""}${r.job.job_type ? `<span class="vd-cat-chip">${escape(r.job.job_type)}</span>` : ""}</div>` : ""}
                </div>
                <div class="match" style="--p:${scorePercent(r.score) ?? 0}">${scorePercent(r.score) ?? "—"}</div>
              </div>
              
              ${r.job.match_reason ? `
                <div class="vd-insight" style="flex:1;">
                  <span class="ap-insight-label">Why this matches:</span> ${escape(r.job.match_reason)}
                </div>
              ` : ""}
              
              <div class="mt-2">${verificationBadge(r.job.employer_verification_status)}</div>
              <div class="card__meta mt-2"><span class="ap-meta-line">${icons.wallet} <span class="vd-pay">${escape(r.job.payLabel)}</span></span>${r.job.shift ? `<span class="ap-meta-line">${icons.clock} ${escape(r.job.shift)}</span>` : ""}</div>
              <div class="mt-1">${deadlineHtml(r.job)}</div>
              <div class="flex gap-2 mt-4" style="margin-top:auto;padding-top:1rem;flex-wrap:wrap">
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
    if (c) c.innerHTML = `<p class="text-danger" style="grid-column: 1 / -1;">Failed to load AI recommendations.</p>`;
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
    <div class="modal-backdrop ap-backdrop" data-close>
      <div class="modal ap-modal" data-modal>
        <div class="modal__head">
          <h3 style="margin:0">Edit profile</h3>
          <button class="btn btn--icon btn--ghost ap-close" data-close aria-label="Close">${icons.x}</button>
        </div>
        
        <div style="background:var(--brand-50);border:1px solid var(--brand-200);color:var(--c-brand-text);padding:.75rem;border-radius:var(--radius-sm);font-size:.85rem;margin-bottom:1.25rem;display:flex;gap:.5rem;align-items:center;">
          <span class="ap-tip-icon" aria-hidden="true">${icons.doc}</span>
          <span><b>Tip:</b> Upload your CV below and we will fill in your profile details from it.</span>
        </div>

        ${avatarSectionHTML()}
        <form data-profile-form>
          <div class="field"><label>Full name</label><input class="input" name="full_name" maxlength="120" value="${escape(u.full_name)}" /></div>
          <div class="field"><label>City</label><input class="input" name="city" required maxlength="80" value="${escape(u.city || "")}" list="city-suggestions" />${cityDatalist()}<div class="text-xs text-muted mt-1">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div></div>
          <div class="field"><label>Phone</label><input class="input" name="phone" maxlength="30" value="${escape(u.phone || "")}" /></div>
          <div class="field"><label>Latest Education / Degree</label><input class="input" name="education" maxlength="255" value="${escape(u.education || "")}" placeholder="e.g. BS Computer Science" /></div>
          <div class="field"><label>Total Experience</label><input class="input" name="experience" maxlength="255" value="${escape(u.experience || "")}" placeholder="e.g. 2 years" /></div>
          <div class="field"><label>Skills (comma-separated)</label><input class="input" name="skills" value="${escape(skillsText(u))}" /></div>
          <div class="field"><label>Bio</label><textarea class="textarea" name="bio" maxlength="2000">${escape(u.bio || "")}</textarea></div>
          
          <div class="field" style="margin-top:1.5rem; padding-top:1.5rem; border-top:1px dashed var(--c-border);">
            <label>Resume / CV</label>
            <input class="input" type="file" name="resume" accept=".pdf,.docx" />
            <div class="text-xs text-muted mt-1" id="cv-status-text">
              ${u.has_resume ? `Current resume uploaded. <button type="button" class="btn btn--ghost btn--sm" data-view-resume>${icons.doc} View resume</button> <button type="button" class="btn btn--ghost btn--sm" data-download-resume>Download CV</button> <button type="button" class="btn btn--ghost btn--sm" data-delete-resume>Delete resume</button>` : "Select a PDF or Word file to auto-fill your profile."}
            </div>
          </div>
          
          <div class="flex gap-2" style="justify-content:flex-end; margin-top:1.5rem;">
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
    statusText.innerHTML = `<span style="color:var(--c-brand-text);font-weight:600">Reading your resume…</span>`;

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
        statusText.innerHTML = `Current: <span style="color:var(--c-danger)">Failed to process.</span>`;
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