import csv
import io
import re as _re
from datetime import date, datetime, timedelta, timezone
from typing import List, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi import Response as _HeaderResponse
from fastapi.responses import Response
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import String, and_, bindparam, cast, exists, func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user, require_role
from ..models import (Application, BlockedUser, Job, Notification, User,
                      block_state, deadline_is_expired)
from ..ratelimit import check_rate_limit, rate_limit
from ..schemas import ApplicationCreate, ApplicationOut
from ..services.cloudinary_service import fetch_resume_bytes
from ..services.email_service import (application_status_email,
                                      application_withdrawn_email, email_pref,
                                      interview_email, new_application_email,
                                      send_email)
from ..services.interview_cleanup import clear_interviews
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
    if hasattr(Application, "interview_location"):
        values["interview_location"] = ""
    if hasattr(Application, "interview_response"):
        values["interview_response"] = None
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


def _hidden(user) -> bool:
    """Suspended or deactivated. Deactivated
    students' applications are paused for employers exactly like
    suspended ones."""
    return bool(user is not None
                and (getattr(user, "is_suspended", False)
                     or getattr(user, "is_deactivated", False)))


BLOCKED_MSG = ("This action is unavailable because one of you has "
               "blocked the other")


def _raise_if_blocked(db: Session, viewer_id, other_id) -> None:
    """Block enforcement for employer pipeline actions + interview
    responses: either direction blocks. Caller rolls back via the
    raise path pattern used in this module (explicit rollback here
    so locks are released before the 403 leaves)."""
    by_me, by_them = block_state(db, viewer_id, other_id)
    if by_me or by_them:
        db.rollback()
        raise HTTPException(403, BLOCKED_MSG)


def _blocked_ids(db: Session, viewer_id, other_ids) -> set:
    """Subset of other_ids in a block pair with viewer (either
    direction), one query — for list/CSV/ZIP redaction."""
    ids = [i for i in dict.fromkeys(other_ids or []) if i and i != viewer_id]
    if not ids:
        return set()
    rows = db.query(BlockedUser.blocker_id, BlockedUser.blocked_id).filter(
        or_(and_(BlockedUser.blocker_id == viewer_id,
                 BlockedUser.blocked_id.in_(ids)),
            and_(BlockedUser.blocked_id == viewer_id,
                 BlockedUser.blocker_id.in_(ids)))).all()
    return {(b if a == viewer_id else a) for a, b in rows}


def _not_blocked_exists(viewer_id, other_col):
    """SQL NOT EXISTS for a block pair between viewer and other_col."""
    return ~exists().where(
        or_(and_(BlockedUser.blocker_id == viewer_id,
                 BlockedUser.blocked_id == other_col),
            and_(BlockedUser.blocked_id == viewer_id,
                 BlockedUser.blocker_id == other_col)))


def _lock_job(db: Session, job_id: int):
    """Lock the job row (M2) so an admin moderation change cannot slip
    between our approved-check and our write in the same transaction.
    populate_existing: a change that committed while we waited for
    the lock must be seen, not a stale identity-map copy.
    Global lock order everywhere: job -> application -> user."""
    return (db.query(Job).filter(Job.id == job_id)
            .with_for_update().populate_existing().first())


def _lock_app(db: Session, app_id: int):
    return (db.query(Application).filter(Application.id == app_id)
            .with_for_update().populate_existing().first())


def _lock_user(db: Session, user_id: int):
    return (db.query(User).filter(User.id == user_id)
            .with_for_update().populate_existing().first())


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
        if _hidden(student):
            db.rollback()
            raise HTTPException(403, "This student account is unavailable")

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


_LOCATION_PREFIX = "Location: "


def _split_interview_note(a):
    """(location, note): interview_location column when it exists,
    else the "Location: ..." first line encoded in interview_note."""
    location = getattr(a, "interview_location", "") or ""
    note = getattr(a, "interview_note", "") or ""
    if not location and note.startswith(_LOCATION_PREFIX):
        first, _, rest = note.partition("\n")
        location = first[len(_LOCATION_PREFIX):].strip()
        note = rest
    return location, note


def _interview_response(entries):
    """(response, note) for the CURRENT interview, derived from the
    timeline: the latest accepted/declined/reschedule_requested
    event after the latest scheduled/rescheduled/cancelled event.
    The interview_response column mirrors this; _enrich reads
    the column first, then this timeline derivation."""
    response, note = None, None
    for e in entries or []:
        event = e.get("event") if isinstance(e, dict) else getattr(e, "event", "")
        enote = e.get("note") if isinstance(e, dict) else getattr(e, "note", None)
        if event in ("interview_scheduled", "interview_rescheduled",
                     "interview_cancelled"):
            response, note = None, None
        elif event == "interview_accepted":
            response, note = "accepted", enote
        elif event == "interview_declined":
            response, note = "declined", enote
        elif event == "interview_reschedule_requested":
            response, note = "reschedule_requested", enote
    return response, note


_EMAIL_RE = _re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")


def _scrub_emails(text):
    """Redact email addresses from free text shown to a viewer who
    must not see the student's contact details (blocked pair /
    deactivated student): a cover note or bio containing the address
    must not bypass the email/phone redaction."""
    if not text:
        return text
    return _EMAIL_RE.sub("[redacted email]", str(text))


