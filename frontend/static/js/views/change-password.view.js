import { authVM } from "../viewmodels/auth.vm.js";
import { toast } from "../core/toast.js";

// Shared "Change password" section for the student/employer profile modals.
export function changePasswordHTML() {
  return `
  <div style="margin-top:1.5rem;padding-top:1.5rem;border-top:1px dashed var(--c-border)">
    <h4 style="margin:0 0 .75rem">Change password</h4>
    <div class="field"><label>Current password</label>
      <input class="input" type="password" data-cp-current autocomplete="current-password" /></div>
    <div class="field"><label>New password (at least 8 characters)</label>
      <input class="input" type="password" data-cp-new autocomplete="new-password" minlength="8" /></div>
    <button type="button" class="btn btn--soft btn--sm" data-cp-submit>Change password</button>
    <div class="text-xs text-muted mt-1">Changing it signs out your other sessions.</div>
  </div>`;
}

export function bindChangePassword(root) {
  const btn = root.querySelector("[data-cp-submit]");
  if (!btn) return;
  btn.addEventListener("click", async () => {
    if (btn.disabled) return;
    const current = root.querySelector("[data-cp-current]").value;
    const next = root.querySelector("[data-cp-new]").value;
    if (!current) { toast.error("Enter your current password."); return; }
    if (next.length < 8) { toast.error("New password must be at least 8 characters."); return; }
    btn.disabled = true;
    btn.textContent = "Changing…";
    try {
      await authVM.changePassword(current, next);
      root.querySelector("[data-cp-current]").value = "";
      root.querySelector("[data-cp-new]").value = "";
      toast.success("Password changed.");
    } catch (e) {
      toast.error(e.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Change password";
    }
  });
}
