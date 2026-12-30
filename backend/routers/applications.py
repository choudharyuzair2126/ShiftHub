import csv
import io
from datetime import date, datetime, time, timedelta, timezone
from typing import List, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user, require_role
from ..models import Application, Job, Notification, User
from ..ratelimit import rate_limit
from ..schemas import ApplicationCreate, ApplicationOut
from ..services.cloudinary_service import fetch_resume_bytes
from ..services.email_service import (application_status_email,
                                      application_withdrawn_email, email_pref,
                                      interview_email, new_application_email,
                                      send_email)
from ..services.matching_service import match_score

router = APIRouter(prefix="/api/applications", tags=["applications"])

PKT = ZoneInfo("Asia/Karachi")


# ---------------------------------------------------------------------------
# Timeline (ApplicationEvent) + interview/deadline helpers
# ---------------------------------------------------------------------------

def record_event(db: Session, app, event: str, actor=None, note: str = ""):
    """Append one timeline row for an application. The caller commits.

    Column names are resolved against the model so this keeps working
    whether the event column is called event/event_type/type and the
    actor column actor_id/actor_user_id/created_by. If the table does
    not exist yet (partial deploy), recording is a no-op rather than a
    500 on the status change itself."""
    try:
        from ..models import ApplicationEvent
    except Exception:
        return None
    cols = set(ApplicationEvent.__table__.columns.keys())
    values = {}
    if "application_id" in cols:
        values["application_id"] = app.id
    for name in ("event", "event_type", "type", "action"):
        if name in cols:
            values[name] = event
            break
    actor_id = getattr(actor, "id", None)
    for name in ("actor_id", "actor_user_id", "created_by", "user_id"):
        if name in cols:
            values[name] = actor_id
            break
    if "actor_role" in cols:
        values["actor_role"] = getattr(actor, "role", "") or ""
    for name in ("note", "detail", "details", "description"):
        if name in cols and note:
            values[name] = note
            break
    row = ApplicationEvent(**values)
    db.add(row)
    return row


def _event_to_dict(row) -> dict:
    event = (getattr(row, "event", None) or getattr(row, "event_type", None)
             or getattr(row, "type", None) or getattr(row, "action", None) or "")
    actor_id = (getattr(row, "actor_id", None)
                or getattr(row, "actor_user_id", None)
                or getattr(row, "created_by", None)
                or getattr(row, "user_id", None))
    created = getattr(row, "created_at", None)
    if isinstance(created, datetime) and created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    note = (getattr(row, "note", None) or getattr(row, "detail", None)
            or getattr(row, "details", None)
            or getattr(row, "description", None) or "")
    # Exact ApplicationTimelineItem shape {event, created_at, note};
    # actor_id stays in the DB for audit, not in the API payload.
    _ = actor_id
    return {"event": event, "created_at": created, "note": note or None}


def _timeline_for(db: Session, application_ids):
    """{application_id: [event dicts asc]} in one query."""
    result = {aid: [] for aid in application_ids}
    if not application_ids:
        return result
    try:
        from ..models import ApplicationEvent
    except Exception:
        return result
    order = []
    if "created_at" in ApplicationEvent.__table__.columns:
        order.append(ApplicationEvent.created_at.asc())
    order.append(ApplicationEvent.id.asc())
    rows = (db.query(ApplicationEvent)
            .filter(ApplicationEvent.application_id.in_(list(application_ids)))
            .order_by(*order).all())
    for row in rows:
        result.setdefault(row.application_id, []).append(_event_to_dict(row))
    return result


def _clear_interview(values: dict) -> dict:
    """Add interview clearing to an UPDATE values dict (only when the
    columns exist, so this file works before/after the migration)."""
    if hasattr(Application, "interview_at"):
        values["interview_at"] = None
    if hasattr(Application, "interview_note"):
        values["interview_note"] = ""
    return values


