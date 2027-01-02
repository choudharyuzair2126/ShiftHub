import { session, captureSession, isSessionCurrent } from "../core/store.js";
import { toast } from "../core/toast.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { icons } from "../core/icons.js";

// Shared bookmark/save toggle for job cards (jobs page, home latest,
// recommendations, saved-jobs section) and the job detail page.
//
// Visibility: students get the real toggle; guests see the button and
// are prompted to sign in; employers/admins (and suspended users, who
// cannot browse jobs anyway) don't see it at all.
//
// Sync: every button for a job in the document flips together
// (optimistic, rolled back on error), and a "sh-saved-jobs-changed"
// event {jobId, is_saved, saved_count} lets the student dashboard
// update its Saved jobs section/count. A per-job in-flight set makes
// double-clicks (on any copy of the button) a no-op.

const inFlight = new Set();
// A toggle in flight during logout/user-switch must not block (or
// paint into) the next session.
window.addEventListener("sh-session-changed", () => inFlight.clear());
window.addEventListener("sh-session-expired", () => inFlight.clear());

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export function saveJobButtonHTML(job, { size = "sm" } = {}) {
  const u = session.user;
  if (u && (u.role !== "student" || u.is_suspended)) return "";
  const saved = !!job.is_saved;
  return `<button type="button" class="btn ${saved ? "btn--soft" : "btn--ghost"} btn--${size} job-action-btn job-action-btn--save sh-action-btn sh-save-btn${saved ? " is-saved" : ""}"
    data-save-job="${escape(job.id)}" data-saved="${saved ? "1" : "0"}"
    aria-pressed="${saved}" aria-label="${saved ? "Remove from saved jobs" : "Save this job"}"
    title="${saved ? "Remove from saved jobs" : "Save this job"}"
    >${icons.bookmark} ${saved ? "Saved" : "Save"}</button>`;
}

function paintButtons(jobId, saved) {
  document.querySelectorAll(`[data-save-job="${jobId}"]`).forEach(b => {
    b.dataset.saved = saved ? "1" : "0";
    b.setAttribute("aria-pressed", String(saved));
    b.title = saved ? "Remove from saved jobs" : "Save this job";
    b.setAttribute("aria-label", b.title);
    b.innerHTML = `${icons.bookmark} ${saved ? "Saved" : "Save"}`;
    b.classList.toggle("btn--soft", saved);
    b.classList.toggle("btn--ghost", !saved);
    b.classList.toggle("is-saved", saved);
  });
}

export function bindSaveJobButtons(root = document) {
  root.querySelectorAll("[data-save-job]").forEach(btn => {
    if (btn.dataset.boundSave === "1") return;
    btn.dataset.boundSave = "1";
    btn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation(); // never trigger a surrounding card link
      const jobId = Number(btn.dataset.saveJob);
      if (!jobId || inFlight.has(jobId)) return; // double-click guard
      if (!session.user) {
        toast.info("Sign in as a student to save jobs.");
        window.location.hash = "#/login";
        return;
      }
      if (session.user.role !== "student") return; // button hidden for them anyway
      const wasSaved = btn.dataset.saved === "1";
      const cap = captureSession();
      inFlight.add(jobId);
      paintButtons(jobId, !wasSaved); // optimistic
      try {
        const res = wasSaved ? await jobsVM.unsave(jobId)
                             : await jobsVM.save(jobId);
        if (!isSessionCurrent(cap)) return; // session changed: no paint/toast
        const isSaved = !!res.is_saved;
        paintButtons(jobId, isSaved); // server truth wins
        document.querySelectorAll("[data-saved-count]").forEach(el => {
          el.textContent = `(${res.saved_count})`;
        });
        window.dispatchEvent(new CustomEvent("sh-saved-jobs-changed", {
          detail: { jobId, is_saved: isSaved, saved_count: res.saved_count },
        }));
        toast.success(isSaved ? "Job saved." : "Removed from saved jobs.");
      } catch (err) {
        if (!isSessionCurrent(cap)) return;
        paintButtons(jobId, wasSaved); // rollback
        toast.error(err.message || "Could not update saved jobs.");
      } finally {
        inFlight.delete(jobId);
      }
    });
  });
}