def _enrich(a: Application, db: Session, timeline=None, viewer=None,
            blocked_pair=None, job=None, student=None,
            employer=None) -> ApplicationOut:
    """Compute response fields only — never writes/commits in a GET.
    List callers pass prefetched job/student/employer + timeline +
    blocked_pair so a page costs O(1) queries, not O(rows)."""
    # Build from columns only: model_validate(a) reads the `timeline`
    # property, which lazy-loads events per row (an N+1 the batched
    # timeline below then overwrites anyway).
    out = ApplicationOut(**{
        c.name: getattr(a, c.name)
        for c in Application.__table__.columns
        if c.name in ApplicationOut.model_fields})
    fields = getattr(ApplicationOut, "model_fields", {})
    if "interview_at" in fields:
        # Stored naive UTC; hand the client an unambiguous aware value.
        raw = getattr(a, "interview_at", None)
        if isinstance(raw, datetime) and raw.tzinfo is None:
            out.interview_at = raw.replace(tzinfo=timezone.utc)
        elif raw is None:
            out.interview_at = None
    entries = (timeline if timeline is not None
               else _timeline_for(db, [a.id]).get(a.id, []))
    if "interview_note" in fields:
        location, note = _split_interview_note(a)
        out.interview_note = note
        if "interview_location" in fields:
            out.interview_location = location
    if "interview_response" in fields:
        if getattr(a, "interview_at", None) is None:
            # No live interview: never surface a stale column/timeline
            # answer (or location) for a cancelled/cleared interview.
            out.interview_response = None
            out.interview_response_note = None
            if "interview_location" in fields:
                out.interview_location = ""
        else:
            response, response_note = _interview_response(entries)
            column_response = getattr(a, "interview_response", None)
            out.interview_response = column_response or response
            out.interview_response_note = response_note
    if "timeline" in fields:
        try:
            from ..schemas import ApplicationTimelineItem
            out.timeline = [ApplicationTimelineItem(**e) for e in entries]
        except Exception:
            out.timeline = entries
    if job is None:
        job = db.get(Job, a.job_id)
    if student is None:
        student = db.get(User, a.student_id)
    if employer is None and job is not None:
        employer = db.get(User, job.employer_id)
    viewer_id = getattr(viewer, "id", None)
    # Block state relative to the viewer (defaults to the student
    # for internal callers that pass no viewer).
    if blocked_pair is not None:
        by_me, by_them = blocked_pair
    elif job:
        anchor = viewer_id if viewer_id in (a.student_id,
                                            job.employer_id) else a.student_id
        other = job.employer_id if anchor == a.student_id else a.student_id
        by_me, by_them = block_state(db, anchor, other)
    else:
        by_me = by_them = False
    out.blocked_by_me = bool(by_me)
    out.blocked_by_them = bool(by_them)
    out.is_blocked = bool(by_me or by_them)
    out.employer_deactivated = bool(
        employer and getattr(employer, "is_deactivated", False))
    out.student_deactivated = bool(
        student and getattr(student, "is_deactivated", False))
    viewer_is_employer = bool(job and viewer_id == job.employer_id)
    viewer_is_student = viewer_id == a.student_id

    if job:
        out.job_title = job.title
        out.job_city = job.city
        out.job_pay = job.pay
        out.employer_id = job.employer_id
        if employer:
            if out.employer_deactivated and not viewer_is_employer \
                    and getattr(viewer, "role", None) != "admin":
                # Deactivated employer: keep the job title/history,
                # redact identity + company for the student.
                out.employer_name = "Deactivated user"
                out.company_name = None
            else:
                out.employer_name = employer.full_name
                out.company_name = employer.company_name

    if student:
        redact_student = bool(
            viewer_is_employer
            and (out.is_blocked or out.student_deactivated))
        out.student_name = ("Deactivated user"
                            if viewer_is_employer
                            and out.student_deactivated
                            else student.full_name)
        out.student_has_avatar = bool(
            getattr(student, 'avatar_path', None)
            and not (viewer_is_employer and out.student_deactivated))
        # Blocked pair (either direction) or deactivated student:
        # the employer never sees email/phone for this applicant.
        out.student_email = None if redact_student else student.email
        out.student_city = student.city
        out.student_phone = None if redact_student else student.phone
        out.student_bio = (_scrub_emails(student.bio)
                           if redact_student else student.bio)
        if redact_student:
            out.cover_note = _scrub_emails(out.cover_note)
        skills = student.skills
        if isinstance(skills, str):
            skills = [s.strip() for s in skills.split(",") if s.strip()]
        out.student_skills = [str(s) for s in skills] if isinstance(skills, list) else []
        out.student_education = student.education
        out.student_experience = student.experience
        out.student_has_resume = bool(student.resume_path) and not redact_student
        out.student_verification_status = getattr(student, "verification_status", None) or "unverified"

    if job:
        if (not job_approved(job) or job.is_active is False
                or _hidden(employer)):
            # Stranded-interview display guard (legacy rows / admin
            # transitions): never show a live interview for a job
            # that is not live. Deadline expiry alone does NOT hide
            # it — interviews after the deadline are normal.
            out.interview_at = None
            out.interview_note = ""
            if "interview_location" in fields:
                out.interview_location = ""
            if "interview_response" in fields:
                out.interview_response = None
                out.interview_response_note = None
    if job and student:
        # ONE score source: live match_score() here, in the CSV and
        # on apply/auto-shortlist (which also store it). List, stored
        # and CSV therefore always agree.
        out.match_score = match_score(student, job)

    return out


@router.post("/job/{job_id}", response_model=ApplicationOut,
             dependencies=[Depends(rate_limit("apply", 60, per_user=True))])
