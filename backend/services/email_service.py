"""
Transactional email service for ShiftHub.

Preferred transport: Brevo HTTP API (works on Render / Fly / Vercel
and any host that blocks outbound SMTP).

Fallback transport: Brevo SMTP relay (works locally; blocked on
Render's free tier — kept for local dev convenience).

If neither is configured, emails are printed to the server console.
"""
import html as _html
import smtplib
import ssl
import threading
from concurrent.futures import ThreadPoolExecutor
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from email.utils import formataddr
import httpx

from ..config import get_settings

settings = get_settings()

BREVO_API_URL = "https://api.brevo.com/v3/smtp/email"


def clean_header_value(value: str, max_length: int = 200) -> str:
    """Strip CR/LF and other control characters from anything that can
    land in an email header (display name, subject). A stored name like
    "Ali\r\nBcc: victim@x" must never become header injection via the
    SMTP path or a malformed Brevo payload."""
    cleaned = "".join(
        ch if (ch >= " " and ch != "\x7f") else " "
        for ch in str(value or ""))
    return " ".join(cleaned.split())[:max_length].strip()


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def _send_email_sync(to: str, subject: str, html: str, to_name: str = "") -> bool:
    """
    Send a transactional email.

    Tries Brevo HTTP API first (works everywhere), then SMTP (local dev only),
    then falls back to printing to the console.
    """
    # -------- 1. HTTP API (production-safe) --------
    if settings.BREVO_API_KEY:
        ok = _send_via_brevo_api(to, to_name, subject, html)
        if ok:
            return True
        print("⚠️  Brevo HTTP API failed — trying SMTP fallback…")

    # -------- 2. SMTP (local dev / non-blocked hosts) --------
    if settings.SMTP_HOST and settings.SMTP_USER and settings.SMTP_PASSWORD:
        ok = _send_via_smtp(to, to_name, subject, html)
        if ok:
            return True
        print("⚠️  SMTP also failed — falling back to console output.")

    # -------- 3. No transport: NEVER log the body (it contains
    # verify/reset token links). Log recipient + subject only.
    print(f"📧 [EMAIL NOT SENT — no transport configured] To: <{to}> Subject: {subject}")
    return False


_email_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="shifthub-email")
# ThreadPoolExecutor's internal queue is unbounded; bound pending work so a
# mail-provider outage + request flood can't grow memory without limit.
# Two tiers: bulk mail (job alerts, broadcasts, application updates) may
# use at most 80 of the 120 slots, so 40 slots are always reserved for
# essential mail (verify/reset/email-change links, account-security and
# moderation decisions). Before this, a job-alert flood could fill the
# single queue and a password-reset email — whose token had already been
# rotated, killing the previous link — was silently dropped.
_email_slots = threading.BoundedSemaphore(120)
_bulk_slots = threading.BoundedSemaphore(80)


def send_email(to: str, subject: str, html: str, to_name: str = "",
               essential: bool = False) -> bool:
    """Queue the email on a bounded pool (max 4 threads, max 120 queued)
    so requests never block on Brevo/SMTP latency. Excess mail is dropped
    (logged) rather than queued forever. essential=True mail can use the
    reserved slots bulk mail cannot touch."""
    # Sanitize header-bound values once, for every caller/transport.
    to = clean_header_value(to, 254)
    to_name = clean_header_value(to_name, 120)
    subject = clean_header_value(subject, 200)
    if not essential and not _bulk_slots.acquire(blocking=False):
        print(f"⚠️  Email queue full; dropping email to <{to}> Subject: {subject}")
        return False
    if not _email_slots.acquire(blocking=False):
        if not essential:
            _bulk_slots.release()
        print(f"⚠️  Email queue full; dropping email to <{to}> Subject: {subject}")
        return False
    def _run():
        try:
            _send_email_sync(to, subject, html, to_name)
        except Exception as e:  # a mail failure must never break the caller
            print(f"⚠️  Email send failed to <{to}> Subject: {subject}: "
                  f"{type(e).__name__}: {e}")
        finally:
            _email_slots.release()
            if not essential:
                _bulk_slots.release()
    try:
        _email_pool.submit(_run)
    except Exception:
        _email_slots.release()
        if not essential:
            _bulk_slots.release()
        return False
    return True


