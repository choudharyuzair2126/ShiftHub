import { cityDatalist } from "../core/cities.js";
import { session } from "../core/store.js";
import { api } from "../core/api.js";
import { jobsVM } from "../viewmodels/jobs.vm.js";
import { employerVM } from "../viewmodels/employer.vm.js";
import { toast } from "../core/toast.js";
import { openChatModal } from "./chat-modal.view.js";
import { verificationCardHTML, bindVerificationCard } from "./verification.view.js";
import { verificationBadge } from "../viewmodels/verification.vm.js";
import { currentModalEl, isModalCurrent, anyModalOpen } from "../core/modal.js";

let currentApplicants = []; // module-scoped: applicant PII never goes on window
export function clearApplicantsCache() {
  currentApplicants = [];
  applicantsSeq++; // in-flight applicants fetch must not pop a modal after logout/navigation
}
window.addEventListener("hashchange", clearApplicantsCache);
window.addEventListener("sh-session-expired", clearApplicantsCache);

let dashboardSeq = 0;
const onDashboard = () => (window.location.hash.replace(/^#/, "").split("?")[0]) === "/dashboard";

export async function employerDashboardView(ctx) {
  if (!session.user) return redirectLogin();
  const seq = ++dashboardSeq;
  let jobs = [];
  let loadError = "";
  try {
    jobs = await jobsVM.mine();
  } catch (e) {
    loadError = e.message || "Could not load your jobs.";
  }

  setTimeout(() => {
    if (seq !== dashboardSeq || !onDashboard()) return; // navigated away meanwhile
    bind(jobs);
    bindVerificationCard();
    if (ctx && ctx.params && ctx.params.chat && !anyModalOpen()) {
      const appId = Number(ctx.params.chat);
      openChatModal(appId);
      window.history.replaceState(null, null, window.location.pathname + "#/dashboard");
    }
  }, 0);

  return `
  <section class="section">
    <div class="container">
      <div class="flex justify-between items-center mb-6" style="flex-wrap:wrap;gap:1rem">
        <div>
          <div class="badge badge--brand">Employer dashboard</div>
          <h1 class="mt-2">Your postings</h1>
          <p class="text-muted">Manage your job listings and review applicants.</p>
        </div>
        <button class="btn btn--primary" data-new-job>+ Post a job</button>
      </div>

      ${verificationCardHTML()}
      ${loadError ? `<div class="empty"><div class="empty__icon">⚠️</div><h3>Could not load your jobs</h3><p>${escape(loadError)}</p><button class="btn btn--primary mt-4" data-retry-jobs>Try again</button></div>` : jobs.length ? `
        <div class="grid grid--2">
          ${jobs.map(j => `
            <div class="card" style="${j.is_active ? '' : 'opacity: 0.6;'}">
              <div class="card__head">
                <div>
                  <div class="card__title">${escape(j.title)}</div>
                  <div class="text-muted text-sm">📍 ${escape(j.city)} · ${escape(j.job_type)}</div>
                </div>
                <span class="badge ${j.moderation_status === "pending" ? "badge--amber" : j.moderation_status === "rejected" ? "badge--rose" : j.is_active ? "badge--mint" : "badge--slate"}">${j.moderation_status === "pending" ? "⏳ Pending approval" : j.moderation_status === "rejected" ? "❌ Not approved" : j.is_active ? "Active" : "Closed"}</span>
              </div>
              ${j.moderation_status === "pending" ? `<p class="text-sm text-muted mt-2">Waiting for admin approval — students will see this job once it is published.</p>` : ""}
              ${j.moderation_status === "rejected" && j.rejection_reason ? `<p class="text-sm mt-2" style="color:var(--c-danger)">Reason: ${escape(j.rejection_reason)}</p>` : ""}
              <div class="card__meta mt-2">
                <span>💰 ${escape(j.payLabel)}</span>
                ${j.shift ? `<span>⏰ ${escape(j.shift)}</span>` : ""}
              </div>
              <div class="flex gap-2 mt-4" style="flex-wrap: wrap;">
                ${j.moderation_status === "rejected"
                  ? `<button class="btn btn--primary btn--sm" data-edit-job="${escape(j.id)}">✏️ Edit job</button>
                     <button class="btn btn--soft btn--sm" data-resubmit-job="${escape(j.id)}">Resubmit for approval</button>`
                  : j.moderation_status === "pending"
                    ? `<button class="btn btn--primary btn--sm" data-edit-job="${escape(j.id)}">✏️ Edit job</button>`
                    : `<button class="btn btn--soft btn--sm" data-view-apps="${escape(j.id)}">View applicants</button>
                       <button class="btn btn--ghost btn--sm" data-toggle-job="${escape(j.id)}">
                         ${j.is_active ? "Close Job" : "Reopen Job"}
                       </button>`}
                <button class="btn btn--ghost btn--sm" data-del-job="${escape(j.id)}">Delete</button>
              </div>
            </div>`).join("")}
        </div>` : `<div class="empty"><div class="empty__icon">📢</div><h3>No jobs yet</h3><p>Post your first job to start receiving applications.</p></div>`}
    </div>
  </section>`;
}

function bind(jobs) {
  document.querySelector("[data-new-job]")?.addEventListener("click", () => openPostModal());
  document.querySelectorAll("[data-edit-job]").forEach(b =>
    b.addEventListener("click", () => {
      const job = jobs.find(j => Number(j.id) === Number(b.dataset.editJob));
      if (job) openPostModal(job);
    }));
  document.querySelector("[data-retry-jobs]")?.addEventListener("click", () => {
    if (onDashboard()) window.dispatchEvent(new Event("hashchange")); // re-render dashboard
  });
  
  document.querySelectorAll("[data-del-job]").forEach(b => b.addEventListener("click", async () => {
    if (b.disabled) return;
    if (!confirm("Delete this job? This cannot be undone.")) return;
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Deleting…";
    try {
      await jobsVM.remove(Number(b.dataset.delJob));
      toast.success("Job deleted");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
  }));

  document.querySelectorAll("[data-toggle-job]").forEach(b => b.addEventListener("click", async () => {
    if (b.disabled) return; // double-click would toggle twice and cancel itself
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Updating…";
    try {
      await jobsVM.toggleStatus(Number(b.dataset.toggleJob));
      toast.success("Job status updated");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
  }));

  document.querySelectorAll("[data-resubmit-job]").forEach(b => b.addEventListener("click", async () => {
    if (b.disabled) return;
    const rowBtns = b.closest(".flex")?.querySelectorAll("button") || [b];
    rowBtns.forEach(x => { x.disabled = true; });
    const original = b.textContent; b.textContent = "Resubmitting…";
    try {
      await jobsVM.resubmit(Number(b.dataset.resubmitJob));
      toast.success("Job resubmitted — it will go live after admin approval.");
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (e) {
      toast.error(e.message);
      rowBtns.forEach(x => { x.disabled = false; });
      b.textContent = original;
    }
  }));

  document.querySelectorAll("[data-view-apps]").forEach(b =>
    b.addEventListener("click", async () => {
      if (b.disabled) return;
      b.disabled = true;
      try { await openApplicants(Number(b.dataset.viewApps), jobs); }
      finally { b.disabled = false; }
    })
  );
}

// ---------------------------------------------------------------------------
// Post Job Modal with AI Drafting
// ---------------------------------------------------------------------------

function openPostModal(editJob = null) {
  const isEdit = !!editJob;
  const clientRequestId = (crypto.randomUUID ? crypto.randomUUID()
    : `req-${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);
  const root = document.getElementById("modal-root");
  const categories = ["General","Cafe","Restaurant","Retail","Tutoring","Delivery","Office","Events"];
  if (editJob?.category && !categories.includes(editJob.category)) categories.unshift(editJob.category);
  const jobTypes = ["Part-time","Full-time","Internship","Gig"];
  if (editJob?.job_type && !jobTypes.includes(editJob.job_type)) jobTypes.unshift(editJob.job_type);
  const editSkills = Array.isArray(editJob?.required_skills) ? editJob.required_skills.join(", ") : "";
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal>
        <div class="modal__head">
          <h3 style="margin:0">${isEdit ? "Edit job" : "Post a new job"}</h3>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <!-- AI DRAFT BUTTON BANNER -->
        <div style="background:rgba(99, 102, 241, 0.1);border:1px solid rgba(99, 102, 241, 0.2);color:var(--brand-700);padding:.75rem;border-radius:var(--radius-sm);font-size:.85rem;margin-bottom:1.25rem;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem;">
          <span><b>Short on time?</b> Just enter a title and let AI write the rest.</span>
          <button type="button" class="btn btn--primary btn--sm" id="ai-draft-btn">✨ AI Auto-Fill</button>
        </div>

        <form data-job-form>
          <div class="field">
            <label>Job Title <span style="color:var(--c-danger)">*</span></label>
            <input class="input" name="title" required maxlength="150" placeholder="e.g. Barista, Math Tutor" value="${escape(editJob?.title || "")}" />
          </div>
          
          <div class="grid grid--2" style="gap:.75rem">
            <div class="field"><label>City</label><input class="input" name="city" required maxlength="80" value="${escape(editJob?.city || session.user?.city || "")}" list="city-suggestions" />${cityDatalist()}<div class="text-xs text-muted mt-1">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div></div>
            <div class="field"><label>Category</label>
              <select class="select" name="category">
                ${categories.map(c => `<option ${editJob?.category === c ? "selected" : ""}>${escape(c)}</option>`).join("")}
              </select>
            </div>
            <div class="field"><label>Pay</label><input class="input" name="pay" maxlength="60" placeholder="Rs 300/hr" value="${escape(editJob?.pay || "")}" /></div>
            <div class="field"><label>Job type</label>
              <select class="select" name="job_type">${jobTypes.map(t => `<option ${editJob?.job_type === t ? "selected" : ""}>${escape(t)}</option>`).join("")}</select>
            </div>
            <div class="field"><label>Shift</label><input class="input" name="shift" maxlength="60" placeholder="Evenings 5-9 PM" value="${escape(editJob?.shift || "")}" /></div>
            <div class="field"><label>Address</label><input class="input" name="address" maxlength="200" value="${escape(editJob?.address || "")}" /></div>
          </div>
          
          <div class="field"><label>Required skills (comma-separated)</label><input class="input" name="required_skills" placeholder="Communication, POS" value="${escape(editSkills)}" /></div>
          <div class="field"><label>Description</label><textarea class="textarea" name="description" required maxlength="10000">${escape(editJob?.description || "")}</textarea></div>
          ${isEdit ? `<p class="text-sm text-muted">Saving sends the job back for admin approval${editJob.moderation_status === "rejected" && editJob.rejection_reason ? ` (rejected: ${escape(editJob.rejection_reason)})` : ""}.</p>` : ""}
          
          <div class="flex gap-2" style="justify-content:flex-end">
            <button type="button" class="btn btn--ghost" data-close>Cancel</button>
            <button type="submit" class="btn btn--primary" data-post-job-btn>${isEdit ? "Save changes" : "Post job"}</button>
          </div>
        </form>
      </div>
    </div>`;

  let isPosting = false;
  let modalOpen = true; // AI draft arriving after close/submit must do nothing
  const modalEl = currentModalEl();
  const form = root.querySelector("[data-job-form]");
  const initialValues = {};
  form.querySelectorAll("input, textarea, select").forEach(el => {
    if (el.name) initialValues[el.name] = el.value;
  });
  const isDirty = () => [...form.querySelectorAll("input, textarea, select")]
    .some(el => el.name && el.value !== (initialValues[el.name] ?? ""));
  function requestClose() {
    if (isPosting) return; // ✕ / backdrop / Cancel blocked while posting
    if (isDirty() && !confirm(isEdit ? "Discard your job changes?" : "Discard this job draft?")) return;
    close();
  }
  root.querySelectorAll("button[data-close]").forEach(el => el.addEventListener("click", requestClose));
  root.querySelector(".modal-backdrop").addEventListener("click", (e) => {
    if (e.target !== e.currentTarget) return;
    requestClose();
  });
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close(force = false) {
    if (isPosting && !force) return;
    modalOpen = false;
    if (isModalCurrent(modalEl)) root.innerHTML = ""; // only close THIS modal
  }

  const aiBtn = root.querySelector("#ai-draft-btn");

  // --- AI DRAFT LOGIC ---
  aiBtn.addEventListener("click", async () => {
    const title = form.querySelector('[name="title"]').value.trim();
    if (!title) {
      toast.info("Please enter a Job Title first so the AI knows what to write.");
      form.querySelector('[name="title"]').focus();
      return;
    }

    const originalText = aiBtn.textContent;
    aiBtn.disabled = true;
    aiBtn.textContent = "✨ Generating...";

    // Snapshot at click time: anything the employer types/selects while
    // the AI generates must never be overwritten when the draft arrives.
    const snap = {
      title: form.querySelector('[name="title"]').value,
      description: form.querySelector('[name="description"]').value,
      skills: form.querySelector('[name="required_skills"]').value,
      pay: form.querySelector('[name="pay"]').value,
      city: form.querySelector('[name="city"]').value,
      category: form.querySelector('[name="category"]').value,
    };
    try {
      const fd = new FormData(form);
      const payload = {
        title: title,
        pay: fd.get("pay") || "",
        city: fd.get("city") || "",
        category: fd.get("category") || "General",
        job_type: fd.get("job_type") || "Part-time",
        shift: fd.get("shift") || "",
        address: fd.get("address") || ""
      };

      const draft = await jobsVM.draftJob(payload);
      if (!modalOpen || isPosting || !form.isConnected || !isModalCurrent(modalEl)) return; // closed/replaced/submitted meanwhile
      if (form.querySelector('[name="title"]').value !== snap.title) {
        toast.info("Title changed while generating — AI draft not applied. Run AI Auto-Fill again for the new title.");
        return;
      }

      // Populate the form, but never overwrite what the employer typed —
      // neither before the click (confirm first) nor during generation
      // (current value differs from the click-time snapshot: leave it).
      const descEl = form.querySelector('[name="description"]');
      const skillsEl = form.querySelector('[name="required_skills"]');
      const payEl = form.querySelector('[name="pay"]');
      const cityEl = form.querySelector('[name="city"]');
      const categoryEl = form.querySelector('[name="category"]');
      const descUntouched = descEl.value === snap.description;
      const skillsUntouched = skillsEl.value === snap.skills;
      const prefilled = (descUntouched && descEl.value.trim())
        || (skillsUntouched && skillsEl.value.trim());
      const overwrite = !prefilled
        || confirm("AI Auto-Fill will replace your description and skills. Continue?");
      if (!overwrite) { toast.info("AI draft not applied."); return; }
      if (descUntouched && (overwrite || !descEl.value.trim())) descEl.value = draft.description || "";
      if (skillsUntouched && (overwrite || !skillsEl.value.trim())) skillsEl.value = (Array.isArray(draft.required_skills) ? draft.required_skills : []).join(", ");

      if (draft.category && categoryEl.value === snap.category
          && (overwrite || categoryEl.value === "General")) categoryEl.value = draft.category;
      if (draft.pay && payEl.value === snap.pay && !snap.pay.trim()) payEl.value = draft.pay;
      // Backend falls back to the employer's profile city for the draft;
      // show it in the field so the description never names a hidden city.
      if (draft.city && cityEl.value === snap.city && !snap.city.trim()) cityEl.value = draft.city;

      toast.success("AI has drafted the job details! Review, then submit for admin approval.");
    } catch (err) {
      if (modalOpen && form.isConnected) toast.error(err.message || "Failed to generate AI draft.");
    } finally {
      if (modalOpen && form.isConnected) {
        if (!isPosting) aiBtn.disabled = false;
        aiBtn.textContent = originalText;
      }
    }
  });

  // --- SAVE JOB (double-click safe: one click = one job) ---
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isPosting) return;          // ignore double click / double Enter
    const cityInput = form.querySelector('[name="city"]');
    cityInput.value = cityInput.value.trim();
    if (!cityInput.value) { toast.error("Please enter the job city."); cityInput.focus(); return; }
    isPosting = true;

    const submitBtn = form.querySelector("[data-post-job-btn]");
    const closeBtns = root.querySelectorAll("button[data-close]");
    submitBtn.disabled = true;
    submitBtn.textContent = isEdit ? "Saving…" : "Posting…";
    closeBtns.forEach(x => { x.disabled = true; });
    if (aiBtn) aiBtn.disabled = true;

    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd);
    payload.required_skills = (payload.required_skills || "").split(",").map(s => s.trim()).filter(Boolean);
    if (!isEdit) payload.client_request_id = clientRequestId; // same id on retry of this modal

    try {
      if (isEdit) {
        await jobsVM.update(editJob.id, payload); // PATCH /api/jobs/{id}
        toast.success("Job updated — it will go live after admin approval.");
      } else {
        await jobsVM.create(payload);
        toast.success("Job submitted! It will go live after admin approval.");
      }
      isPosting = false;
      if (isModalCurrent(modalEl)) close(true); // only close if same modal still open
      if (onDashboard()) window.dispatchEvent(new Event("hashchange"));
    } catch (err) {
      isPosting = false;            // allow retry only after a real failure
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        submitBtn.disabled = false;
        submitBtn.textContent = isEdit ? "Save changes" : "Post job";
        closeBtns.forEach(x => { x.disabled = false; });
        if (aiBtn) aiBtn.disabled = false;
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Applicants & Profile Modals
// ---------------------------------------------------------------------------

let applicantsSeq = 0;
async function openApplicants(jobId, jobs) {
  const seq = ++applicantsSeq; // only the latest click's modal may win
  const job = jobs.find(j => j.id === jobId);
  let apps;
  try {
    apps = await employerVM.applicants(jobId);
  } catch (e) {
    if (seq === applicantsSeq) toast.error(e.message || "Could not load applicants");
    return;
  }
  if (seq !== applicantsSeq) return; // a newer applicants request superseded this one
  if (!onDashboard()) return; // navigated away while loading: no modal popup
  if (anyModalOpen()) { // another dialog (e.g. Post-a-job draft) opened meanwhile: never overwrite it
    toast.info("Applicants are ready — close the current dialog and tap View applicants again.");
    return;
  }
  const root = document.getElementById("modal-root");

  currentApplicants = apps;

  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,820px)">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">Applicants (${apps.length})</h3>
            <div class="text-muted text-sm">${escape(job?.title || "")}</div>
          </div>
          <div class="flex gap-2">
            <button class="btn btn--primary btn--sm" data-auto-shortlist="${escape(jobId)}">✨ Auto-Shortlist Top 10</button>
            <button class="btn btn--icon btn--ghost" data-close>✕</button>
          </div>
        </div>

        ${apps.length ? `
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Applicant</th>
                  <th>Match</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                ${apps.map(a => `
                  <tr>
                    <td>
                      <div style="font-weight:600;color:var(--c-text)">${escape(a.student_name || `Student #${a.student_id}`)} ${verificationBadge(a.student_verification_status, "student")}</div>
                      <div class="text-xs text-muted" style="margin-top:.15rem">
                        ${a.student_city ? `📍 ${escape(a.student_city)}` : ""}
                        ${a.student_experience ? ` · ⏰ ${escape(a.student_experience)}` : ""}
                      </div>
                    </td>
                    <td><span class="badge badge--brand">${escape(a.match_score)}%</span></td>
                    <td>
                      <select class="select" data-status="${escape(a.id)}" style="padding:.35rem .5rem;font-size:.8rem">
                        ${["pending","shortlisted","rejected","hired"].map(s => `<option ${s === a.status ? "selected" : ""}>${s}</option>`).join("")}
                      </select>
                    </td>
                    <td>
                      <div class="flex gap-2">
                        <button class="btn btn--soft btn--sm" data-view-profile="${escape(a.id)}">Profile</button>
                        <button class="btn btn--ghost btn--sm" data-chat="${escape(a.id)}" data-name="${escape(a.student_name)}" data-job="${escape(job?.title || "")}">Message</button>
                      </div>
                    </td>
                  </tr>`).join("")}
              </tbody>
            </table>
          </div>` : `<div class="empty"><p>No applications yet.</p></div>`}
      </div>
    </div>`;

  const modalEl = currentModalEl();
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() {
    applicantsSeq++;
    if (isModalCurrent(modalEl)) root.innerHTML = "";
    clearApplicantsCache();
  }

  root.querySelector("[data-auto-shortlist]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "✨ Shortlisting…";

    try {
      const res = await employerVM.autoShortlist(jobId);
      toast.success(res?.message || `${res?.shortlisted ?? 0} new applicant(s) shortlisted.`);
      // Reopen refreshed list ONLY if this applicants modal is still open.
      if (isModalCurrent(modalEl)) { close(); openApplicants(jobId, jobs); }
    } catch (err) {
      if (isModalCurrent(modalEl)) {
        toast.error(err.message);
        btn.disabled = false;
        btn.textContent = originalText;
      }
    }
  });

  root.querySelectorAll("[data-status]").forEach(sel => {
    sel.dataset.prevValue = sel.value;
    sel.addEventListener("change", async () => {
      if (sel.disabled) return;
      const prev = sel.dataset.prevValue;
      const next = sel.value;
      sel.disabled = true;
      try {
        await employerVM.setStatus(Number(sel.dataset.status), next);
        sel.dataset.prevValue = next;
        toast.success("Status updated");
      } catch (e) {
        sel.value = prev; // UI must not lie about the saved status
        toast.error(e.message);
      } finally { sel.disabled = false; }
    });
  });

  root.querySelectorAll("[data-view-profile]").forEach(b => {
    b.addEventListener("click", () => {
      const a = currentApplicants.find(x => x.id === Number(b.dataset.viewProfile));
      if (a) openProfileModal(a);
    });
  });

  root.querySelectorAll("[data-chat]").forEach(b => {
    b.addEventListener("click", () => {
      const appId = Number(b.dataset.chat);
      const name = b.dataset.name;
      const job = b.dataset.job;
      close();
      openChatModal(appId, name, job);
    });
  });
}

function openProfileModal(a) {
  const root = document.getElementById("modal-root");
  root.innerHTML = `
    <div class="modal-backdrop" data-close>
      <div class="modal" data-modal style="width:min(100%,640px)">
        <div class="modal__head">
          <div>
            <h3 style="margin:0">${escape(a.student_name || `Student #${a.student_id}`)}</h3>
            <div class="text-muted text-sm">
              Applied ${new Date(a.created_at).toLocaleDateString()} · Match ${escape(a.match_score)}%
            </div>
          </div>
          <button class="btn btn--icon btn--ghost" data-close>✕</button>
        </div>

        <div class="grid grid--2" style="gap:.75rem">
          <div class="card" style="padding:1rem">
            <div class="stat__label">Email</div>
            <div style="margin-top:.25rem;font-size:.92rem;word-break:break-all">
              ${a.student_email ? `<a href="mailto:${escape(encodeURIComponent(a.student_email))}" style="color:var(--brand-600)">${escape(a.student_email)}</a>` : "—"}
            </div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">Phone</div>
            <div style="margin-top:.25rem;font-size:.92rem">
              ${a.student_phone ? `<a href="tel:${escape(encodeURIComponent(a.student_phone))}" style="color:var(--brand-600)">${escape(a.student_phone)}</a>` : "—"}
            </div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">City</div>
            <div style="margin-top:.25rem;font-size:.92rem">${escape(a.student_city || "—")}</div>
          </div>
          <div class="card" style="padding:1rem">
            <div class="stat__label">Experience</div>
            <div style="margin-top:.25rem;font-size:.92rem">${escape(a.student_experience || "—")}</div>
          </div>
        </div>

        <div class="card mt-4" style="padding:1rem">
          <div class="stat__label">Latest Education</div>
          <div style="margin-top:.25rem;font-size:.92rem">${escape(a.student_education || "—")}</div>
        </div>

        ${Array.isArray(a.student_skills) && a.student_skills.length ? `
          <h4 class="mt-6 mb-2" style="font-size:.95rem">Skills</h4>
          <div class="chip-list">
            ${a.student_skills.map(s => `<span class="chip">${escape(s)}</span>`).join("")}
          </div>
        ` : ""}

        ${a.student_bio ? `
          <h4 class="mt-6 mb-2" style="font-size:.95rem">About</h4>
          <p style="font-size:.9rem;white-space:pre-wrap;margin:0">${escape(a.student_bio)}</p>
        ` : ""}

        ${a.cover_note ? `
          <h4 class="mt-6 mb-2" style="font-size:.95rem">Cover note</h4>
          <div style="background:var(--c-bg-soft);border:1px solid var(--c-border);border-radius:var(--radius-md);padding:.85rem;font-size:.9rem;white-space:pre-wrap;color:var(--c-text-soft)">${escape(a.cover_note)}</div>
        ` : ""}

        <h4 class="mt-6 mb-2" style="font-size:.95rem">Resume / CV</h4>
        ${a.student_has_resume
          ? `<div class="flex gap-2" style="flex-wrap:wrap">
               <button type="button" class="btn btn--primary" data-open-resume="${escape(a.id)}" style="display:inline-flex">📄 Open Resume</button>
               <button type="button" class="btn btn--ghost" data-download-resume="${escape(a.id)}" style="display:inline-flex">⬇ Download CV</button>
             </div>`
          : `<div class="empty" style="padding:1.25rem"><p style="margin:0;font-size:.9rem">This applicant hasn't uploaded a resume yet.</p></div>`}

        <div class="flex gap-2 mt-6" style="justify-content:flex-end">
          <button class="btn btn--ghost" data-close>Close</button>
        </div>
      </div>
    </div>`;

  const modalEl = currentModalEl();
  const stillOpen = () => isModalCurrent(modalEl);
  root.querySelectorAll("[data-close]").forEach(el => el.addEventListener("click", close));
  root.querySelector("[data-modal]").addEventListener("click", e => e.stopPropagation());
  function close() { if (stillOpen()) root.innerHTML = ""; clearApplicantsCache(); }

  // Resume opens through the guarded backend endpoint (employer must own
  // the job this student applied to). No storage link is ever shown.
  async function fetchResume(btn) {
    // Disable Open AND Download during the fetch: double-clicking both
    // must not fire two fetches / a tab plus a download.
    const btns = [root.querySelector("[data-open-resume]"),
                  root.querySelector("[data-download-resume]")].filter(Boolean);
    btns.forEach(x => { x.disabled = true; });
    try {
      return await api.blob(`/api/applications/${btn.dataset.openResume || btn.dataset.downloadResume}/resume`);
    } finally {
      btns.forEach(x => { x.disabled = false; });
    }
  }
  function downloadBlob(blob) {
    const isDocx = (blob.type || "").includes("wordprocessingml");
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = isDocx ? "resume.docx" : "resume.pdf";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  const resumeBtn = root.querySelector("[data-open-resume]");
  if (resumeBtn) {
    resumeBtn.addEventListener("click", async () => {
      const win = window.open("", "_blank");
      try {
        const blob = await fetchResume(resumeBtn);
        if (!stillOpen()) { if (win) win.close(); return; } // closed during fetch: cancel open/download
        if ((blob.type || "").includes("wordprocessingml")) {
          // Browsers cannot preview DOCX — download it instead of feeding
          // it to the PDF viewer (which fails to load).
          if (win) win.close();
          downloadBlob(blob);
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
          toast.error("Popup blocked — please allow popups for this site, or use Download CV instead.");
        }
      } catch (err) {
        if (win) win.close();
        if (stillOpen()) toast.error(err.message || "Could not open the resume");
      }
    });
  }
  const downloadBtn = root.querySelector("[data-download-resume]");
  if (downloadBtn) {
    downloadBtn.addEventListener("click", async () => {
      try {
        const blob = await fetchResume(downloadBtn);
        if (!stillOpen()) return; // closed during fetch: cancel download
        downloadBlob(blob);
      } catch (err) {
        if (stillOpen()) toast.error(err.message || "Could not download the resume");
      }
    });
  }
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
