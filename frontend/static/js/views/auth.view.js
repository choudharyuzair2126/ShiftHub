import { cityDatalist } from "../core/cities.js";
import { icons } from "../core/icons.js";
import { session } from "../core/store.js";

// Split-panel auth shell: editorial statement rail on the left, the
// form (or notice state) on the right. Form hooks are the contract
// with app.js: data-form="login|register|forgot|reset" + field names,
// data-resend-verify and data-logout on the verify-pending state.
// Reactivate / confirm-email-change states live in
// account-sections.view.js and reuse the legacy .auth-wrap/.auth-card
// classes styled alongside .sh-auth in the stylesheet.

export function loginView() {
  return authShell("Welcome back", "Sign in to continue to ShiftHub", `
    <form data-form="login" class="sh-auth__form">
      <div class="field">
        <label for="auth-email">Email</label>
        <input class="input" id="auth-email" type="email" name="email" required autocomplete="email" placeholder="you@example.com" />
      </div>
      <div class="field">
        <label for="auth-password">Password</label>
        <input class="input" id="auth-password" type="password" name="password" required autocomplete="current-password" placeholder="Your password" />
      </div>
      <button class="btn btn--primary w-full" type="submit">Sign in</button>
    </form>
    <div class="sh-auth__links">
      <a href="#/forgot">Forgot password?</a>
      <a href="#/register">Create account</a>
    </div>
  `);
}

export function registerView() {
  return authShell("Create your account", "For students looking for shift work, and employers posting it", `
    <form data-form="register" class="sh-auth__form">
      <div class="field">
        <label for="auth-role">I am a</label>
        <!-- Toggles the company name field based on selection -->
        <select class="select" id="auth-role" name="role" onchange="document.getElementById('company-name-field').style.display = this.value === 'employer' ? 'grid' : 'none';">
          <option value="student">Student looking for work</option>
          <option value="employer">Employer posting jobs</option>
        </select>
      </div>

      <div class="field">
        <label for="auth-full-name">Full name</label>
        <input class="input" id="auth-full-name" name="full_name" required maxlength="120" autocomplete="name" placeholder="Your full name" />
      </div>

      <!-- Hidden by default, shows if user selects Employer -->
      <div class="field" id="company-name-field" style="display: none;">
        <label for="auth-company-name">Company Name</label>
        <input class="input" id="auth-company-name" name="company_name" maxlength="120" autocomplete="organization" placeholder="e.g. Chai Point Cafe" />
      </div>

      <div class="field">
        <label for="auth-email">Email</label>
        <input class="input" id="auth-email" type="email" name="email" required autocomplete="email" placeholder="you@example.com" />
      </div>
      <div class="field">
        <label for="auth-city">City</label>
        <input class="input" id="auth-city" name="city" required maxlength="80" placeholder="Sahiwal" list="city-suggestions" />${cityDatalist()}
        <div class="sh-auth__hint">Enter a real city name — cities not in the list are AI-verified and may take a few seconds</div>
      </div>
      <div class="field">
        <label for="auth-password">Password</label>
        <input class="input" id="auth-password" type="password" name="password" minlength="8" required autocomplete="new-password" placeholder="At least 8 characters" />
      </div>
      <button class="btn btn--primary w-full" type="submit">Create account</button>
    </form>
    <div class="sh-auth__alt">Already have an account? <a href="#/login">Sign in</a></div>
  `);
}

export function forgotView() {
  return authShell("Forgot password", "We'll email you a reset link", `
    <form data-form="forgot" class="sh-auth__form">
      <div class="field">
        <label for="auth-email">Email</label>
        <input class="input" id="auth-email" type="email" name="email" required autocomplete="email" placeholder="you@example.com" />
      </div>
      <button class="btn btn--primary w-full" type="submit">Send reset link</button>
    </form>
    <div class="sh-auth__alt"><a href="#/login">Back to sign in</a></div>
  `);
}

export function resetView() {
  return authShell("Reset password", "Choose a new password for your account", `
    <form data-form="reset" class="sh-auth__form">
      <div class="field">
        <label for="auth-new-password">New password</label>
        <input class="input" id="auth-new-password" type="password" name="new_password" minlength="8" required autocomplete="new-password" placeholder="At least 8 characters" />
      </div>
      <button class="btn btn--primary w-full" type="submit">Update password</button>
    </form>
  `);
}