# ---------------------------------------------------------------------------
# Transport 1 — Brevo HTTP API
# ---------------------------------------------------------------------------

def _send_via_brevo_api(to: str, to_name: str, subject: str, html: str) -> bool:
    payload = {
        "sender": {
            "name": clean_header_value(settings.BREVO_SENDER_NAME, 120),
            "email": clean_header_value(settings.BREVO_SENDER_EMAIL, 254),
        },
        "to": [
            {"email": to, "name": to_name or to}
        ],
        "subject": subject,
        "htmlContent": html,
    }
    headers = {
        "accept": "application/json",
        "api-key": settings.BREVO_API_KEY,
        "content-type": "application/json",
    }
    try:
        with httpx.Client(timeout=15) as client:
            resp = client.post(BREVO_API_URL, json=payload, headers=headers)
        if resp.status_code in (200, 201, 202):
            print(f"✅ Brevo API: email sent to {to} (status {resp.status_code})")
            return True
        print(f"❌ Brevo API error {resp.status_code}: {resp.text[:300]}")
        return False
    except httpx.TimeoutException:
        print("❌ Brevo API timeout (15s)")
        return False
    except Exception as e:
        print(f"❌ Brevo API failed: {type(e).__name__}: {e}")
        return False


# ---------------------------------------------------------------------------
# Transport 2 — Brevo SMTP relay (fallback)
# ---------------------------------------------------------------------------

def _send_via_smtp(to: str, to_name: str, subject: str, html: str) -> bool:
    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = formataddr(
        (clean_header_value(settings.SMTP_FROM_NAME, 120),
         settings.SMTP_FROM_EMAIL))
    msg["To"] = formataddr((to_name or to, to))
    msg.attach(MIMEText(html, "html", "utf-8"))

    try:
        context = ssl.create_default_context()
        with smtplib.SMTP(settings.SMTP_HOST, settings.SMTP_PORT, timeout=10) as server:
            server.ehlo()
            server.starttls(context=context)
            server.ehlo()
            server.login(settings.SMTP_USER, settings.SMTP_PASSWORD)
            server.sendmail(
                from_addr=settings.SMTP_FROM_EMAIL,
                to_addrs=[to],
                msg=msg.as_string(),
            )
        print(f"✅ Brevo SMTP: email sent to {to}")
        return True
    except smtplib.SMTPAuthenticationError as e:
        print(f"❌ Brevo SMTP auth failed: {e}")
        return False
    except (TimeoutError, OSError) as e:
        print(f"❌ Brevo SMTP network error: {type(e).__name__}: {e}")
        print("   → On Render, port 587 is blocked. Use BREVO_API_KEY instead.")
        return False
    except Exception as e:
        print(f"❌ Brevo SMTP failed: {type(e).__name__}: {e}")
        return False


# ---------------------------------------------------------------------------
# HTML Templates
# ---------------------------------------------------------------------------

def verification_email(name: str, link: str) -> str:
    return f"""
    <div style="font-family:Inter,-apple-system,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;background:#f8fafc;border-radius:14px">
      <h2 style="color:#4f46e5;margin:0 0 12px">Welcome to ShiftHub, {_html.escape(name or "")} 👋</h2>
      <p style="color:#334155;line-height:1.6">Please confirm your email to activate your account.</p>
      <p style="text-align:center;margin:28px 0">
        <a href="{_html.escape(link, quote=True)}" style="background:#4f46e5;color:#fff;padding:14px 26px;border-radius:10px;text-decoration:none;font-weight:600;display:inline-block">Verify Email</a>
      </p>
      <p style="color:#64748b;font-size:13px">Or paste this link into your browser:<br>
        <a href="{_html.escape(link, quote=True)}" style="color:#4f46e5;word-break:break-all">{link}</a>
      </p>
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0">
      <p style="color:#94a3b8;font-size:12px;text-align:center">
        ShiftHub — City-Based Part-Time Jobs for Students
      </p>
    </div>"""