def _job_deadline_date(job):
    """Job.deadline as a Pakistan-time date, or None when unset.
    Tolerates date, datetime (naive = PKT wall time, aware = converted)
    and ISO strings."""
    raw = getattr(job, "deadline", None)
    if raw is None or raw == "":
        return None
    if isinstance(raw, datetime):
        if raw.tzinfo is not None:
            return raw.astimezone(PKT).date()
        return raw.date()
    if isinstance(raw, date):
        return raw
    try:
        return date.fromisoformat(str(raw)[:10])
    except ValueError:
        return None


def _deadline_passed(job) -> bool:
    deadline = _job_deadline_date(job)
    return deadline is not None and deadline < datetime.now(PKT).date()


def _fmt_pkt(dt_utc_naive) -> str:
    """Naive-UTC stored interview time -> '05 Jan 2027, 03:00 PM PKT'."""
    if dt_utc_naive is None:
        return ""
    aware = dt_utc_naive
    if aware.tzinfo is None:
        aware = aware.replace(tzinfo=timezone.utc)
    return aware.astimezone(PKT).strftime("%d %b %Y, %I:%M %p PKT")


def _send_gated(recipient, pref_key: str, subject: str, html: str):
    """Non-essential email, gated by the recipient's email_prefs.
    Never raises into the request path."""
    try:
        if recipient is None or not getattr(recipient, "email", ""):
            return False
        if not email_pref(recipient, pref_key):
            return False
        return send_email(to=recipient.email,
                          to_name=getattr(recipient, "full_name", "") or "",
                          subject=subject, html=html)
    except Exception as e:
        print(f"⚠️  Gated email ({pref_key}) queue failed: "
              f"{type(e).__name__}: {e}")
        return False


def job_approved(job) -> bool:
    """Legacy NULL/'' moderation counts as approved (one definition)."""
    return job is not None and (job.moderation_status or "approved") == "approved"


def _lock_job(db: Session, job_id: int):
    """Lock the job row (M2) so an admin moderation change cannot slip
    between our approved-check and our write in the same transaction."""
    return (db.query(Job).filter(Job.id == job_id)
            .with_for_update().first())


def _employer_pipeline_guard(db: Session, job, student_id=None, lock=False):
    """H2/M3: employer pipeline access (applicants/PII/resume/status/
    shortlist/messages) only for an APPROVED job and a non-suspended
    student. Raises 403; caller must have verified ownership already."""
    if not job_approved(job):
        db.rollback()
        raise HTTPException(
            403, "This job is not approved by admin yet, so its applicants "
                 "cannot be accessed")
    if student_id is not None:
        student = db.get(User, student_id)
        if student is not None and getattr(student, "is_suspended", False):
            db.rollback()
            raise HTTPException(403, "This student account is suspended")

ALLOWED_TRANSITIONS = {
    "pending": {"shortlisted", "rejected"},
    "shortlisted": {"hired", "rejected"},
    "hired": set(),
    "rejected": set(),
    # Student-withdrawn: terminal for the employer pipeline. Employer can
    # never set "withdrawn" (it is in no transition set) nor move out of it.
    "withdrawn": set(),
}

WITHDRAWABLE = ("pending", "shortlisted", "hired")


def _enrich(a: Application, db: Session, timeline=None) -> ApplicationOut:
    """Compute response fields only — never writes/commits in a GET."""
    out = ApplicationOut.model_validate(a)
    fields = getattr(ApplicationOut, "model_fields", {})
    if "interview_at" in fields:
        # Stored naive UTC; hand the client an unambiguous aware value.
        raw = getattr(a, "interview_at", None)
        if isinstance(raw, datetime) and raw.tzinfo is None:
            out.interview_at = raw.replace(tzinfo=timezone.utc)
        elif raw is None:
            out.interview_at = None
    if "interview_note" in fields:
        out.interview_note = getattr(a, "interview_note", "") or ""
    if "timeline" in fields:
        entries = (timeline if timeline is not None
                   else _timeline_for(db, [a.id]).get(a.id, []))
        try:
            from ..schemas import ApplicationTimelineItem
            out.timeline = [ApplicationTimelineItem(**e) for e in entries]
        except Exception:
            out.timeline = entries
    job = db.get(Job, a.job_id)
    student = db.get(User, a.student_id)

    if job:
        out.job_title = job.title
        out.job_city = job.city
        out.job_pay = job.pay
        employer = db.get(User, job.employer_id)
        if employer:
            out.employer_name = employer.full_name
            out.company_name = employer.company_name

    if student:
        out.student_name = student.full_name
        out.student_has_avatar = bool(getattr(student, 'avatar_path', None))
        out.student_email = student.email
        out.student_city = student.city
        out.student_phone = student.phone
        out.student_bio = student.bio
        skills = student.skills
        if isinstance(skills, str):
            skills = [s.strip() for s in skills.split(",") if s.strip()]
        out.student_skills = [str(s) for s in skills] if isinstance(skills, list) else []
        out.student_education = student.education
        out.student_experience = student.experience
        out.student_has_resume = bool(student.resume_path)
        out.student_verification_status = getattr(student, "verification_status", None) or "unverified"

    if job and student:
        out.match_score = match_score(student, job)

    return out