def apply(job_id: int, data: ApplicationCreate,
          user: User = Depends(require_role("student")),
          db: Session = Depends(get_db)):
    if not user.is_verified:
        raise HTTPException(403, "Please verify your email before applying to jobs")
    if _hidden(user):
        raise HTTPException(403, "Your account is unavailable")

    # Lock the job row for this transaction (Postgres; SQLite serializes
    # writers anyway): an admin reject either commits before we lock —
    # and we then see "rejected" — or waits until our application commit
    # lands. It can no longer slip between check and commit.
    j = (db.query(Job).filter(Job.id == job_id)
         .with_for_update().populate_existing().first())
    employer_row = _lock_user(db, j.employer_id) if j else None
    if (not j or j.is_active is False or _hidden(employer_row)
            or not job_approved(j)):
        db.rollback()
        raise HTTPException(404, "Job not available")
    try:
        from ..models import blocked_pair_exists
        if blocked_pair_exists(db, user.id, j.employer_id):
            db.rollback()
            raise HTTPException(403, "You cannot apply to this job because "
                                 "one of you has blocked the other")
    except HTTPException:
        raise
    except Exception:
        pass  # defensive: a block-table failure must not break apply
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
        return _enrich(exists, db, viewer=user)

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
    return _enrich(a, db, viewer=user)


def _expire_stale_interviews(db: Session, apps) -> None:
    """Lazy expiry transition: an interview whose time has passed
    on a job whose deadline has also passed is stranded — clear it
    once (student notified, timeline event) instead of showing a
    phantom upcoming interview forever. A FUTURE interview on an
    expired-deadline job is kept: hiring after the application
    deadline is normal and scheduling one is explicitly allowed."""
    now = datetime.utcnow()
    jobs = {j.id: j for j in db.query(Job).filter(
        Job.id.in_({a.job_id for a in apps})).all()} if apps else {}
    stale = []
    for a in apps:
        when = getattr(a, "interview_at", None)
        if when is None:
            continue
        if isinstance(when, datetime) and when.tzinfo is not None:
            when = when.astimezone(timezone.utc).replace(tzinfo=None)
        if when >= now:
            continue
        job = jobs.get(a.job_id)
        if job is not None and deadline_is_expired(job.deadline):
            stale.append((a, job))
    if not stale:
        return
    for a, job in stale:
        clear_interviews(
            db, [a], job.title or "",
            "The job's application deadline and this interview time "
            "have both passed.")
    db.commit()
    for a, _job in stale:
        db.refresh(a)


@router.get("/mine", response_model=List[ApplicationOut],
            dependencies=[Depends(rate_limit("my-applications", 600,
                                             per_user=True))])
def my_apps(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    response: _HeaderResponse = None,
    user: User = Depends(require_role("student")),
    db: Session = Depends(get_db),
):
    base = db.query(Application).filter(Application.student_id == user.id)
    total = base.with_entities(func.count(Application.id)).scalar() or 0
    rows = (base.order_by(Application.created_at.desc(),
                          Application.id.desc())
            .offset(offset).limit(limit).all())
    if response is not None:
        response.headers["X-Total-Count"] = str(total)
        response.headers["X-Has-More"] = str(
            offset + len(rows) < total).lower()
    _expire_stale_interviews(db, rows)
    timelines = _timeline_for(db, [a.id for a in rows])
    jobs = {j.id: j for j in db.query(Job).filter(
        Job.id.in_({a.job_id for a in rows})).all()} if rows else {}
    employers = {u.id: u for u in db.query(User).filter(
        User.id.in_({j.employer_id for j in jobs.values()})).all()
    } if jobs else {}
    blocked = {}
    if rows:
        for blocker, blocked_id in db.query(
                BlockedUser.blocker_id, BlockedUser.blocked_id).filter(
                or_(and_(BlockedUser.blocker_id == user.id,
                         BlockedUser.blocked_id.in_(
                             {j.employer_id for j in jobs.values()})),
                    and_(BlockedUser.blocked_id == user.id,
                         BlockedUser.blocker_id.in_(
                             {j.employer_id for j in jobs.values()})))).all():
            other = blocked_id if blocker == user.id else blocker
            me, them = blocked.get(other, (False, False))
            blocked[other] = (me or blocker == user.id,
                              them or blocker != user.id)
    return [_enrich(a, db, timeline=timelines.get(a.id, []), viewer=user,
                    job=jobs.get(a.job_id), student=user,
                    employer=employers.get(
                        jobs[a.job_id].employer_id)
                    if a.job_id in jobs else None,
                    blocked_pair=blocked.get(
                        jobs[a.job_id].employer_id, (False, False))
                    if a.job_id in jobs else (False, False))
            for a in rows]


@router.get("/job/{job_id}", response_model=List[ApplicationOut],
            dependencies=[Depends(rate_limit("applicants-list", 120,
                                             per_user=True))])