def reset_email(name: str, link: str) -> str:
    return f"""
    <div style="font-family:Inter,-apple-system,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;background:#f8fafc;border-radius:14px">
      <h2 style="color:#4f46e5;margin:0 0 12px">Reset your password</h2>
      <p style="color:#334155;line-height:1.6">Hi {_html.escape(name or "")}, we received a request to reset your ShiftHub password.</p>
      <p style="text-align:center;margin:28px 0">
        <a href="{_html.escape(link, quote=True)}" style="background:#4f46e5;color:#fff;padding:14px 26px;border-radius:10px;text-decoration:none;font-weight:600;display:inline-block">Reset Password</a>
      </p>
      <p style="color:#64748b;font-size:13px">
        This link expires in <strong>30 minutes</strong>.
        If you didn't request this, you can safely ignore this email.
      </p>
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0">
      <p style="color:#94a3b8;font-size:12px;text-align:center">
        ShiftHub — City-Based Part-Time Jobs for Students
      </p>
    </div>"""

def _account_notice(name: str, heading: str, paragraphs) -> str:
    body = "".join(
        f'<p style="color:#334155;line-height:1.6">{para}</p>' for para in paragraphs)
    return f"""
    <div style="font-family:Inter,-apple-system,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;background:#f8fafc;border-radius:14px">
      <h2 style="color:#4f46e5;margin:0 0 12px">{heading}</h2>
      <p style="color:#334155;line-height:1.6">Hi {_html.escape(name or "")},</p>
      {body}
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0">
      <p style="color:#94a3b8;font-size:12px;text-align:center">
        ShiftHub — City-Based Part-Time Jobs for Students
      </p>
    </div>"""


def suspension_email(name: str, reason: str, contact_url: str = "") -> str:
    """Admin-written reason is untrusted text: escape it (and the name)
    before it goes into HTML; keep the admin's line breaks."""
    safe_reason = _html.escape((reason or "").strip()).replace("\n", "<br>")
    contact = "the Contact form on the ShiftHub website"
    if contact_url:
        contact = (f'<a href="{_html.escape(contact_url, quote=True)}" '
                   f'style="color:#4f46e5">the Contact form on the '
                   f"ShiftHub website</a>")
    return _account_notice(name, "Your ShiftHub account has been suspended", [
        "Your ShiftHub account has been suspended by an admin.",
        f"<strong>Reason:</strong> {safe_reason}",
        "You can still log in, but with <strong>limited access</strong>: "
        "you will see this reason, can send an appeal to the admin, and "
        "can resubmit your verification. Jobs, applications, messages "
        "and other features stay unavailable until an admin reactivates "
        "your account.",
        f"If you think this is a mistake, please log in and send an "
        f"appeal from your account-status page, or contact us through {contact}.",
    ])


def account_deleted_email(name: str, by_admin: bool = False,
                          reason: str = "") -> str:
    """Confirmation sent to the (now deleted) account's email. The
    admin-written reason is untrusted text: escape it."""
    paragraphs = [
        ("Your ShiftHub account has been deleted by an admin."
         if by_admin else
         "Your ShiftHub account has been deleted, as you requested."),
    ]
    if by_admin and (reason or "").strip():
        safe_reason = _html.escape(reason.strip()).replace("\n", "<br>")
        paragraphs.append(f"<strong>Reason:</strong> {safe_reason}")
    paragraphs += [
        "Your profile, jobs, applications, messages, saved jobs, "
        "resume, profile picture and verification files have been "
        "removed. This cannot be undone.",
        "For safety and support records, messages you sent through "
        "the Contact form and admin audit records are retained, "
        "detached from your deleted account.",
        "If you did not expect this, please contact the ShiftHub team "
        "through the Contact form on the website.",
    ]
    return _account_notice(name, "Your ShiftHub account has been deleted",
                           paragraphs)