@router.post("/job/{job_id}", response_model=ApplicationOut,
             dependencies=[Depends(rate_limit("apply", 60, per_user=True))])
def apply(job_id: int, data: ApplicationCreate,
          user: User = Depends(require_role("student")),
          db: Session = Depends(get_db)):
    if not user.is_verified:
        raise HTTPException(403, "Please verify your email before applying to jobs")

    # Lock the job row for this transaction (Postgres; SQLite serializes
    # writers anyway): an admin reject either commits before we lock —
    # and we then see "rejected" — or waits until our application commit
    # lands. It can no longer slip between check and commit.
    j = (db.query(Job).filter(Job.id == job_id)
         .with_for_update().first())
    if (not j or j.is_active is False or (j.employer and j.employer.is_suspended)
            or not job_approved(j)):
        db.rollback()
        raise HTTPException(404, "Job not available")
    if _deadline_passed(j):
        # 400, not 404: the student reached this from a job they could
        # see (saved list / direct link / just-expired listing), so a
        # clear "deadline passed" beats pretending the job vanished.
        # The deadline day itself (Asia/Karachi) is still open.
        db.rollback()
        raise HTTPException(
            400, "Application deadline passed — this job is no longer "
                 "accepting applications")

    exists = (
        db.query(Application)
        .filter(Application.job_id == job_id, Application.student_id == user.id)
        .first()
    )
    if exists and exists.status != "withdrawn":
        db.rollback()
        raise HTTPException(400, "Already applied")
    if exists:
        # Re-apply after withdrawing: reactivate the same row (unique
        # job+student constraint) back to pending with the new cover note
        # and a fresh match score. Old chat messages on the row remain.
        # Conditional claim: a parallel re-apply wins, this one 400s.
        from datetime import datetime as _dt
        reapply_values = _clear_interview({
            "status": "pending", "cover_note": data.cover_note or "",
            "match_score": match_score(user, j), "created_at": _dt.utcnow(),
        })
        claimed = db.execute(
            update(Application)
            .where(Application.id == exists.id,
                   Application.status == "withdrawn")
            .values(**reapply_values)
        )
        if claimed.rowcount == 0:
            db.rollback()
            raise HTTPException(400, "Already applied")
        db.expire(j)
        if not job_approved(j) or j.is_active is False:
            db.rollback()
            raise HTTPException(404, "Job not available")
        if _deadline_passed(j):
            db.rollback()
            raise HTTPException(
                400, "Application deadline passed — this job is no "
                     "longer accepting applications")
        db.add(Notification(
            user_id=j.employer_id, application_id=exists.id,
            type="application", title="New Application",
            content=f"{user.full_name} applied for your job '{j.title}'.",
        ))
        record_event(db, exists, "re_applied", actor=user)
        employer = db.get(User, j.employer_id)
        job_title, student_name = j.title, user.full_name
        db.commit()
        db.refresh(exists)
        _send_gated(employer, "application_updates",
                    f"New application for '{job_title}'",
                    new_application_email(
                        getattr(employer, "full_name", "") or "",
                        student_name, job_title))
        return _enrich(exists, db)

    a = Application(
        job_id=job_id, student_id=user.id, cover_note=data.cover_note or "",
        match_score=match_score(user, j),
    )
    db.add(a)
    try:
        db.flush()
        # L7: an admin reject may have landed after our first check —
        # re-read the job inside this transaction and roll back if so.
        db.expire(j)
        if not job_approved(j) or j.is_active is False:
            db.rollback()
            raise HTTPException(404, "Job not available")
        if _deadline_passed(j):
            db.rollback()
            raise HTTPException(
                400, "Application deadline passed — this job is no "
                     "longer accepting applications")
        db.add(Notification(
            user_id=j.employer_id,
            application_id=a.id,
            type="application",
            title="New Application",
            content=f"{user.full_name} applied for your job '{j.title}'.",
        ))
        record_event(db, a, "applied", actor=user)
        employer = db.get(User, j.employer_id)
        job_title, student_name = j.title, user.full_name
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(400, "Already applied")
    db.refresh(a)
    _send_gated(employer, "application_updates",
                f"New application for '{job_title}'",
                new_application_email(
                    getattr(employer, "full_name", "") or "",
                    student_name, job_title))
    return _enrich(a, db)