def job_apps(
    job_id: int,
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    q: Optional[str] = None,
    status: Optional[str] = None,
    min_match: Optional[float] = Query(None, ge=0, le=100),
    response: _HeaderResponse = None,
    user: User = Depends(require_role("employer")),
    db: Session = Depends(get_db),
):
    """Applicants, best live match first. Filters: ?q= name/email/
    city/skill substring, ?status=pending|shortlisted|hired|rejected|
    withdrawn, ?min_match=0..100. Totals in X-Total-Count/X-Has-More.
    Ordering uses the same live match_score the payload shows (one
    source), computed over the filtered set before pagination."""
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    _employer_pipeline_guard(db, j)  # H2: pending/rejected -> no PII list
    if status is not None and status not in ALLOWED_TRANSITIONS:
        raise HTTPException(
            422, "status must be one of: "
                 + ", ".join(sorted(ALLOWED_TRANSITIONS)))
    query = (db.query(Application, User)
             .join(User, Application.student_id == User.id)
             .filter(Application.job_id == job_id,
                     # Suspended/deactivated students' PII is paused.
                     or_(User.is_suspended == False,  # noqa: E712
                         User.is_suspended.is_(None))))
    if hasattr(User, "is_deactivated"):
        query = query.filter(or_(User.is_deactivated == False,  # noqa: E712
                                 User.is_deactivated.is_(None)))
    if status:
        query = query.filter(Application.status == status)
    needle = (q or "").strip()
    if needle:
        # Server-side search in SQL (name/email/city/skills), not a
        # Python scan. Email only matches for non-blocked applicants
        # so search cannot probe a blocked applicant's address.
        like = "%" + needle.replace("\\", "\\\\").replace(
            "%", "\\%").replace("_", "\\_") + "%"
        query = query.filter(or_(
            User.full_name.ilike(like, escape="\\"),
            User.city.ilike(like, escape="\\"),
            cast(User.skills, String).ilike(like, escape="\\"),
            and_(User.email.ilike(like, escape="\\"),
                 _not_blocked_exists(user.id, User.id))))
    pairs = query.all()
    scored = []
    for a, student in pairs:
        score = match_score(student, j)
        if min_match is not None and score < min_match:
            continue
        scored.append((score, a))
    scored.sort(key=lambda t: (t[0], t[1].id), reverse=True)
    total = len(scored)
    rows = [a for _score, a in scored[offset:offset + limit]]
    if response is not None:
        response.headers["X-Total-Count"] = str(total)
        response.headers["X-Has-More"] = str(
            offset + len(rows) < total).lower()
    timelines = _timeline_for(db, [a.id for a in rows])
    pairs_blocked = {}
    if rows:
        for blocker, blocked_id in db.query(
                BlockedUser.blocker_id, BlockedUser.blocked_id).filter(
                or_(and_(BlockedUser.blocker_id == user.id,
                         BlockedUser.blocked_id.in_(
                             [a.student_id for a in rows])),
                    and_(BlockedUser.blocked_id == user.id,
                         BlockedUser.blocker_id.in_(
                             [a.student_id for a in rows])))).all():
            other = blocked_id if blocker == user.id else blocker
            me, them = pairs_blocked.get(other, (False, False))
            pairs_blocked[other] = (me or blocker == user.id,
                                    them or blocker != user.id)
    students = {st.id: st for _a, st in pairs}
    return [_enrich(a, db, timeline=timelines.get(a.id, []), viewer=user,
                    job=j, student=students.get(a.student_id),
                    employer=user,
                    blocked_pair=pairs_blocked.get(a.student_id,
                                                   (False, False)))
            for a in rows]


@router.patch("/{app_id}/status",
              dependencies=[Depends(rate_limit("app-status", 120,
                                               per_user=True))])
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
    _raise_if_blocked(db, user.id, a.student_id)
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
    # Job row lock first (global order job -> application): a chat
    # send holding these locks either lands before the withdraw or
    # sees "withdrawn" after it — never in between.
    j = _lock_job(db, a.job_id)
    a = _lock_app(db, app_id)
    if a.status == "withdrawn":
        db.rollback()
        return {"ok": True, "status": "withdrawn"}  # idempotent, no re-notify
    if a.status == "rejected":
        db.rollback()
        raise HTTPException(400, "A rejected application cannot be withdrawn")
    if a.status not in WITHDRAWABLE:
        db.rollback()
        raise HTTPException(400, f"Cannot withdraw a {a.status} application")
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


@router.patch("/{app_id}/cover-note",
              dependencies=[Depends(rate_limit("cover-note", 60,
                                               per_user=True))])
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
    return _enrich(a, db, viewer=user)


@router.post("/job/{job_id}/auto-shortlist",
             dependencies=[Depends(rate_limit("auto-shortlist", 30, per_user=True))])
def auto_shortlist(job_id: int, user: User = Depends(require_role("employer")),
                   db: Session = Depends(get_db)):
    j = _lock_job(db, job_id)  # M2
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Job not found or unauthorized")
    _employer_pipeline_guard(db, j)

    total_apps = (db.query(func.count(Application.id))
                  .filter(Application.job_id == job_id).scalar() or 0)
    if not total_apps:
        db.rollback()
        raise HTTPException(400, "No applications to shortlist")

    # Consider ALL eligible (pending/shortlisted) applicants by LIVE
    # score. The old top-500-by-stored-score load could miss a
    # student whose profile improved after applying. Safety cap
    # 5000 eligible rows; "considered"/"truncated" in the response
    # say so honestly instead of silently sampling.
    pairs = (db.query(Application, User)
             .join(User, Application.student_id == User.id)
             .filter(Application.job_id == job_id,
                     Application.status.in_(("pending", "shortlisted")),
                     _not_blocked_exists(user.id, Application.student_id))
             .order_by(Application.id.asc())
             .limit(5001)
             .all())
    truncated = len(pairs) > 5000
    pairs = pairs[:5000]
    eligible = []
    score_updates = []
    students = {}
    for a, student in pairs:
        if _hidden(student):
            continue  # never shortlist a suspended/deactivated student
        students[student.id] = student
        score = match_score(student, j)
        score_updates.append({"b_id": a.id, "b_score": score})
        eligible.append((a.id, a.student_id, a.status, score))
    if score_updates:
        # Refresh stored copies in ONE executemany (was one UPDATE per
        # applicant, up to 5000, while holding the job row lock).
        # Targeted UPDATEs only — never an ORM write that could
        # overwrite a concurrent status change.
        db.execute(
            update(Application.__table__)
            .where(Application.id == bindparam("b_id"))
            .values(match_score=bindparam("b_score"))
        .execution_options(synchronize_session=None),
            score_updates)
    eligible.sort(key=lambda t: (t[3], t[0]), reverse=True)

    top_ids = {t[0] for t in eligible[:10]}
    newly_shortlisted = []
    for app_id, student_id, status, _score in eligible:
        # Only promote pending -> shortlisted, conditionally: if the
        # employer rejected this applicant in parallel, rowcount is 0
        # and the reject stands. Never demote shortlisted -> pending.
        if app_id in top_ids and status == "pending":
            claimed = db.execute(
                update(Application)
                .where(Application.id == app_id,
                       Application.status == "pending")
                .values(status="shortlisted"))
            if claimed.rowcount:
                newly_shortlisted.append((app_id, student_id))

    shortlisted_students = []
    for app_id, student_id in newly_shortlisted:
        db.add(Notification(
            user_id=student_id, application_id=app_id, type="status",
            title="Application Update",
            content=f"Your application for '{j.title}' is now SHORTLISTED."))
        record_event(db, Application(id=app_id), "shortlisted", actor=user)
        student = students.get(student_id)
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
            "considered": len(eligible), "truncated": truncated,
            "message": f"Successfully shortlisted {len(newly_shortlisted)} new applicants."}