def email_change_email(name: str, link: str) -> str:
    """Confirmation link sent to the NEW address."""
    return f"""
    <div style="font-family:Inter,-apple-system,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:auto;padding:32px;background:#f8fafc;border-radius:14px">
      <h2 style="color:#4f46e5;margin:0 0 12px">Confirm your new email</h2>
      <p style="color:#334155;line-height:1.6">Hi {_html.escape(name or "")}, you asked to change the email on your ShiftHub account to this address. Click below to confirm — your login email only changes once you do.</p>
      <p style="text-align:center;margin:28px 0">
        <a href="{_html.escape(link, quote=True)}" style="background:#4f46e5;color:#fff;padding:14px 26px;border-radius:10px;text-decoration:none;font-weight:600;display:inline-block">Confirm New Email</a>
      </p>
      <p style="color:#64748b;font-size:13px">This link expires in <strong>24 hours</strong>. If you didn't request this, ignore this email — nothing will change.<br>
        Or paste this link into your browser:<br>
        <a href="{_html.escape(link, quote=True)}" style="color:#4f46e5;word-break:break-all">{_html.escape(link)}</a>
      </p>
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0">
      <p style="color:#94a3b8;font-size:12px;text-align:center">
        ShiftHub — City-Based Part-Time Jobs for Students
      </p>
    </div>"""


def email_changed_notice_email(name: str, new_email: str) -> str:
    """Sent to the OLD address after a confirmed email change."""
    return _account_notice(name, "Your ShiftHub email was changed", [
        "The email address on your ShiftHub account has been changed to "
        f"<strong>{_html.escape(new_email or '')}</strong>.",
        "From now on, log in with the new address. This old address no "
        "longer receives ShiftHub account emails.",
        "If you did not make this change, contact the ShiftHub team "
        "immediately through the Contact form on the website.",
    ])


def email_change_requested_notice_email(name: str, new_email: str) -> str:
    """Sent to the OLD address when a change is requested (not yet
    confirmed), so a hijacked session cannot silently move the account."""
    return _account_notice(name, "Email change requested on your ShiftHub account", [
        "A request was made to change the email address on your "
        "ShiftHub account to "
        f"<strong>{_html.escape(new_email or '')}</strong>.",
        "Nothing has changed yet — the new address must confirm via a "
        "link sent to it first. If you did not request this, log in and "
        "change your password right away.",
    ])


def contact_reply_email(name: str, reply_text: str,
                        original_message: str = "") -> str:
    """Admin reply to a Contact Us message. Both texts are untrusted:
    escape them, keep line breaks."""
    safe_reply = _html.escape((reply_text or "").strip()).replace("\n", "<br>")
    paragraphs = [safe_reply]
    if (original_message or "").strip():
        safe_original = _html.escape(
            original_message.strip()).replace("\n", "<br>")
        paragraphs.append(
            '<span style="color:#64748b">Your original message:</span><br>'
            f'<span style="color:#64748b">{safe_original}</span>')
    return _account_notice(name, "Reply from the ShiftHub team", paragraphs)


def reactivation_email(name: str, deactivated: bool = False) -> str:
    """Unsuspension notice. When the account is ALSO deactivated (the
    user paused it themselves), do not say "log in normally" — they
    still land on the reactivate screen."""
    if deactivated:
        return _account_notice(
            name, "Your ShiftHub suspension has been lifted", [
                "Good news — an admin has lifted the suspension on "
                "your ShiftHub account.",
                "Your account is still deactivated (paused by you), "
                "so you cannot use ShiftHub normally yet. Log in and "
                "choose Reactivate to come back.",
            ])
    return _account_notice(name, "Your ShiftHub account has been reactivated", [
        "Good news — your ShiftHub account has been reactivated by an admin.",
        "You can log in again now. Welcome back to ShiftHub.",
    ])