@router.get("/mine", response_model=List[ApplicationOut])
def my_apps(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: User = Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(Application)
        .filter(Application.student_id == user.id)
        .order_by(Application.created_at.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    timelines = _timeline_for(db, [a.id for a in rows])
    return [_enrich(a, db, timeline=timelines.get(a.id, [])) for a in rows]


@router.get("/job/{job_id}", response_model=List[ApplicationOut])
def job_apps(
    job_id: int,
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: User = Depends(require_role("employer")),
    db: Session = Depends(get_db),
):
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    _employer_pipeline_guard(db, j)  # H2: pending/rejected -> no PII list
    rows = (
        db.query(Application)
        .join(User, Application.student_id == User.id)
        .filter(Application.job_id == job_id,
                # M3: suspended students' PII is not shown to employers.
                (User.is_suspended == False) | (User.is_suspended.is_(None)))  # noqa: E712
        .order_by(Application.match_score.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    timelines = _timeline_for(db, [a.id for a in rows])
    return [_enrich(a, db, timeline=timelines.get(a.id, [])) for a in rows]


@router.patch("/{app_id}/status")
def update_status(app_id: int, status: str,
                  user: User = Depends(require_role("employer")),
                  db: Session = Depends(get_db)):
    a = db.get(Application, app_id)
    if not a:
        raise HTTPException(404, "Not found")
    j = _lock_job(db, a.job_id)  # M2: recheck approved under the lock
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Not found")  # no existence oracle
    _employer_pipeline_guard(db, j, student_id=a.student_id)
    if status not in ALLOWED_TRANSITIONS:
        db.rollback()
        raise HTTPException(400, "Invalid status")
    if status == a.status:
        db.rollback()
        return {"ok": True}  # no-op: no duplicate notification
    if status not in ALLOWED_TRANSITIONS.get(a.status, set()):
        db.rollback()
        raise HTTPException(
            400, f"Cannot change application status from {a.status} to {status}"
        )

    # Conditional claim: a parallel transition wins, this one 400s instead
    # of overwriting + double-notifying. Reject/hire clears any scheduled
    # interview in the same UPDATE (no stale interview on a closed app).
    values = {"status": status}
    if status in ("rejected", "hired"):
        _clear_interview(values)
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id, Application.status == a.status)
        .values(**values)
    )
    if claimed.rowcount == 0:
        db.rollback()
        db.refresh(a)
        if a.status == status:
            return {"ok": True}
        raise HTTPException(
            400, f"Cannot change application status from {a.status} to {status}"
        )
    db.add(Notification(
        user_id=a.student_id,
        application_id=a.id,
        type="status",
        title="Application Update",
        content=f"Your application for '{j.title}' is now {status.upper()}.",
    ))
    record_event(db, a, status, actor=user)  # shortlisted/rejected/hired
    student = db.get(User, a.student_id)
    job_title, company = j.title, user.company_name or ""
    db.commit()
    _send_gated(student, "application_updates",
                f"Application update: {job_title}",
                application_status_email(
                    getattr(student, "full_name", "") or "",
                    job_title, status, company))
    return {"ok": True}


@router.post("/{app_id}/withdraw",
             dependencies=[Depends(rate_limit("withdraw", 30, per_user=True))])
def withdraw(app_id: int, user: User = Depends(get_current_user),
             db: Session = Depends(get_db)):
    """Student cancels their own application. Other student/employer gets
    404 (no existence oracle); guest 401 via get_current_user; suspended
    student 403 via the central limited-login gate."""
    a = db.get(Application, app_id)
    if not a or user.role != "student" or a.student_id != user.id:
        raise HTTPException(404, "Not found")
    if a.status == "withdrawn":
        return {"ok": True, "status": "withdrawn"}  # idempotent, no re-notify
    if a.status == "rejected":
        raise HTTPException(400, "A rejected application cannot be withdrawn")
    if a.status not in WITHDRAWABLE:
        raise HTTPException(400, f"Cannot withdraw a {a.status} application")
    j = db.get(Job, a.job_id)
    # Atomic conditional claim: a parallel employer transition/withdraw
    # either wins (we then re-read and answer from the real state) or
    # loses to us — exactly one employer notification is ever sent.
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id, Application.status == a.status)
        .values(**_clear_interview({"status": "withdrawn"}))
    )
    if claimed.rowcount == 0:
        db.rollback()
        db.refresh(a)
        if a.status == "withdrawn":
            return {"ok": True, "status": "withdrawn"}
        if a.status == "rejected":
            raise HTTPException(400, "A rejected application cannot be withdrawn")
        raise HTTPException(409, "Application changed just now — please retry")
    employer = db.get(User, j.employer_id) if j else None
    if j:
        db.add(Notification(
            user_id=j.employer_id, application_id=a.id, type="application",
            title="Application Withdrawn",
            content=f"{user.full_name} withdrew their application for '{j.title}'.",
        ))
    record_event(db, a, "withdrawn", actor=user)
    job_title, student_name = (j.title if j else ""), user.full_name
    db.commit()
    if employer is not None:
        _send_gated(employer, "application_updates",
                    f"Application withdrawn: {job_title}",
                    application_withdrawn_email(
                        employer.full_name or "", student_name, job_title))
    return {"ok": True, "status": "withdrawn"}