class BulkStatusIn(BaseModel):
    """Contract: {application_ids: [int], status|action:
    "shortlisted"|"rejected"} ("shortlist"/"reject" also accepted).
    Response: {ok, status, acted: [ids], updated: [ids] (alias),
    skipped: [{id, reason}]}."""
    application_ids: List[int] = Field(min_length=1, max_length=100)
    status: str = Field(default="", max_length=30)
    action: Optional[str] = Field(default=None, max_length=30)

    @model_validator(mode="after")
    def _resolve_action(self):
        raw = (self.status or self.action or "").strip().lower()
        self.status = {"shortlist": "shortlisted",
                       "reject": "rejected"}.get(raw, raw)
        return self


@router.post("/job/{job_id}/bulk-status",
             dependencies=[Depends(rate_limit("bulk-status", 30,
                                              per_user=True))])
def bulk_status(job_id: int, data: BulkStatusIn,
                user: User = Depends(require_role("employer")),
                db: Session = Depends(get_db)):
    """Bulk shortlist/reject for your own job. Each application is
    transition-checked exactly like the single endpoint; withdrawn/
    rejected/hired/already-there/suspended/deactivated/not-yours are
    skipped with a reason, never silently changed. Timeline event +
    notification (+ gated email) per changed application.
    Returns {ok, status, acted/updated: [ids],
    skipped: [{id, reason}]}. Blocked applicants are skipped."""
    if data.status not in ("shortlisted", "rejected"):
        raise HTTPException(422, "status must be shortlisted or rejected")
    j = _lock_job(db, job_id)
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Job not found or unauthorized")
    _employer_pipeline_guard(db, j)
    ids = list(dict.fromkeys(int(i) for i in data.application_ids))
    apps = {a.id: a for a in db.query(Application).filter(
        Application.id.in_(ids), Application.job_id == job_id).all()}
    blocked = _blocked_ids(db, user.id,
                           [a.student_id for a in apps.values()])
    students = {u.id: u for u in db.query(User).filter(
        User.id.in_({a.student_id for a in apps.values()})).all()
    } if apps else {}
    updated, skipped, notify_students = [], [], []
    for app_id in ids:
        a = apps.get(app_id)
        if a is None:
            skipped.append({"id": app_id, "reason": "not found for this job"})
            continue
        student = students.get(a.student_id)
        if a.student_id in blocked:
            skipped.append({"id": app_id, "reason": "blocked"})
            continue
        if _hidden(student):
            skipped.append({"id": app_id, "reason": "student unavailable"})
            continue
        if a.status == data.status:
            skipped.append({"id": app_id, "reason": f"already {data.status}"})
            continue
        if data.status not in ALLOWED_TRANSITIONS.get(a.status, set()):
            skipped.append({"id": app_id,
                            "reason": f"cannot move {a.status} to {data.status}"})
            continue
        values = {"status": data.status}
        if data.status == "rejected":
            _clear_interview(values)
        claimed = db.execute(
            update(Application)
            .where(Application.id == a.id, Application.status == a.status)
            .values(**values))
        if not claimed.rowcount:
            skipped.append({"id": app_id, "reason": "changed just now"})
            continue
        updated.append(app_id)
        db.add(Notification(
            user_id=a.student_id, application_id=a.id, type="status",
            title="Application Update",
            content=(f"Your application for '{j.title}' is now "
                     f"{data.status.upper()}.")))
        record_event(db, Application(id=a.id), data.status, actor=user)
        if student is not None:
            notify_students.append(student)
    job_title, company = j.title, user.company_name or ""
    db.commit()
    for student in notify_students:
        _send_gated(student, "application_updates",
                    f"Application update: {job_title}",
                    application_status_email(
                        student.full_name or "", job_title,
                        data.status, company))
    return {"ok": True, "status": data.status, "acted": updated,
            "updated": updated, "skipped": skipped}


@router.get("/job/{job_id}/resumes.zip",
            dependencies=[Depends(rate_limit("resumes-zip", 10,
                                             per_user=True))])
