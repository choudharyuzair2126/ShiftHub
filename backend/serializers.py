"""Response helpers that must not leak stored private paths."""
from typing import Optional

from .models import Application, Job, User, deadline_is_expired
from .shift import normalize_shift
from .schemas import (ApplicationOut, JobOut, UserOut, normalize_email_prefs)


def user_out(user: User) -> UserOut:
    out = UserOut.model_validate(user)
    # Never send the stored resume path/URL to the browser. The file is
    # served only through the authenticated resume endpoints.
    out.has_resume = bool(user.resume_path)
    # Same for the avatar path: only has_avatar leaves the server.
    out.has_avatar = bool(getattr(user, "has_avatar", False))
    out.email_prefs = normalize_email_prefs(getattr(user, "email_prefs", None))
    return out


def job_out(job: Job, is_saved: bool = False, saved_at=None) -> JobOut:
    """JobOut with employer enrichment, deadline expiry and the
    employer's avatar flag (never the avatar path itself)."""
    out = JobOut.model_validate(job)
    # Legacy rows may store a bare "5-9 PM"; display the canonical
    # "Evening (5–9 PM)" (stored value is rewritten on next edit).
    out.shift = normalize_shift(out.shift)
    employer = None
    try:
        employer = job.employer
    except Exception:  # detached/expired session
        employer = None
    out.employer_name = employer.full_name if employer else None
    out.company_name = employer.company_name if employer else None
    out.employer_verification_status = (
        (employer.verification_status or "unverified") if employer
        else "unverified")
    out.employer_has_avatar = bool(employer and employer.has_avatar)
    out.is_expired = deadline_is_expired(getattr(job, "deadline", None))
    out.is_saved = bool(is_saved)
    if saved_at is not None:
        out.saved_at = saved_at
    return out


def application_out(application: Application,
                    timeline: Optional[list] = None) -> ApplicationOut:
    """ApplicationOut; the applications router may pass a preloaded
    timeline ([{event, created_at, note}] or ApplicationEvent rows),
    otherwise it is read from application.events."""
    out = ApplicationOut.model_validate(application)
    if timeline is not None:
        out.timeline = ApplicationOut.model_validate(
            {**out.model_dump(), "timeline": timeline}).timeline
    return out