@router.patch("/{app_id}/cover-note")
def edit_cover_note(app_id: int, data: ApplicationCreate,
                    user: User = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    """Student edits their cover note while the application is pending."""
    a = db.get(Application, app_id)
    if not a or user.role != "student" or a.student_id != user.id:
        raise HTTPException(404, "Not found")
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id, Application.status == "pending")
        .values(cover_note=data.cover_note or "")
    )
    if claimed.rowcount == 0:
        db.rollback()
        db.refresh(a)
        raise HTTPException(
            400, "Cover note can only be edited while the application is pending")
    db.commit()
    db.refresh(a)
    return _enrich(a, db)


@router.post("/job/{job_id}/auto-shortlist",
             dependencies=[Depends(rate_limit("auto-shortlist", 30, per_user=True))])
def auto_shortlist(job_id: int, user: User = Depends(require_role("employer")),
                   db: Session = Depends(get_db)):
    j = _lock_job(db, job_id)  # M2
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Job not found or unauthorized")
    _employer_pipeline_guard(db, j)

    # Cap the load: shortlisting only needs the strongest applicants, and
    # an unbounded .all() on a viral job would load every application.
    apps = (
        db.query(Application)
        .filter(Application.job_id == job_id)
        .order_by(Application.match_score.desc())
        .limit(500)
        .all()
    )
    if not apps:
        db.rollback()
        raise HTTPException(400, "No applications to shortlist")

    # Recompute fresh scores; rejected/hired are never resurrected or demoted.
    # Scores are written with targeted UPDATEs (not ORM attribute writes) so
    # a concurrent status change (e.g. reject) is never overwritten by our
    # stale in-session copy.
    eligible = []
    for a in apps:
        student = db.get(User, a.student_id)
        if student is not None and getattr(student, "is_suspended", False):
            continue  # M3: never shortlist a suspended student
        score = match_score(student, j) if student else (a.match_score or 0.0)
        db.execute(
            update(Application).where(Application.id == a.id)
            .values(match_score=score)
        )
        if a.status in ("pending", "shortlisted"):
            eligible.append((a.id, a.student_id, a.status, score))
    eligible.sort(key=lambda t: t[3], reverse=True)

    top_ids = {t[0] for t in eligible[:10]}
    newly_shortlisted = []
    for app_id, student_id, status, _score in eligible:
        # Only promote pending -> shortlisted, conditionally: if the
        # employer rejected this applicant in parallel, rowcount is 0 and
        # the reject stands. Never demote shortlisted -> pending.
        if app_id in top_ids and status == "pending":
            claimed = db.execute(
                update(Application)
                .where(Application.id == app_id, Application.status == "pending")
                .values(status="shortlisted")
            )
            if claimed.rowcount:
                newly_shortlisted.append((app_id, student_id))

    shortlisted_students = []
    for app_id, student_id in newly_shortlisted:
        db.add(Notification(
            user_id=student_id,
            application_id=app_id,
            type="status",
            title="Application Update",
            content=f"Your application for '{j.title}' is now SHORTLISTED.",
        ))
        stub = Application(id=app_id)
        record_event(db, stub, "shortlisted", actor=user)
        student = db.get(User, student_id)
        if student is not None:
            shortlisted_students.append(student)
    job_title, company = j.title, user.company_name or ""
    db.commit()
    for student in shortlisted_students:
        _send_gated(student, "application_updates",
                    f"Application update: {job_title}",
                    application_status_email(
                        student.full_name or "", job_title,
                        "shortlisted", company))
    return {"ok": True, "shortlisted": len(newly_shortlisted),
            "message": f"Successfully shortlisted {len(newly_shortlisted)} new applicants."}