def bulk_resumes_zip(job_id: int,
                     user: User = Depends(require_role("employer")),
                     db: Session = Depends(get_db)):
    """ZIP of your applicants' resumes (same guard as the single
    resume endpoint: own approved job, no suspended/deactivated or
    withdrawn applicants). Caps: 50 resumes, 50 MB total; failures
    are listed in _errors.txt inside the ZIP, never silent."""
    import re as _re
    import zipfile
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    _employer_pipeline_guard(db, j)
    # Blocked applicants' resumes are excluded entirely; the SQL
    # limit (51) bounds the load and still detects truncation.
    pairs = (db.query(Application, User)
             .join(User, Application.student_id == User.id)
             .filter(Application.job_id == job_id,
                     Application.status != "withdrawn",
                     User.resume_path.isnot(None), User.resume_path != "",
                     _not_blocked_exists(user.id, User.id),
                     or_(User.is_suspended == False,  # noqa: E712
                         User.is_suspended.is_(None)),
                     or_(User.is_deactivated == False,  # noqa: E712
                         User.is_deactivated.is_(None)))
             .order_by(Application.id.asc())
             .limit(51)
             .all())
    truncated = len(pairs) > 50
    targets = [(a.id, st.full_name or "applicant", st.resume_path)
               for a, st in pairs[:50]]
    if not targets:
        raise HTTPException(404, "No applicant resumes available")
    db.close()  # release session before network fetches
    buf = io.BytesIO()
    errors, total_bytes, added = [], 0, 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for app_id, name, path in targets:
            try:
                data, ext = fetch_resume_bytes(path)
            except Exception:
                data, ext = None, ".pdf"
            if not data:
                errors.append(f"application {app_id}: resume unavailable")
                continue
            if total_bytes + len(data) > 50 * 1024 * 1024:
                errors.append(f"application {app_id}: skipped, 50 MB cap")
                continue
            safe = _re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._") or "applicant"
            zf.writestr(f"{app_id}_{safe}_resume{ext}", data)
            total_bytes += len(data)
            added += 1
        if truncated:
            errors.append("Only the first 50 resumes were included.")
        if errors:
            zf.writestr("_errors.txt", "\n".join(errors))
    if not added:
        raise HTTPException(502, "Could not load any resumes right now")
    return Response(
        content=buf.getvalue(), media_type="application/zip",
        headers={
            "Content-Disposition":
                f'attachment; filename="resumes-job-{job_id}.zip"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        })


class InterviewIn(BaseModel):
    interview_at: datetime
    interview_note: Optional[str] = Field(default="", max_length=500)
    # Room / address / meeting link. Stored in an
    # interview_location column when one exists, else encoded as a
    # "Location: ..." first line of interview_note.
    interview_location: Optional[str] = Field(default="", max_length=500)


def _interview_owner_app(db: Session, app_id: int, user: User,
                         guard: bool = True):
    """Employer-owner-only application lookup (404 for everyone else,
    no existence oracle). Locks job then application rows so a
    parallel withdraw/reject/schedule serializes cleanly. guard=
    False is for interview CANCEL cleanup, which must work even
    when the job was admin-rejected or the student suspended."""
    a = db.get(Application, app_id)
    if not a:
        raise HTTPException(404, "Not found")
    j = _lock_job(db, a.job_id)
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Not found")
    a = _lock_app(db, app_id)
    if guard:
        _employer_pipeline_guard(db, j, student_id=a.student_id)
    return a, j


@router.post("/{app_id}/interview",
             dependencies=[Depends(rate_limit("interview-schedule", 20,
                                              per_user=True))])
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
    location = (data.interview_location or "").strip()
    if len(note) > 500 or len(location) > 500:
        raise HTTPException(400, "Interview note/location must be 500 characters or less")

    a, j = _interview_owner_app(db, app_id, user)
    _raise_if_blocked(db, user.id, a.student_id)
    if a.status not in ("pending", "shortlisted"):
        db.rollback()
        raise HTTPException(
            400, f"Cannot schedule an interview for a {a.status} application")
    rescheduled = getattr(a, "interview_at", None) is not None
    stored = when.astimezone(timezone.utc).replace(tzinfo=None)
    if rescheduled:
        # Identical reschedule = no-op: no notification, email,
        # timeline event, and the student's response is preserved.
        cur_location, cur_note = _split_interview_note(a)
        cur_at = a.interview_at
        if isinstance(cur_at, datetime) and cur_at.tzinfo is not None:
            cur_at = cur_at.astimezone(timezone.utc).replace(tzinfo=None)
        if cur_at == stored and cur_location == location \
                and (cur_note or "").strip() == note:
            response_now, _ = _interview_response(
                _timeline_for(db, [a.id]).get(a.id, []))
            db.rollback()
            return {
                "ok": True, "application_id": a.id, "status": a.status,
                "interview_at": when.astimezone(timezone.utc).isoformat(),
                "interview_at_pkt": when.astimezone(PKT).isoformat(),
                "interview_note": note, "interview_location": location,
                "interview_response": (getattr(a, "interview_response", None)
                                       or response_now),
                "rescheduled": False, "duplicate": True,
            }
    # Actual changes only (identical reschedule returned above):
    # max 10 schedule/cancel changes per hour per application, so
    # minute-shifting reschedules cannot spam the student. Shared
    # bucket with cancel below.
    try:
        check_rate_limit(f"interview-change:{a.id}", 10, 3600)
    except HTTPException:
        db.rollback()
        raise
    # Atomic under the application row lock: concurrent schedules
    # serialize, the latest wins, each request sends exactly one
    # notification (scheduled, then rescheduled). The conditional
    # claim also stops a withdraw/reject/hire resurrecting one.
    stored_note = note
    values = {"interview_at": stored}
    if hasattr(Application, "interview_location"):
        values["interview_location"] = location
    elif location:
        stored_note = f"{_LOCATION_PREFIX}{location}\n{note}".strip()
    values["interview_note"] = stored_note[:500]
    if hasattr(Application, "interview_response"):
        values["interview_response"] = None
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
               + (f" Location: {location}." if location else "")
               + (f" Note: {note}" if note else ""))
    db.add(Notification(
        user_id=a.student_id, application_id=a.id, type="interview",
        title="Interview " + ("Rescheduled" if rescheduled else "Scheduled"),
        content=content,
    ))
    record_event(db, a,
                 "interview_rescheduled" if rescheduled else "interview_scheduled",
                 actor=user,
                 note=f"{when_text}"
                      + (f" — {location}" if location else "")
                      + (f" — {note}" if note else ""))
    student = db.get(User, a.student_id)
    job_title, company = j.title, user.company_name or ""
    db.commit()
    _send_gated(student, "interview",
                f"Interview {verb}: {job_title}",
                interview_email(getattr(student, "full_name", "") or "",
                                job_title, when_text,
                                (f"Location: {location}. {note}".strip()
                                 if location else note), company,
                                rescheduled=rescheduled))
    return {
        "ok": True,
        "application_id": a.id,
        "status": a.status,
        "interview_at": when.astimezone(timezone.utc).isoformat(),
        "interview_at_pkt": when.astimezone(PKT).isoformat(),
        "interview_note": note,
        "interview_location": location,
        "interview_response": None,
        "rescheduled": rescheduled,
    }


@router.delete("/{app_id}/interview",
               dependencies=[Depends(rate_limit("interview-cancel", 20,
                                                per_user=True))])
def cancel_interview(app_id: int,
                     user: User = Depends(require_role("employer")),
                     db: Session = Depends(get_db)):
    """Cancel a scheduled interview (idempotent: no interview -> ok with
    cancelled=False, no notification/event)."""
    # Cleanup must work even if the JOB was admin-rejected/edited to
    # pending or the student is suspended: no pipeline guard here.
    # (Scheduling/rescheduling stay fully guarded, and a terminal
    # application with no interview is an idempotent no-op.)
    a, j = _interview_owner_app(db, app_id, user, guard=False)
    previous = getattr(a, "interview_at", None)
    if previous is None:
        db.rollback()
        return {"ok": True, "application_id": a.id, "cancelled": False,
                "interview_at": None, "interview_note": ""}
    # Cancel is cleanup, direction-aware: if the EMPLOYER blocked
    # the student, cancelling must still work so no live interview
    # is stranded on the student's dashboard; if the STUDENT
    # blocked the employer, the employer stays cut off (403, no
    # notification reaches the student). Same per-application
    # change bucket as scheduling (schedule/cancel flip-flop cap).
    _by_me, by_them = block_state(db, user.id, a.student_id)
    if by_them:
        db.rollback()
        raise HTTPException(403, BLOCKED_MSG)
    try:
        check_rate_limit(f"interview-change:{a.id}", 10, 3600)
    except HTTPException:
        db.rollback()
        raise
    clear_values = _clear_interview({})
    if hasattr(Application, "interview_location"):
        clear_values["interview_location"] = ""
    if hasattr(Application, "interview_response"):
        clear_values["interview_response"] = None
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id,
               Application.interview_at.isnot(None))
        .values(**clear_values)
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