export function verifyPendingView() {
  const u = session.user;
  if (!u) { // guest guard: no resend/sign-out for a session that doesn't exist
    return noticeShell(icons.doc, "Verify your email",
      "Sign in first, then we can resend your verification email.", `
      <div class="sh-auth__stack">
        <a href="#/login" class="btn btn--primary w-full">Sign in</a>
        <a href="#/register" class="btn btn--ghost w-full">Create account</a>
      </div>`);
  }
  if (u.is_verified) {
    const target = u.role === "admin" ? "#/admin" : "#/dashboard";
    const label = u.role === "admin" ? "Open Admin Panel" : "Go to Dashboard";
    return noticeShell(icons.check, "Email already verified",
      "Your account is active.", `
      <a href="${target}" class="btn btn--primary w-full">${label}</a>`);
  }
  const email = u?.email || "your email";
  const firstName = (u?.full_name || "there").split(" ")[0];

  return noticeShell(icons.doc, "Verify your email", `
      Hi ${escape(firstName)}, we've sent a verification link to
      <b class="sh-auth__email">${escape(email)}</b>`, `
      <div class="sh-auth__notice-box">
        <p>Click the link in the email to activate your account.</p>
        <p><b>Didn't receive it?</b> Check your spam folder, or click the button below to resend.</p>
      </div>
      <div class="sh-auth__stack">
        <button class="btn btn--primary w-full" data-resend-verify>Resend verification email</button>
        <button class="btn btn--ghost w-full" data-logout>Sign out</button>
      </div>
      <div class="sh-auth__alt">Already verified? <a href="#/login">Sign in</a></div>`);
}

function authShell(title, subtitle, body) {
  return `
  <div class="sh-auth">
    <div class="container sh-auth__split">
      <aside class="sh-auth__rail">
        <span class="brand__mark sh-auth__mark" aria-hidden="true">S</span>
        <p class="sh-auth__statement">Shift work for students, posted by local employers.</p>
        <ul class="sh-auth__points">
          <li>${icons.briefcase}<span>Part-time and shift jobs near your city</span></li>
          <li>${icons.shield}<span>Verified students and employers</span></li>
          <li>${icons.chat}<span>Message about a job before you start</span></li>
          <li>${icons.clock}<span>Shift timing and pay shown on every job</span></li>
        </ul>
        <p class="sh-auth__rail-foot">Students · Employers · All cities in Pakistan</p>
      </aside>
      <div class="sh-auth__panel">
        <header class="sh-auth__head">
          <p class="sh-eyebrow">ShiftHub account</p>
          <h1>${title}</h1>
          <p class="sh-auth__subtitle">${subtitle}</p>
        </header>
        ${body}
      </div>
    </div>
  </div>`;
}

// Notice states (verify-pending) share the split shell; the icon disc
// and centred copy replace the form head.
function noticeShell(icon, title, subtitle, body) {
  return `
  <div class="sh-auth">
    <div class="container sh-auth__split">
      <aside class="sh-auth__rail">
        <span class="brand__mark sh-auth__mark" aria-hidden="true">S</span>
        <p class="sh-auth__statement">Shift work for students, posted by local employers.</p>
        <ul class="sh-auth__points">
          <li>${icons.briefcase}<span>Part-time and shift jobs near your city</span></li>
          <li>${icons.shield}<span>Verified students and employers</span></li>
          <li>${icons.chat}<span>Message about a job before you start</span></li>
          <li>${icons.clock}<span>Shift timing and pay shown on every job</span></li>
        </ul>
        <p class="sh-auth__rail-foot">Students · Employers · All cities in Pakistan</p>
      </aside>
      <div class="sh-auth__panel sh-auth__panel--notice">
        <div class="sh-auth__icon" aria-hidden="true">${icon}</div>
        <h1>${title}</h1>
        <p class="sh-auth__subtitle">${subtitle}</p>
        ${body}
      </div>
    </div>
  </div>`;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