class InterviewIn(BaseModel):
    interview_at: datetime
    interview_note: Optional[str] = Field(default="", max_length=500)


def _interview_owner_app(db: Session, app_id: int, user: User):
    """Employer-owner-only application lookup (404 for everyone else,
    no existence oracle) + approved-job / non-suspended pipeline guard."""
    a = db.get(Application, app_id)
    if not a:
        raise HTTPException(404, "Not found")
    j = _lock_job(db, a.job_id)
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Not found")
    _employer_pipeline_guard(db, j, student_id=a.student_id)
    return a, j


@router.post("/{app_id}/interview",
             dependencies=[Depends(rate_limit("interview", 60, per_user=True))])
def schedule_interview(app_id: int, data: InterviewIn,
                       user: User = Depends(require_role("employer")),
                       db: Session = Depends(get_db)):
    """Schedule (or reschedule) an interview. Allowed while the
    application is pending or shortlisted — employers often interview
    before formally shortlisting; withdrawn/rejected/hired are closed.
    Naive datetimes are read as Pakistan time; aware ones are converted.
    Stored as naive UTC (the DB convention everywhere else). Scheduling
    after the job's application deadline is normal and allowed."""
    when = data.interview_at
    if when.tzinfo is None:
        when = when.replace(tzinfo=PKT)
    if when <= datetime.now(timezone.utc):
        raise HTTPException(400, "Interview time must be in the future")
    if when > datetime.now(timezone.utc) + timedelta(days=366):
        raise HTTPException(400, "Interview time is too far in the future")
    note = (data.interview_note or "").strip()
    if len(note) > 500:
        raise HTTPException(400, "Interview note must be 500 characters or less")

    a, j = _interview_owner_app(db, app_id, user)
    if a.status not in ("pending", "shortlisted"):
        db.rollback()
        raise HTTPException(
            400, f"Cannot schedule an interview for a {a.status} application")
    rescheduled = getattr(a, "interview_at", None) is not None
    stored = when.astimezone(timezone.utc).replace(tzinfo=None)
    # Conditional claim: a parallel withdraw/reject/hire wins, this 400s
    # instead of resurrecting an interview on a closed application.
    values = {"interview_at": stored, "interview_note": note}
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id,
               Application.status.in_(("pending", "shortlisted")))
        .values(**{k: v for k, v in values.items()
                   if hasattr(Application, k)})
    )
    if claimed.rowcount == 0:
        db.rollback()
        db.refresh(a)
        raise HTTPException(
            400, f"Cannot schedule an interview for a {a.status} application")
    when_text = _fmt_pkt(stored)
    verb = "rescheduled" if rescheduled else "scheduled"
    content = (f"Your interview for '{j.title}' is {verb} for {when_text}."
               + (f" Note: {note}" if note else ""))
    db.add(Notification(
        user_id=a.student_id, application_id=a.id, type="interview",
        title="Interview " + ("Rescheduled" if rescheduled else "Scheduled"),
        content=content,
    ))
    record_event(db, a,
                 "interview_rescheduled" if rescheduled else "interview_scheduled",
                 actor=user, note=f"{when_text}" + (f" — {note}" if note else ""))
    student = db.get(User, a.student_id)
    job_title, company = j.title, user.company_name or ""
    db.commit()
    _send_gated(student, "interview",
                f"Interview {verb}: {job_title}",
                interview_email(getattr(student, "full_name", "") or "",
                                job_title, when_text, note, company,
                                rescheduled=rescheduled))
    return {
        "ok": True,
        "application_id": a.id,
        "status": a.status,
        "interview_at": when.astimezone(timezone.utc).isoformat(),
        "interview_at_pkt": when.astimezone(PKT).isoformat(),
        "interview_note": note,
        "rescheduled": rescheduled,
    }