class InterviewRespondIn(BaseModel):
    # accepted | declined | reschedule_requested
    # (accept/decline/reschedule aliases accepted).
    # Both {"response": ...} and {"action": ...} are accepted.
    response: str = Field(default="", max_length=40)
    action: Optional[str] = Field(default=None, max_length=40)
    note: Optional[str] = Field(default="", max_length=500)

    @model_validator(mode="before")
    @classmethod
    def _action_alias(cls, data):
        if isinstance(data, dict) and not data.get("response") \
                and data.get("action"):
            data = {**data, "response": data["action"]}
        return data


@router.post("/{app_id}/interview/respond",
             dependencies=[Depends(rate_limit("interview-respond", 60,
                                              per_user=True))])
def respond_interview(app_id: int, data: InterviewRespondIn,
                      user: User = Depends(require_role("student")),
                      db: Session = Depends(get_db)):
    """Student accepts / declines / asks to reschedule an interview.
    State is derived from timeline events (no column needed):
    interview_accepted / interview_declined /
    interview_reschedule_requested. Decline/reschedule-request KEEP
    the interview time, marked by interview_response in payloads.
    Employer gets an in-app notification + interview-gated email.
    Repeating the same response is idempotent (no re-notify)."""
    aliases = {"accept": "accepted", "accepted": "accepted",
               "decline": "declined", "declined": "declined",
               "reschedule": "reschedule_requested",
               "reschedule_requested": "reschedule_requested",
               "reschedule-requested": "reschedule_requested"}
    response = aliases.get((data.response or "").strip().lower())
    if not response:
        raise HTTPException(
            422, "response must be accepted, declined or "
                 "reschedule_requested")
    note = (data.note or "").strip()[:500]
    a = db.get(Application, app_id)
    if not a or a.student_id != user.id:
        raise HTTPException(404, "Not found")
    j = _lock_job(db, a.job_id)
    a = _lock_app(db, app_id)
    if not j:
        db.rollback()
        raise HTTPException(404, "Not found")
    if getattr(a, "interview_at", None) is None:
        db.rollback()
        raise HTTPException(400, "No interview is scheduled for this application")
    interview_at = a.interview_at
    if isinstance(interview_at, datetime) and interview_at.tzinfo is None:
        interview_at = interview_at.replace(tzinfo=timezone.utc)
    if interview_at <= datetime.now(timezone.utc):
        db.rollback()
        raise HTTPException(
            422, "This interview time has already passed, so it can "
                 "no longer be accepted, declined or rescheduled")
    if a.status not in ("pending", "shortlisted"):
        db.rollback()
        raise HTTPException(
            400, f"Cannot respond to an interview for a {a.status} application")
    if not job_approved(j) or j.is_active is False:
        db.rollback()
        raise HTTPException(400, "This job is not live, so its interview is closed")
    employer = _lock_user(db, j.employer_id)
    # Block direction matters here: if the STUDENT blocked the
    # employer, responding would notify someone they cut off — refuse.
    # If the EMPLOYER blocked the student, the student may still
    # decline/answer the already-scheduled interview instead of
    # being stranded with it.
    by_me, _by_them = block_state(db, user.id, j.employer_id)
    if by_me:
        db.rollback()
        raise HTTPException(403, BLOCKED_MSG)
    if _hidden(employer):
        db.rollback()
        raise HTTPException(403, "This employer account is unavailable")
    entries = _timeline_for(db, [a.id]).get(a.id, [])
    current, current_note = _interview_response(entries)
    current = getattr(a, "interview_response", None) or current
    if current == response:
        # Repeat of the same response (any note) is a no-op: no
        # notification/email/event, original note stands.
        db.rollback()
        return {"ok": True, "application_id": a.id,
                "interview_response": response,
                "interview_response_note": current_note,
                "duplicate": True}
    # Actual changes only: max 5 per hour per application, so
    # accept/decline flip-flopping cannot spam the employer.
    try:
        check_rate_limit(f"interview-respond-change:{a.id}", 5, 3600)
    except HTTPException:
        db.rollback()
        raise
    event = {"accepted": "interview_accepted",
             "declined": "interview_declined",
             "reschedule_requested": "interview_reschedule_requested"}[response]
    record_event(db, a, event, actor=user, note=note)
    if hasattr(Application, "interview_response"):
        db.execute(update(Application).where(Application.id == a.id)
                   .values(interview_response=response))
    when_text = _fmt_pkt(a.interview_at)
    verb = {"accepted": "accepted",
            "declined": "declined",
            "reschedule_requested": "asked to reschedule"}[response]
    db.add(Notification(
        user_id=j.employer_id, application_id=a.id, type="interview",
        title="Interview " + response.replace("_", " ").title(),
        content=(f"{user.full_name} {verb} the interview for "
                 f"'{j.title}' scheduled for {when_text}."
                 + (f" Note: {note}" if note else ""))))
    job_title, student_name = j.title, user.full_name
    db.commit()
    _send_gated(employer, "interview",
                f"Interview {verb}: {job_title}",
                interview_email(
                    getattr(employer, "full_name", "") or "",
                    job_title, when_text,
                    f"{student_name} {verb} this interview."
                    + (f" Note: {note}" if note else ""), ""))
    return {"ok": True, "application_id": a.id,
            "interview_response": response,
            "interview_response_note": note or None,
            "duplicate": False}