def admin_demoted_email(name: str) -> str:
    """Notice that admin access was removed by the primary admin.
    No password or link is ever included; the account continues as a
    normal student account with the same email and password."""
    return _account_notice(name, "Your ShiftHub admin access was removed", [
        "The primary admin has removed admin access from your "
        "ShiftHub account.",
        "Your account now continues as a normal student account. "
        "You can still log in with the same email and password, but "
        "the admin panel is no longer available to you.",
        "If you did not expect this, contact the ShiftHub team.",
    ])


# ---------------------------------------------------------------------------
# Email preferences (non-essential mail only)
# ---------------------------------------------------------------------------
# Essential mail (email verification, password reset, suspension /
# reactivation, email-change, account-deleted, contact/appeal replies)
# is NEVER gated by these preferences. Only the keys below may be
# turned off by the user (User.email_prefs JSON; missing = True).

EMAIL_PREF_KEYS = ("application_updates", "interview", "announcements")


def email_pref(user, key: str) -> bool:
    """True unless the user explicitly turned this category off.

    Tolerates email_prefs being None, a dict, or a JSON string (legacy /
    partially-migrated rows), and unknown keys default to True so a new
    category never silently stops mail for existing users."""
    prefs = getattr(user, "email_prefs", None) if user is not None else None
    if isinstance(prefs, str):
        try:
            import json as _json
            prefs = _json.loads(prefs) if prefs.strip() else {}
        except Exception:
            prefs = {}
    if not isinstance(prefs, dict):
        return True
    value = prefs.get(key, True)
    # Agree with schemas.normalize_email_prefs on stored representations:
    # only an explicit off value turns a category off. In particular the
    # string "false" (legacy/JSON-string rows) means OFF, not truthy.
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("false", "no", "off", "0"):
            return False
        if lowered in ("true", "yes", "on", "1"):
            return True
        return True
    if isinstance(value, (int, float)):
        return value != 0
    return True


def normalized_email_prefs(user) -> dict:
    """Full {key: bool} view with defaults filled in (for API output)."""
    return {key: email_pref(user, key) for key in EMAIL_PREF_KEYS}


def send_gated_email(user, pref_key: str, subject: str, html: str) -> bool:
    """Queue a non-essential email only if the recipient allows it.
    Returns False (and sends nothing) when the pref is off or the user
    has no address. Callers that need to mock the transport in tests
    should gate with email_pref() and call send_email() themselves."""
    if user is None or not getattr(user, "email", ""):
        return False
    if not email_pref(user, pref_key):
        return False
    return send_email(to=user.email, to_name=getattr(user, "full_name", "") or "",
                      subject=subject, html=html)


# ---------------------------------------------------------------------------
# Non-essential templates (gated by email_prefs at the call site)
# ---------------------------------------------------------------------------

def application_status_email(name: str, job_title: str, status: str,
                             company_name: str = "") -> str:
    safe_job = _html.escape(job_title or "")
    safe_status = _html.escape((status or "").upper())
    at = (f" at <strong>{_html.escape(company_name)}</strong>"
          if (company_name or "").strip() else "")
    return _account_notice(name, "Application update", [
        f"Your application for <strong>{safe_job}</strong>{at} is now "
        f"<strong>{safe_status}</strong>.",
        "Log in to ShiftHub to see the details and message the employer.",
    ])


def new_application_email(employer_name: str, student_name: str,
                          job_title: str) -> str:
    return _account_notice(employer_name, "New application received", [
        f"<strong>{_html.escape(student_name or 'A student')}</strong> "
        f"applied for your job <strong>{_html.escape(job_title or '')}</strong>.",
        "Log in to ShiftHub to review the applicant, their match score "
        "and resume.",
    ])


def application_withdrawn_email(employer_name: str, student_name: str,
                                job_title: str) -> str:
    return _account_notice(employer_name, "Application withdrawn", [
        f"<strong>{_html.escape(student_name or 'A student')}</strong> "
        f"withdrew their application for "
        f"<strong>{_html.escape(job_title or '')}</strong>.",
    ])