@router.delete("/{app_id}/interview",
               dependencies=[Depends(rate_limit("interview", 60, per_user=True))])
def cancel_interview(app_id: int,
                     user: User = Depends(require_role("employer")),
                     db: Session = Depends(get_db)):
    """Cancel a scheduled interview (idempotent: no interview -> ok with
    cancelled=False, no notification/event)."""
    a, j = _interview_owner_app(db, app_id, user)
    previous = getattr(a, "interview_at", None)
    if previous is None:
        db.rollback()
        return {"ok": True, "application_id": a.id, "cancelled": False,
                "interview_at": None, "interview_note": ""}
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id,
               Application.interview_at.isnot(None))
        .values(**_clear_interview({}))
    )
    if claimed.rowcount == 0:
        db.rollback()
        return {"ok": True, "application_id": a.id, "cancelled": False,
                "interview_at": None, "interview_note": ""}
    when_text = _fmt_pkt(previous)
    db.add(Notification(
        user_id=a.student_id, application_id=a.id, type="interview",
        title="Interview Cancelled",
        content=f"Your interview for '{j.title}' scheduled for "
                f"{when_text} has been cancelled.",
    ))
    record_event(db, a, "interview_cancelled", actor=user, note=when_text)
    student = db.get(User, a.student_id)
    job_title, company = j.title, user.company_name or ""
    db.commit()
    _send_gated(student, "interview",
                f"Interview cancelled: {job_title}",
                interview_email(getattr(student, "full_name", "") or "",
                                job_title, when_text, "", company,
                                cancelled=True))
    return {"ok": True, "application_id": a.id, "cancelled": True,
            "interview_at": None, "interview_note": ""}


@router.get("/{app_id}", response_model=ApplicationOut)
def get_app(app_id: int, user: User = Depends(get_current_user),
            db: Session = Depends(get_db)):
    a = db.get(Application, app_id)
    if not a:
        raise HTTPException(404, "Not found")
    j = db.get(Job, a.job_id)
    if (user.role != "admin" and user.id != a.student_id
            and (not j or user.id != j.employer_id)):
        raise HTTPException(404, "Not found")  # no existence oracle
    if user.role == "employer" and user.id != a.student_id:
        _employer_pipeline_guard(db, j, student_id=a.student_id)  # H2/M3 PII
    return _enrich(a, db)


@router.get("/{application_id}/resume",
            dependencies=[Depends(rate_limit("resume-stream", 60, per_user=True))])