@router.get("/{app_id}", response_model=ApplicationOut,
            dependencies=[Depends(rate_limit("application-detail", 600,
                                             per_user=True))])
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
    return _enrich(a, db, viewer=user)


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
    blocked_pair = bool(
        job and user.role == "employer" and job.employer_id == user.id
        and any(block_state(db, user.id, a.student_id)))
    allowed = (
        user.role == "admin"
        or a.student_id == user.id
        or (user.role == "employer" and job_approved(job)
            and job.employer_id == user.id and not _hidden(student)
            and a.status != "withdrawn" and not blocked_pair)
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
    meaningful character (after any whitespace/control padding,
    including newlines some parsers strip) is one of = + - @ | %
    is prefixed with a single quote so Excel/Sheets show it as text
    instead of evaluating it (covers "\n=cmd", "|cmd", "%cmd")."""
    import unicodedata
    text = "" if value is None else str(value)
    i = 0
    while i < len(text):
        ch = text[i]
        # Leading control/format chars and any unicode space are
        # stripped by some parsers before evaluating a formula.
        if ch.isspace() or unicodedata.category(ch) in ("Cc", "Cf", "Zs"):
            i += 1
        else:
            break
    if text[i:i + 1] in ("=", "+", "-", "@", "|", "%"):
        return "'" + text
    return text


@_csv_router.get("/api/jobs/{job_id}/applicants.csv",
                 dependencies=[Depends(rate_limit("applicants-csv", 20,
                                                  per_user=True))])
def export_applicants_csv(job_id: int,
                          user: User = Depends(require_role("employer")),
                          db: Session = Depends(get_db)):
    """Employer downloads their own job's applicants as CSV. Other
    employers / missing jobs get 404; an unapproved job gets the
    pipeline guard. Withdrawn included (status column); suspended/
    deactivated students excluded, matching the applicants list.
    match_score is the live score (same source as the list). No
    silent truncation: over 10000 applicants is an explicit 413."""
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    _employer_pipeline_guard(db, j)
    query = (db.query(Application, User)
             .join(User, Application.student_id == User.id)
             .filter(Application.job_id == job_id,
                     or_(User.is_suspended == False,  # noqa: E712
                         User.is_suspended.is_(None))))
    if hasattr(User, "is_deactivated"):
        query = query.filter(or_(User.is_deactivated == False,  # noqa: E712
                                 User.is_deactivated.is_(None)))
    total = query.with_entities(func.count(Application.id)).scalar() or 0
    if total > 10000:
        raise HTTPException(
            413, f"This job has {total} applicants; CSV export is "
                 f"capped at 10000. Use the applicants list filters "
                 f"to work through them in parts.")
    pairs = query.all()
    blocked = _blocked_ids(db, user.id, [st.id for _a, st in pairs])
    scored = sorted(((match_score(student, j), a, student)
                     for a, student in pairs),
                    key=lambda t: (t[0], t[1].id), reverse=True)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["name", "email", "phone", "city", "status",
                     "match_score", "applied_at", "cover_note"])
    for score, a, student in scored:
        applied = a.created_at
        if isinstance(applied, datetime):
            if applied.tzinfo is None:
                applied = applied.replace(tzinfo=timezone.utc)
            applied_text = applied.astimezone(PKT).isoformat()
        else:
            applied_text = str(applied or "")
        hide_contact = student.id in blocked
        writer.writerow([
            _csv_safe(student.full_name),
            _csv_safe("" if hide_contact else student.email),
            _csv_safe("" if hide_contact else student.phone),
            _csv_safe(student.city),
            _csv_safe(a.status),
            _csv_safe(f"{score:.2f}"),
            _csv_safe(applied_text),
            _csv_safe(_scrub_emails(a.cover_note)
                      if hide_contact else a.cover_note),
        ])
    body = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return Response(
        content=body,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition":
                f'attachment; filename="applicants-job-{job_id}.csv"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Total-Count": str(total),
        },
    )


router.routes.extend(_csv_router.routes)