def interview_email(name: str, job_title: str, when_text: str,
                    note: str = "", company_name: str = "",
                    cancelled: bool = False,
                    rescheduled: bool = False) -> str:
    """when_text is pre-formatted by the caller in Pakistan time.
    The employer-written note is untrusted: escape it."""
    safe_job = _html.escape(job_title or "")
    at = (f" at <strong>{_html.escape(company_name)}</strong>"
          if (company_name or "").strip() else "")
    if cancelled:
        heading = "Interview cancelled"
        paragraphs = [
            f"Your interview for <strong>{safe_job}</strong>{at} "
            f"scheduled for <strong>{_html.escape(when_text or '')}</strong> "
            "has been cancelled by the employer.",
        ]
    else:
        heading = "Interview rescheduled" if rescheduled else "Interview scheduled"
        paragraphs = [
            f"You have an interview for <strong>{safe_job}</strong>{at} on "
            f"<strong>{_html.escape(when_text or '')}</strong> (Pakistan time).",
        ]
    if (note or "").strip():
        safe_note = _html.escape(note.strip()).replace("\n", "<br>")
        paragraphs.append(f"<strong>Note from the employer:</strong> {safe_note}")
    paragraphs.append("Log in to ShiftHub to see the details.")
    return _account_notice(name, heading, paragraphs)


def verification_decision_email(name: str, approved: bool,
                                organization: str = "",
                                reason: str = "") -> str:
    """Essential mail (never gated by email prefs): admin approved or
    rejected a verification request. Reason/org are untrusted text."""
    org = (f" for <strong>{_html.escape(organization.strip())}</strong>"
           if (organization or "").strip() else "")
    if approved:
        return _account_notice(name, "Verification approved ✓", [
            f"Your verification{org} has been approved. You now have a "
            "verified badge on ShiftHub.",
        ])
    safe_reason = _html.escape((reason or "").strip()).replace("\n", "<br>")
    paragraphs = [f"Your verification request{org} was not approved."]
    if safe_reason:
        paragraphs.append(f"<strong>Reason:</strong> {safe_reason}")
    paragraphs.append(
        "You can submit again with clearer photos/documents from your "
        "ShiftHub account.")
    return _account_notice(name, "Verification not approved", paragraphs)


def job_decision_email(name: str, job_title: str, approved: bool,
                       reason: str = "", live_note: str = "") -> str:
    """Employer job approve/reject notice. Gated by the
    application_updates pref at the call site (send_gated_email)."""
    safe_job = _html.escape(job_title or "")
    if approved:
        paragraphs = [
            f"Your job <strong>{safe_job}</strong> was approved."]
        if (live_note or "").strip():
            paragraphs.append(_html.escape(live_note.strip()))
        heading = ("Job published"
                   if (live_note or "").strip().startswith("It is now live")
                   else "Job approved")
        return _account_notice(name, heading, paragraphs)
    paragraphs = [
        f"Your job <strong>{safe_job}</strong> was not approved."]
    if (reason or "").strip():
        safe_reason = _html.escape(reason.strip()).replace("\n", "<br>")
        paragraphs.append(f"<strong>Reason:</strong> {safe_reason}")
    paragraphs.append(
        "You can edit the job and it will be reviewed again.")
    return _account_notice(name, "Job not approved", paragraphs)


def announcement_email(name: str, title: str, message: str) -> str:
    """Admin broadcast. Gated by the announcements pref at the call
    site. Title/message are admin-written: escape both."""
    safe_title = _html.escape(clean_header_value(title, 120))
    safe_message = _html.escape((message or "").strip()).replace(
        "\n", "<br>")
    return _account_notice(name, safe_title or "ShiftHub announcement",
                           [safe_message])


def admin_invite_email(name: str) -> str:
    """Notification for an admin account created from the admin panel.
    The password was set by the creating admin and is never emailed."""
    return _account_notice(name, "Your ShiftHub admin account", [
        "An admin account has been created for you on ShiftHub.",
        "Log in with your email address and the password the admin "
        "who created your account gave you. Please change it after "
        "your first login (Admin Panel \u2192 Account).",
        "If you did not expect this, ignore this email and contact "
        "the ShiftHub team.",
    ])
