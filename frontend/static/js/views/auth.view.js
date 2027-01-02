import { cityDatalist } from "../core/cities.js";
import { session } from "../core/store.js";

export function loginView() {
  return authShell("Welcome back", "Sign in to continue to ShiftHub", `
    <form data-form="login">
      <div class="field">
        <label>Email</label>
        <input class="input" type="email" name="email" autocomplete="email" required placeholder="you@example.com" />
      </div>
      <div class="field">
        <label>Password</label>
        <input class="input" type="password" name="password" autocomplete="current-password" required placeholder="••••••••" />
      </div>
      <button class="btn btn--primary w-full mt-2" type="submit">Sign in</button>
    </form>
    <div class="flex justify-between mt-4 text-sm">
      <a href="#/forgot">Forgot password?</a>
      <a href="#/register">Create account</a>
    </div>
  `);
}

export function registerView() {
  return authShell("Create your account", "Join ShiftHub in under a minute", `
    <form data-form="register">
      
      <div class="field">
        <label>I am a…</label>
        <!-- Toggles the company name field based on selection -->
        <select class="select" name="role" data-role-select>
          <option value="student">Student looking for work</option>
          <option value="employer">Employer posting jobs</option>
        </select>
      </div>

      <div class="field"><label>Full name</label><input class="input" name="full_name" autocomplete="name" required maxlength="120" placeholder="Jane Doe" /></div>
      
      <!-- Hidden by default, shows if user selects Employer -->
      <div class="field" id="company-name-field" style="display: none;">
        <label>Company Name</label>
        <input class="input" name="company_name" autocomplete="organization" maxlength="120" placeholder="e.g. Tech Corp" />
      </div>

      <div class="field"><label>Email</label><input class="input" type="email" name="email" autocomplete="email" required placeholder="you@example.com" /></div>
      <div class="field"><label>City</label><input class="input" name="city" autocomplete="address-level2" required maxlength="80" placeholder="Sahiwal" list="city-suggestions" />${cityDatalist()}<div class="text-xs text-muted mt-1">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div></div>
      <div class="field"><label>Password</label><input class="input" type="password" name="password" autocomplete="new-password" minlength="8" required placeholder="At least 8 characters" /></div>
      <button class="btn btn--primary w-full mt-2" type="submit">Create account</button>
    </form>
    <div class="text-sm mt-4 text-center">Already have an account? <a href="#/login">Sign in</a></div>
  `);
}

export function forgotView() {
  return authShell("Forgot password", "We'll email you a reset link", `
    <form data-form="forgot">
      <div class="field"><label>Email</label><input class="input" type="email" name="email" autocomplete="email" required /></div>
      <button class="btn btn--primary w-full mt-2" type="submit">Send reset link</button>
    </form>
    <div class="text-sm mt-4 text-center"><a href="#/login">← Back to sign in</a></div>
  `);
}

export function resetView() {
  return authShell("Reset password", "Choose a new password for your account", `
    <form data-form="reset">
      <div class="field"><label>New password</label><input class="input" type="password" name="new_password" autocomplete="new-password" minlength="8" required placeholder="At least 8 characters" /></div>
      <button class="btn btn--primary w-full mt-2" type="submit">Update password</button>
    </form>
  `);
}

export function verifyPendingView() {
  const u = session.user;
  if (!u) { // guest guard: no resend/sign-out for a session that doesn't exist
    return `
  <div class="auth-wrap">
    <div class="auth-card" style="max-width:520px">
      <div class="text-center mb-4">
        <div style="font-size:3.25rem;line-height:1;margin-bottom:.5rem">📬</div>
        <h2>Verify your email</h2>
        <p class="text-muted text-sm" style="margin-top:.5rem">Sign in first, then we can resend your verification email.</p>
      </div>
      <div class="flex flex-col gap-2 mt-4">
        <a href="#/login" class="btn btn--primary w-full">Sign in</a>
        <a href="#/register" class="btn btn--ghost w-full">Create account</a>
      </div>
    </div>
  </div>`;
  }
  if (u.is_verified) {
    const target = u.role === "admin" ? "#/admin" : "#/dashboard";
    const label = u.role === "admin" ? "Open Admin Panel" : "Go to Dashboard";
    return `
  <div class="auth-wrap">
    <div class="auth-card" style="max-width:520px">
      <div class="text-center mb-4">
        <div style="font-size:3.25rem;line-height:1;margin-bottom:.5rem">✅</div>
        <h2>Email already verified</h2>
        <p class="text-muted text-sm" style="margin-top:.5rem">Your account is active.</p>
      </div>
      <a href="${target}" class="btn btn--primary w-full mt-4">${label}</a>
    </div>
  </div>`;
  }
  const email = u?.email || "your email";
  const firstName = (u?.full_name || "there").split(" ")[0];

  return `
  <div class="auth-wrap">
    <div class="auth-card" style="max-width:520px">
      <div class="text-center mb-4">
        <div style="font-size:3.25rem;line-height:1;margin-bottom:.5rem">📬</div>
        <h2>Verify your email</h2>
        <p class="text-muted text-sm" style="margin-top:.5rem">
          Hi ${escape(firstName)}, we've sent a verification link to
          <br>
          <b style="color:var(--c-text);word-break:break-all">${escape(email)}</b>
        </p>
      </div>

      <div class="card" style="background:var(--c-bg-soft);padding:1rem;border:1px solid var(--c-border)">
        <p style="margin:0;font-size:.88rem;line-height:1.55">
          Click the link in the email to activate your account.
          <br><br>
          <b>Didn't receive it?</b> Check your spam folder, or click the button below to resend.
        </p>
      </div>

      <div class="flex flex-col gap-2 mt-4">
        <button class="btn btn--primary w-full" data-resend-verify>Resend verification email</button>
        <button class="btn btn--ghost w-full" data-logout>Sign out</button>
      </div>

      <div class="text-sm mt-4 text-center text-muted">
        Already verified? <a href="#/login">Sign in</a>
      </div>
    </div>
  </div>`;
}

function authShell(title, subtitle, body) {
  return `
  <div class="auth-wrap">
    <div class="auth-card">
      <div class="text-center mb-4">
        <div class="brand__mark" style="margin:auto">S</div>
        <h2 class="mt-4">${title}</h2>
        <p class="text-muted text-sm">${subtitle}</p>
      </div>
      ${body}
    </div>
  </div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