def application_resume(
    application_id: int,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Serve an applicant's resume ONLY to people entitled to see it:
    the student themselves, the employer who owns the job they applied to,
    or an admin. Changing the application/user number in the URL gains an
    employer nothing — every request is checked against the database, and
    the real storage link is never sent to the browser."""
    a = db.get(Application, application_id)
    if not a:
        raise HTTPException(404, "Not found")
    job = _lock_job(db, a.job_id)  # M2: approved rechecked under lock
    student = db.get(User, a.student_id)
    student_suspended = bool(student is not None
                             and getattr(student, "is_suspended", False))
    allowed = (
        user.role == "admin"
        or a.student_id == user.id
        or (user.role == "employer" and job_approved(job)
            and job.employer_id == user.id and not student_suspended
            and a.status != "withdrawn")
    )
    if not allowed:
        db.rollback()
        # 404, not 403: do not confirm the application/resume exists.
        raise HTTPException(404, "Not found")
    if not student or not student.resume_path:
        db.rollback()
        raise HTTPException(404, "No resume uploaded")
    resume_path = student.resume_path
    db.close()  # M4: release session/connection before network fetch
    try:
        data, ext = fetch_resume_bytes(resume_path)
    except Exception:
        raise HTTPException(502, "Could not load the resume right now")
    if not data:
        raise HTTPException(404, "No resume uploaded")
    media = (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        if ext == ".docx" else "application/pdf"
    )
    return Response(
        content=data,
        media_type=media,
        headers={
            "Content-Disposition": f'inline; filename="resume{ext}"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
        },
    )


# ---------------------------------------------------------------------------
# CSV export of a job's applicants.
# The public path is /api/jobs/{job_id}/applicants.csv but jobs.py is
# owned by another workstream, so the route is declared here on a
# prefix-free router and merged into this module's router (main.py only
# includes applications.router). All authorization lives in the handler.
# ---------------------------------------------------------------------------

_csv_router = APIRouter(tags=["applications"])


def _csv_safe(value) -> str:
    """Spreadsheet formula-injection guard: a cell whose first
    meaningful character is = + - @ (or a leading tab/CR, which some
    parsers strip before evaluating) is prefixed with a single quote
    so Excel/Sheets show it as text instead of running it."""
    text = "" if value is None else str(value)
    if text and (text[0] in "=+-@\t\r"
                 or text.lstrip(" \t")[:1] in ("=", "+", "-", "@")):
        return "'" + text
    return text


@_csv_router.get("/api/jobs/{job_id}/applicants.csv",
                 dependencies=[Depends(rate_limit("applicants-csv", 20,
                                                  per_user=True))])
def export_applicants_csv(job_id: int,
                          user: User = Depends(require_role("employer")),
                          db: Session = Depends(get_db)):
    """Employer downloads their own job's applicants as CSV. Other
    employers / missing jobs get 404 (no existence oracle); an
    unapproved job gets the same pipeline guard as the applicants
    list. Withdrawn applications are included (status column shows
    it); suspended students are excluded, matching the applicants
    list PII rule."""
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    _employer_pipeline_guard(db, j)
    rows = (
        db.query(Application, User)
        .join(User, Application.student_id == User.id)
        .filter(Application.job_id == job_id,
                (User.is_suspended == False) | (User.is_suspended.is_(None)))  # noqa: E712
        .order_by(Application.match_score.desc(), Application.id.asc())
        .limit(5000)
        .all()
    )
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["name", "email", "phone", "city", "status",
                     "match_score", "applied_at", "cover_note"])
    for a, student in rows:
        applied = a.created_at
        if isinstance(applied, datetime):
            if applied.tzinfo is None:
                applied = applied.replace(tzinfo=timezone.utc)
            applied_text = applied.astimezone(PKT).isoformat()
        else:
            applied_text = str(applied or "")
        writer.writerow([
            _csv_safe(student.full_name),
            _csv_safe(student.email),
            _csv_safe(student.phone),
            _csv_safe(student.city),
            _csv_safe(a.status),
            _csv_safe(f"{(a.match_score or 0):.2f}"),
            _csv_safe(applied_text),
            _csv_safe(a.cover_note),
        ])
    # BOM so Excel opens UTF-8 names correctly.
    body = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return Response(
        content=body,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition":
                f'attachment; filename="applicants-job-{job_id}.csv"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


router.routes.extend(_csv_router.routes)
