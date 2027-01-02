"""Clear stranded interviews when a job/application becomes
unavailable (job edited back to pending, admin-rejected, closed,
employer/student suspended or deactivated, ...).

One implementation for every transition so the student is always
told and the timeline always records it. Callers own the transaction:
this only adds rows/updates in the caller's session, never commits.

Admin reject-job and suspend-user call clear_interviews_for_job() /
clear_interviews_for_user() inside their transaction before commit,
exactly like jobs.edit_job / toggle / resubmit / delete do.
"""
from sqlalchemy import update

from ..models import Application, ApplicationEvent, Job, Notification


def _fmt_when(dt) -> str:
    if dt is None:
        return ""
    try:
        from datetime import timezone
        from zoneinfo import ZoneInfo
        aware = dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
        return aware.astimezone(ZoneInfo("Asia/Karachi")).strftime(
            "%d %b %Y, %I:%M %p PKT")
    except Exception:
        return str(dt)


def clear_interviews(db, applications, job_title: str, reason: str,
                     actor=None) -> int:
    """Clear interview_at/note on each application that has one,
    notify its student and append an interview_cancelled timeline
    event. Returns how many interviews were cleared. Conditional
    UPDATE per row: a parallel reschedule either wins first (and is
    then the value we clear, since callers hold the job row lock) or
    loses to the status/job-state guard on its own endpoint."""
    cleared = 0
    for app in applications:
        previous = getattr(app, "interview_at", None)
        if previous is None:
            continue
        values = {"interview_at": None, "interview_note": ""}
        if hasattr(Application, "interview_location"):
            values["interview_location"] = ""
        if hasattr(Application, "interview_response"):
            values["interview_response"] = None
        claimed = db.execute(
            update(Application)
            .where(Application.id == app.id,
                   Application.interview_at.isnot(None))
            .values(**values))
        if not claimed.rowcount:
            continue
        cleared += 1
        when = _fmt_when(previous)
        db.add(Notification(
            user_id=app.student_id, application_id=app.id,
            type="interview", title="Interview Cancelled",
            content=(f"Your interview for '{job_title}' scheduled for "
                     f"{when} has been cancelled. {reason}")))
        db.add(ApplicationEvent(
            application_id=app.id, event="interview_cancelled",
            actor_id=getattr(actor, "id", None), note=reason))
    return cleared


def clear_interviews_for_job(db, job, reason: str, actor=None) -> int:
    """All live applications of one job (pending/shortlisted)."""
    apps = (db.query(Application)
            .filter(Application.job_id == job.id,
                    Application.status.in_(("pending", "shortlisted")),
                    Application.interview_at.isnot(None))
            .all())
    return clear_interviews(db, apps, job.title or "", reason, actor)


def clear_interviews_for_user(db, user, reason: str, actor=None) -> int:
    """Suspension/deactivation: a student's own interviews, or every
    interview on an employer's jobs. Students are notified; when the
    suspended user IS the student the notification still lands in
    their inbox for when they return."""
    if getattr(user, "role", "") == "employer":
        rows = (db.query(Application, Job)
                .join(Job, Application.job_id == Job.id)
                .filter(Job.employer_id == user.id,
                        Application.status.in_(("pending", "shortlisted")),
                        Application.interview_at.isnot(None))
                .all())
        total = 0
        for app, job in rows:
            total += clear_interviews(db, [app], job.title or "",
                                      reason, actor)
        return total
    rows = (db.query(Application, Job)
            .outerjoin(Job, Application.job_id == Job.id)
            .filter(Application.student_id == user.id,
                    Application.status.in_(("pending", "shortlisted")),
                    Application.interview_at.isnot(None))
            .all())
    total = 0
    for app, job in rows:
        total += clear_interviews(db, [app],
                                  (job.title if job else "") or "",
                                  reason, actor)
    return total
