import math
import re
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import (APIRouter, Depends, HTTPException, Query, Request,
                     Response)
from sqlalchemy import and_, case, exists, func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from ..cities import validate_address, validate_city, validate_title
from ..database import get_db
from ..deps import get_current_user, optional_current_user, require_role
from ..models import (AdminAuditLog, Application,
                      BlockedUser, Job, JobView, Notification, SavedJob,
                      User, deadline_is_expired, pkt_today)
from ..ratelimit import client_ip, rate_limit
from ..schemas import (JOB_SHIFTS, JOB_SORTS, JOB_TYPES, EmployerProfileOut,
                       JobCreate, JobDraftRequest, JobDraftResponse, JobOut,
                       JobUpdate, SavedJobsOut)
from ..serializers import job_out
from ..shift import normalize_shift, shift_matches
from ..services.ai_service import evaluate_match, generate_job_draft
from ..services.email_service import email_pref, send_email
from ..services.interview_cleanup import clear_interviews_for_job
from ..services.matching_service import match_score, rank_jobs

router = APIRouter(prefix="/api/jobs", tags=["jobs"])
# Public employer profiles + the paginated saved-jobs list live here
# (jobs domain); main.py registers both routers.
employers_router = APIRouter(prefix="/api/employers", tags=["employers"])
saved_jobs_router = APIRouter(prefix="/api/users", tags=["users"])


def _hidden_user(user) -> bool:
    """Suspended or deactivated."""
    return bool(user is not None
                and (getattr(user, "is_suspended", False)
                     or getattr(user, "is_deactivated", False)))


def _unavailable_reason(j: Job) -> str:
    """Why a job is not publicly available, "" when it is live."""
    if (j.moderation_status or "approved") == "rejected":
        return "rejected"
    if (j.moderation_status or "approved") != "approved":
        return "pending"
    employer = None
    try:
        employer = j.employer
    except Exception:
        employer = None
    if employer is not None and getattr(employer, "is_suspended", False):
        return "employer_suspended"
    if employer is not None and getattr(employer, "is_deactivated", False):
        return "employer_deactivated"
    if j.is_active is False:
        return "closed"
    if deadline_is_expired(getattr(j, "deadline", None)):
        return "expired"
    return ""


def _enrich(j: Job, is_saved: bool = False, saved_at=None,
            applicant_count=None, hide_unavailable_content: bool = False) -> JobOut:
    out = job_out(j, is_saved=is_saved, saved_at=saved_at)
    reason = _unavailable_reason(j)
    out.is_available = not reason
    out.unavailable_reason = reason
    out.views_count = int(getattr(j, "views_count", 0) or 0)
    if applicant_count is not None:
        out.applicant_count = int(applicant_count)
    if hide_unavailable_content and reason in (
            "rejected", "pending", "employer_suspended",
            "employer_deactivated"):
        # Saved list: title + state badge only. The full text of a
        # rejected / suspended-employer job must not keep circulating
        # through bookmarks (unsave still works).
        out.description = ""
        out.address = ""
        out.pay = ""
        out.shift = ""
        out.required_skills = []
        out.rejection_reason = ""
        if reason == "employer_deactivated":
            out.employer_name = "Deactivated user"
            out.company_name = None
            out.employer_has_avatar = False
    return out


def _applicant_count_query(db: Session):
    """THE applicant_count definition, everywhere it is computed in
    this slice: non-withdrawn applications from students who are
    neither suspended nor deactivated (matches applicants-list
    visibility). Admin list (admin.py, other slice) must use the
    same: join users, status != 'withdrawn', not suspended/
    deactivated — its current count only excludes withdrawn."""
    return (db.query(Application.job_id, func.count(Application.id))
            .join(User, Application.student_id == User.id)
            .filter(Application.status != "withdrawn",
                    or_(User.is_suspended == False,  # noqa: E712
                        User.is_suspended.is_(None)),
                    or_(User.is_deactivated == False,  # noqa: E712
                        User.is_deactivated.is_(None))))


def _page_headers(response, total: int, offset: int, page_len: int):
    if response is not None:
        response.headers["X-Total-Count"] = str(total)
        response.headers["X-Has-More"] = str(
            offset + page_len < total).lower()


def is_expired(job_or_deadline) -> bool:
    """Deadline end-of-day Asia/Karachi; legacy NULL never expires."""
    return deadline_is_expired(getattr(job_or_deadline, "deadline",
                                       job_or_deadline))


def unexpired_condition():
    """SQL twin of is_expired: no deadline, or deadline is today
    (Asia/Karachi) or later."""
    return or_(Job.deadline.is_(None), Job.deadline >= pkt_today())


def _validate_deadline(deadline):
    """Endpoint-side deadline window (schema checks it too): today
    (Asia/Karachi) through 90 days ahead; None = no deadline."""
    if deadline is None:
        return
    today = pkt_today()
    if deadline < today:
        raise HTTPException(422, "Deadline cannot be in the past")
    if deadline > today + timedelta(days=90):
        raise HTTPException(422, "Deadline can be at most 90 days from today")


_PAY_AMOUNT_RE = re.compile(r"\d[\d,]*(?:\.\d+)?")
_PAY_DIVISORS = (  # (unit pattern, hours in that period)
    (r"(?:/|per\s+)(?:hr|hour)\b", 1),
    (r"(?:/|per\s+)day\b", 8),
    (r"(?:/|per\s+)week\b", 40),
    (r"(?:/|per\s+)month\b", 160),
)


def parse_pay_hourly(pay) -> Optional[float]:
    """Hourly equivalent of a pay string for sort/min_pay:
    /hr as-is, /day /8, /week /40, /month /160 (unitless counts as
    monthly, matching _pay_checked); a range uses its midpoint.
    'Negotiable'/empty/unparseable -> None (sorts last, fails min_pay)."""
    text = " ".join(str(pay or "").strip().lower().split())
    if not text or text == "negotiable":
        return None
    amounts = [float(a.replace(",", ""))
               for a in _PAY_AMOUNT_RE.findall(text)]
    if not amounts or len(amounts) > 2 or any(a <= 0 for a in amounts):
        return None
    amount = sum(amounts) / len(amounts)  # range midpoint / single
    for pattern, hours in _PAY_DIVISORS:
        if re.search(pattern, text):
            return amount / hours
    return amount / 160


def _canonical_filter(value, allowlist, label):
    for item in allowlist:
        if item.lower() == str(value).strip().lower():
            return item
    raise HTTPException(
        422, f"{label} must be one of: {', '.join(allowlist)}")


def _saved_job_ids(db: Session, viewer, job_ids) -> set:
    """Which of job_ids the viewer (student only) has saved."""
    if viewer is None or viewer.role != "student" or not job_ids:
        return set()
    return {r[0] for r in db.query(SavedJob.job_id).filter(
        SavedJob.user_id == viewer.id,
        SavedJob.job_id.in_(list(job_ids))).all()}


def _like(value: str) -> str:
    """Escape LIKE wildcards in user input."""
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def published_condition():
    """ONE definition of published (L6): approved, with legacy NULL rows
    (pre-moderation) treated as approved everywhere."""
    return or_(Job.moderation_status == "approved",
               Job.moderation_status.is_(None),
               Job.moderation_status == "")  # legacy '' = approved


def _visible_jobs(db: Session):
    """Published jobs: active, admin-approved, employer not suspended.
    Pending/rejected jobs are visible only to their employer and admins."""
    q = (
        db.query(Job)
        .options(joinedload(Job.employer))
        .join(User, Job.employer_id == User.id)
        .filter(or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
                or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
                published_condition(), unexpired_condition())
    )
    if hasattr(User, "is_deactivated"):
        q = q.filter(or_(User.is_deactivated == False,  # noqa: E712
                         User.is_deactivated.is_(None)))
    return q


@router.get("/public-stats",
            dependencies=[Depends(rate_limit("public-stats", 120))])
def public_stats(db: Session = Depends(get_db),
                 _viewer: Optional[User] = Depends(optional_current_user)):
    """Real counts for the home page (no dummy numbers). Counts match what
    visitors can actually see: email-verified users, and published jobs of
    non-suspended employers."""
    def count(model, *conds):
        q = db.query(func.count(model.id))
        for c in conds:
            q = q.filter(c)
        return q.scalar() or 0
    live_jobs = (_visible_jobs(db)
                 .with_entities(func.count(Job.id)).scalar() or 0)
    # Legacy NULL is_suspended means NOT suspended (the old
    # == False filter silently dropped those users from the count).
    not_suspended = or_(User.is_suspended == False,  # noqa: E712
                        User.is_suspended.is_(None))
    extra = []
    if hasattr(User, "is_deactivated"):
        extra.append(or_(User.is_deactivated == False,  # noqa: E712
                         User.is_deactivated.is_(None)))
    return {
        "students": count(User, User.role == "student", not_suspended,
                          User.is_verified == True, *extra),  # noqa: E712
        "employers": count(User, User.role == "employer", not_suspended,
                           User.is_verified == True, *extra),  # noqa: E712
        "active_jobs": live_jobs,
    }


@router.get("", response_model=List[JobOut],
            dependencies=[Depends(rate_limit("public-jobs", 180))])
def list_jobs(
    city: Optional[str] = None,
    category: Optional[str] = None,
    q: Optional[str] = None,
    sort: str = "newest",
    job_type: Optional[str] = None,
    shift: Optional[str] = None,
    min_pay: Optional[float] = Query(None, ge=0),
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    response: Response = None,
    db: Session = Depends(get_db),
    _viewer: Optional[User] = Depends(optional_current_user),
):
    # Guests see public jobs as before; a suspended token is limited to
    # the allowlist in deps and gets 403 here. Expired jobs are hidden
    # (see _visible_jobs) in every sort/filter combination.
    sort = _canonical_filter(sort, JOB_SORTS, "sort")
    if job_type:
        job_type = _canonical_filter(job_type, JOB_TYPES, "job_type")
    if shift:
        shift = _canonical_filter(shift, JOB_SHIFTS, "shift")
    if min_pay is not None and not math.isfinite(min_pay):
        raise HTTPException(422, "min_pay must be a finite number")
    query = _visible_jobs(db)
    if city:
        query = query.filter(Job.city.ilike(_like(city), escape="\\"))
    if category:
        # Case-insensitive exact match ("cafe" finds Cafe); LIKE
        # wildcards in the input are literal, not patterns.
        query = query.filter(
            func.lower(Job.category) == category.strip().lower())
    if q:
        query = query.filter(Job.title.ilike(_like(q), escape="\\"))
    if job_type:
        query = query.filter(Job.job_type == job_type)
    if sort in ("pay_high", "pay_low") or min_pay is not None or shift:
        # Pay is a display string and legacy shifts may be a bare
        # "5-9 PM" with no period word, so hourly conversion and the
        # shift-bucket test (explicit word OR period inferred from
        # the times) happen in Python over the filtered set, then
        # sorting and pagination apply — counts stay exact. (Scale
        # note: this loads the filtered set; fine at current volume,
        # a stored pay_hourly/shift_period column is the fix if the
        # catalogue grows to tens of thousands.)
        rows = query.all()
        if shift:
            rows = [j for j in rows if shift_matches(j.shift, shift)]
        hourly = {j.id: parse_pay_hourly(j.pay) for j in rows}
        if min_pay is not None:
            rows = [j for j in rows
                    if hourly[j.id] is not None and hourly[j.id] >= min_pay]
        epoch = datetime.min
        if sort == "pay_high":
            rows.sort(key=lambda j: (hourly[j.id] is None,
                                     -(hourly[j.id] or 0),
                                     -(j.created_at or epoch).timestamp()
                                     if j.created_at else 0, -j.id))
        elif sort == "pay_low":
            rows.sort(key=lambda j: (hourly[j.id] is None,
                                     hourly[j.id] or 0,
                                     -(j.created_at or epoch).timestamp()
                                     if j.created_at else 0, -j.id))
        elif sort == "oldest":
            rows.sort(key=lambda j: (j.created_at or epoch, j.id))
        else:  # newest
            rows.sort(key=lambda j: (j.created_at or epoch, j.id),
                      reverse=True)
        total = len(rows)
        rows = rows[offset:offset + limit]
    else:
        total = (query.with_entities(func.count(Job.id)).scalar() or 0)
        order = ((Job.created_at.asc(), Job.id.asc()) if sort == "oldest"
                 else (Job.created_at.desc(), Job.id.desc()))
        rows = query.order_by(*order).offset(offset).limit(limit).all()
    _page_headers(response, total, offset, len(rows))
    saved_ids = _saved_job_ids(db, _viewer, [j.id for j in rows])
    return [_enrich(j, j.id in saved_ids) for j in rows]


@router.get("/recommended",
            dependencies=[Depends(rate_limit("recommended", 30, per_user=True))])
def recommended(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.role != "student" or _hidden_user(user):
        return []

    from types import SimpleNamespace

    applied_job_ids = [
        row[0]
        for row in db.query(Application.job_id)
        .filter(Application.student_id == user.id,
                Application.status != "withdrawn")
        .all()
    ]
    # Never recommend a job the student cannot apply to because of
    # a block pair with its employer.
    jobs = (_visible_jobs(db)
            .filter(Job.id.notin_(applied_job_ids),
                    _not_blocked_with(user.id, Job.employer_id)).all())
    if not jobs:
        return []

    # M4: extract plain data and release the DB session/connection BEFORE
    # the (slow, network) AI evaluations.
    student = SimpleNamespace(
        skills=list(user.skills) if isinstance(user.skills, list) else user.skills,
        city=user.city, experience=user.experience, education=user.education,
        bio=user.bio, role=user.role)
    saved_ids = _saved_job_ids(db, user, [j.id for j in jobs])
    plain_jobs = []
    for j in jobs:
        emp = j.employer
        plain = SimpleNamespace(
            id=j.id, title=j.title, description=j.description,
            category=j.category, city=j.city, address=j.address, pay=j.pay,
            job_type=j.job_type,
            required_skills=list(j.required_skills) if isinstance(j.required_skills, list) else j.required_skills,
            shift=j.shift, deadline=j.deadline,
            is_active=True if j.is_active is None else j.is_active,
            moderation_status=j.moderation_status or "approved",
            rejection_reason=j.rejection_reason or "",
            created_at=j.created_at, employer_id=j.employer_id)
        plain._out = {
            "id": j.id, "title": j.title or "", "description": j.description or "",
            "category": j.category or "", "city": j.city or "",
            "address": j.address or "", "pay": j.pay or "",
            "job_type": j.job_type or "",
            "required_skills": plain.required_skills or [],  # JobOut splits legacy strings
            "shift": normalize_shift(j.shift), "is_active": plain.is_active,
            "moderation_status": plain.moderation_status,
            "rejection_reason": plain.rejection_reason,
            "deadline": j.deadline, "is_expired": False,
            "employer_has_avatar": bool(emp and emp.has_avatar),
            "created_at": j.created_at, "employer_id": j.employer_id,
            "employer_name": emp.full_name if emp else None,
            "company_name": emp.company_name if emp else None,
            "employer_verification_status": emp.verification_status if emp else "unverified",
            "match_reason": None,
            "is_saved": j.id in saved_ids,
        }
        plain_jobs.append(plain)
    db.close()

    top_candidates = rank_jobs(student, plain_jobs)[:12]
    final_results = []
    for item in top_candidates:
        job = item["job"]
        final_score = item["score"]
        reason = "Matches your skills, education, and location."
        ai_result = evaluate_match(student, job)
        if ai_result and "score" in ai_result:
            try:
                ai_score = float(ai_result["score"])
                if math.isfinite(ai_score):  # 1e999 -> inf must not leak out
                    final_score = max(0.0, min(100.0, ai_score))
            except (TypeError, ValueError):
                pass
            if isinstance(ai_result.get("reason"), str):
                reason = ai_result["reason"]
        if final_score >= 50.0:
            job_data = dict(job._out)
            # Validate/coerce legacy NULLs the same way JobOut does.
            job_data = JobOut(**job_data).model_dump()
            job_data["match_reason"] = reason
            final_results.append({"job": job_data, "score": final_score})

    final_results.sort(key=lambda x: x["score"], reverse=True)
    return final_results


@router.get("/employer/mine", response_model=List[JobOut],
            dependencies=[Depends(rate_limit("my-jobs", 600,
                                             per_user=True))])
def my_jobs(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    response: Response = None,
    user: User = Depends(require_role("employer")),
    db: Session = Depends(get_db),
):
    """Own postings with applicant_count and views_count. Totals in
    X-Total-Count / X-Has-More headers, list shape unchanged."""
    base = (db.query(Job).options(joinedload(Job.employer))
            .filter(Job.employer_id == user.id))
    total = base.with_entities(func.count(Job.id)).scalar() or 0
    rows = (base.order_by(Job.created_at.desc(), Job.id.desc())
            .offset(offset).limit(limit).all())
    counts = {}
    if rows:
        counts = {job_id: n for job_id, n in
                  _applicant_count_query(db)
                  .filter(Application.job_id.in_([j.id for j in rows]))
                  .group_by(Application.job_id).all()}
    _page_headers(response, total, offset, len(rows))
    return [_enrich(j, applicant_count=counts.get(j.id, 0)) for j in rows]


@router.post("/draft", response_model=JobDraftResponse,
             dependencies=[Depends(rate_limit("job-draft", 20, per_user=True))])
def create_job_draft(data: JobDraftRequest, user: User = Depends(require_role("employer")),
                     db: Session = Depends(get_db)):
    if not user.is_verified:  # before any AI city check
        raise HTTPException(
            403, "Please verify your email before posting a job. "
                 "Check your inbox for the verification link, or resend it from your dashboard.")
    city = data.city or user.city or ""
    db.close()  # M4: no DB connection held during AI calls
    if city.strip():
        try:
            city = validate_city(city)
        except ValueError as e:
            raise HTTPException(422, str(e))
    try:
        return generate_job_draft(
            title=data.title,
            pay=data.pay or "",
            city=city,
            category=data.category or "General",
            job_type=data.job_type or "Part-time",
            shift=data.shift or "",
            address=data.address or "",
        )
    except RuntimeError as e:
        raise HTTPException(503, str(e))


def _not_blocked_with(viewer_id, other_col):
    """SQL NOT EXISTS: no block pair (either direction) between
    viewer_id and other_col."""
    return ~exists().where(or_(
        and_(BlockedUser.blocker_id == viewer_id,
             BlockedUser.blocked_id == other_col),
        and_(BlockedUser.blocked_id == viewer_id,
             BlockedUser.blocker_id == other_col)))


def _eligible_students(db: Session, employer_id):
    return db.query(User).filter(
        User.role == "student", User.id != employer_id,
        User.is_verified == True,  # noqa: E712
        or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
        or_(User.is_deactivated == False,  # noqa: E712
            User.is_deactivated.is_(None)),
        _not_blocked_with(employer_id, User.id))


def notify_job_alerts(db: Session, job: Job, actor=None) -> int:
    """Job alerts: notify students whose saved jobs share this job's
    category or city, or whose profile city matches and skills
    overlap (city alone when the job lists no skills).

    Bounded + deterministic: saved-interest candidates come from a
    SQL query filtered to this category/city, newest saved interest
    first (scan cap 2000); profile candidates from a city-filtered
    SQL query ordered by live match score (scan cap 2000). At most
    500 recipients. Block pairs with the employer are excluded in
    SQL. Dedupe is by notification type='job_alert' + the exact
    "(job #<id>)" marker suffix (never the title), so re-approve /
    reopen never re-alerts. Announcements-gated email is queued
    only AFTER the caller's transaction commits (this is called
    inside the admin-approve transaction), bounded by the same cap.

    No-ops for pending/rejected/closed/expired jobs and suspended/
    deactivated employers; never commits itself."""
    if _unavailable_reason(job):
        return 0
    marker = f"(job #{job.id})"
    category = (job.category or "").strip().lower()
    city = (job.city or "").strip().lower()

    # 1) Saved-interest candidates, newest saved interest first.
    ordered, seen = [], set()
    saved_rows = (
        db.query(User, SavedJob.created_at, SavedJob.id)
        .join(SavedJob, SavedJob.user_id == User.id)
        .join(Job, SavedJob.job_id == Job.id)
        .filter(User.role == "student", User.id != job.employer_id,
                User.is_verified == True,  # noqa: E712
                or_(User.is_suspended == False,  # noqa: E712
                    User.is_suspended.is_(None)),
                or_(User.is_deactivated == False,  # noqa: E712
                    User.is_deactivated.is_(None)),
                _not_blocked_with(job.employer_id, User.id),
                or_(func.lower(func.trim(Job.category)) == category,
                    func.lower(func.trim(Job.city)) == city))
        .order_by(SavedJob.created_at.desc(), SavedJob.id.desc())
        .limit(2000).all())
    for student, _saved_at, _saved_id in saved_rows:
        if student.id not in seen:
            seen.add(student.id)
            ordered.append(student)

    # 2) Profile city (+ skills) candidates by match score.
    if city:
        job_skills = {str(x).strip().lower()
                      for x in (job.required_skills or [])
                      if str(x).strip()}
        profile = []
        for student in (_eligible_students(db, job.employer_id)
                        .filter(func.lower(func.trim(User.city)) == city)
                        .order_by(User.id.asc()).limit(2000).all()):
            if student.id in seen:
                continue
            if job_skills:
                raw = student.skills
                if isinstance(raw, str):
                    raw = raw.split(",")
                mine = {str(x).strip().lower()
                        for x in (raw or []) if str(x).strip()}
                if not (mine & job_skills):
                    continue
            profile.append((match_score(student, job), student))
        profile.sort(key=lambda t: (-t[0], t[1].id))
        for _score, student in profile:
            seen.add(student.id)
            ordered.append(student)

    if not ordered:
        return 0
    # Dedupe: type + exact job-id marker suffix, for candidates only.
    already = set()
    for user_id, content in db.query(
            Notification.user_id, Notification.content).filter(
            Notification.type == "job_alert",
            Notification.user_id.in_([u.id for u in ordered]),
            Notification.content.like(f"%{marker}")).all():
        if (content or "").rstrip().endswith(marker):
            already.add(user_id)

    import html as _html
    recipients = [u for u in ordered if u.id not in already][:500]
    emails = []
    for student in recipients:
        db.add(Notification(
            user_id=student.id, application_id=None, type="job_alert",
            title="New job matching your interests",
            content=(f"'{job.title}' in {job.city} "
                     f"({job.category or 'General'}) was just posted. "
                     f"{marker}")))
        if student.email and email_pref(student, "announcements"):
            emails.append((
                student.email, student.full_name or "",
                f"New job matching your interests: {job.title}",
                f"<p>A new job matching your interests was just "
                f"posted: <strong>{_html.escape(job.title or '')}"
                f"</strong> in {_html.escape(job.city or '')} "
                f"({_html.escape(job.category or 'General')}). "
                f"Open ShiftHub to view and apply.</p>"))
    if emails:
        def _send_alert_emails(_session, _emails=tuple(emails)):
            for to, name, subject, body in _emails:
                try:
                    send_email(to=to, to_name=name, subject=subject,
                               html=body)
                except Exception:
                    pass  # alert email must never break the caller
        try:
            from sqlalchemy import event as _sa_event
            _sa_event.listen(db, "after_commit", _send_alert_emails,
                             once=True)
        except Exception:
            _send_alert_emails(db)
    return len(recipients)


@router.patch("/{job_id}/toggle",
              dependencies=[Depends(rate_limit("job-toggle", 60,
                                               per_user=True))])
def toggle_job_status(job_id: int, user: User = Depends(require_role("employer")),
                      db: Session = Depends(get_db)):
    j = (db.query(Job).filter(Job.id == job_id)
         .with_for_update().populate_existing().first())
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Job not found or unauthorized")
    was_active = True if j.is_active is None else bool(j.is_active)  # legacy NULL = active
    active_cond = (Job.is_active.is_(None) if j.is_active is None
                   else Job.is_active == was_active)
    result = db.execute(
        update(Job)
        .where(Job.id == job_id, Job.employer_id == user.id, active_cond)
        .values(is_active=not was_active)
    )
    if result.rowcount == 0:
        db.rollback()
        db.refresh(j)
        return {"ok": True, "is_active": j.is_active}
    if was_active:
        # Closing strands scheduled interviews: clear + tell students.
        clear_interviews_for_job(
            db, j, "The employer has closed this job.", actor=user)
    db.commit()
    if not was_active:
        # Reopened: alert matching students (deduped per job). The
        # toggle already committed; an alert failure must not 500 it.
        try:
            db.refresh(j)
            if notify_job_alerts(db, j, actor=user):
                db.commit()
        except Exception:
            db.rollback()
    return {"ok": True, "is_active": not was_active}


@router.get("/{job_id}", dependencies=[Depends(rate_limit("public-job-detail", 180))])
def get_job(job_id: int, request: Request,
            viewer: Optional[User] = Depends(optional_current_user),
            db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j:
        raise HTTPException(404, "Job not found")
    is_owner = viewer is not None and viewer.id == j.employer_id
    is_admin = viewer is not None and viewer.role == "admin"
    employer_hidden = _hidden_user(j.employer)
    unpublished = (j.moderation_status or "approved") != "approved"
    inactive = j.is_active is False
    if (inactive or employer_hidden or unpublished or is_expired(j)) \
            and not (is_owner or is_admin):
        raise HTTPException(404, "Job not found")
    if not (is_owner or is_admin):
        # Views rule: at most ONE counted view per viewer identity
        # (user id when signed in, else client IP) per job per day
        # (Asia/Karachi date); owner/admin never count. The
        # job_views unique row is the dedupe — views_count only
        # increments when that row is newly inserted.
        viewer_key = (f"user:{viewer.id}" if viewer is not None
                      else f"ip:{client_ip(request)}")
        db.add(JobView(job_id=j.id, viewer_key=viewer_key,
                       view_date=pkt_today()))
        try:
            db.flush()
        except IntegrityError:
            db.rollback()  # already counted today for this identity
            j = db.get(Job, job_id)
            if j is None:  # deleted between load and view insert
                raise HTTPException(404, "Job not found")
        else:
            db.execute(update(Job).where(Job.id == j.id).values(
                views_count=func.coalesce(Job.views_count, 0) + 1))
            db.commit()
            db.refresh(j)
    return _enrich(j, j.id in _saved_job_ids(db, viewer, [j.id]))


@router.get("/{job_id}/similar", response_model=List[JobOut],
            dependencies=[Depends(rate_limit("similar-jobs", 180))])
def similar_jobs(job_id: int,
                 viewer: Optional[User] = Depends(optional_current_user),
                 db: Session = Depends(get_db)):
    """Up to 4 published, active, unexpired jobs sharing the source
    job's category or city (both first, then category, then city,
    newest within each). The source must be publicly visible, or the
    viewer its owner/admin — otherwise 404 like the detail page."""
    source = db.get(Job, job_id)
    if not source:
        raise HTTPException(404, "Job not found")
    is_owner = viewer is not None and viewer.id == source.employer_id
    is_admin = viewer is not None and viewer.role == "admin"
    publicly_visible = (
        source.is_active is not False
        and not _hidden_user(source.employer)
        and (source.moderation_status or "approved") == "approved"
        and not is_expired(source))
    if not publicly_visible and not (is_owner or is_admin):
        raise HTTPException(404, "Job not found")
    category = (source.category or "General").strip()
    city = (source.city or "").strip()
    def _exact(value: str) -> str:
        # Escape LIKE wildcards: a legacy category/city containing
        # % or _ must match literally, not as a pattern.
        return (value.replace("\\", "\\\\").replace("%", "\\%")
                .replace("_", "\\_"))
    same_cat = func.lower(func.trim(Job.category)) == category.lower()
    same_city = func.lower(func.trim(Job.city)) == city.lower()
    rank = case((and_(same_cat, same_city), 0),
                (same_cat, 1), else_=2)
    rows = (_visible_jobs(db)
            .filter(Job.id != source.id,
                    or_(Job.category.ilike(_exact(category), escape="\\"),
                        Job.city.ilike(_exact(city), escape="\\")))
            .order_by(rank, Job.created_at.desc(), Job.id.desc())
            .limit(4).all())
    saved_ids = _saved_job_ids(db, viewer, [j.id for j in rows])
    return [_enrich(j, j.id in saved_ids) for j in rows]


@employers_router.get("/{employer_id}", response_model=EmployerProfileOut,
                      dependencies=[Depends(rate_limit("employer-profile", 180))])
def employer_profile(employer_id: int,
                     limit: int = Query(50, ge=1, le=100),
                     offset: int = Query(0, ge=0),
                     viewer: Optional[User] = Depends(optional_current_user),
                     db: Session = Depends(get_db)):
    """Public employer profile with their published, active,
    unexpired jobs. No email/phone. Suspended, non-employer and
    missing accounts are all 404."""
    employer = db.get(User, employer_id)
    if (not employer or employer.role != "employer"
            or _hidden_user(employer)):
        raise HTTPException(404, "Employer not found")
    base = _visible_jobs(db).filter(Job.employer_id == employer.id)
    jobs_total = base.with_entities(func.count(Job.id)).scalar() or 0
    rows = (base.order_by(Job.created_at.desc(), Job.id.desc())
            .offset(offset).limit(limit).all())
    saved_ids = _saved_job_ids(db, viewer, [j.id for j in rows])
    return EmployerProfileOut(
        id=employer.id,
        company_name=employer.company_name or "",
        full_name=employer.full_name or "",
        city=employer.city or "",
        bio=employer.bio or "",
        verification_status=employer.verification_status or "unverified",
        member_since=employer.created_at,
        has_avatar=employer.has_avatar,
        jobs=[_enrich(j, j.id in saved_ids) for j in rows],
        jobs_total=jobs_total,
        jobs_has_more=offset + len(rows) < jobs_total)


@saved_jobs_router.get(
    "/me/saved-jobs", response_model=SavedJobsOut,
    dependencies=[Depends(rate_limit("saved-jobs-list", 120, per_user=True))])
def my_saved_jobs(limit: int = Query(50, ge=1, le=100),
                  offset: int = Query(0, ge=0),
                  u: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """The student's saved jobs, newest first, paginated. Closed /
    expired jobs stay listed so the student can unsave them;
    rejected / pending-again / suspended-or-deactivated-employer
    jobs stay listed as title + state only (is_available=false,
    unavailable_reason set, description/address/pay/shift/skills
    blanked). count/total is the total, has_more the next page.

    Lazy deadline reminders: fetching this list (the dashboard does)
    creates a deduped notification (+ announcements-gated email) when
    a saved live job's deadline is within 2 days, and once when it
    has expired."""
    if u.role != "student":
        raise HTTPException(403, "Only students can save jobs")
    base = (db.query(SavedJob, Job)
            .options(joinedload(Job.employer))
            .join(Job, SavedJob.job_id == Job.id)
            .filter(SavedJob.user_id == u.id))
    total = (db.query(func.count(SavedJob.id))
             .filter(SavedJob.user_id == u.id).scalar() or 0)
    rows = (base.order_by(SavedJob.created_at.desc(), SavedJob.id.desc())
            .offset(offset).limit(limit).all())
    _saved_deadline_reminders(db, u)
    jobs = [_enrich(job, is_saved=True, saved_at=saved.created_at,
                    hide_unavailable_content=True)
            for saved, job in rows]
    return {"count": total, "total": total, "jobs": jobs,
            "has_more": offset + len(jobs) < total}


def _saved_deadline_reminders(db: Session, student: User) -> None:
    """Deadline reminders over ALL the student's saved jobs (SQL
    query for due-soon/recently-expired deadlines — not just the
    fetched page), bounded to 200 scanned / 50 created per fetch.

    Decision: the in-app reminder is always created (that is the
    notification, and its row is the dedupe marker — created only
    when actually notified); email additionally requires the
    announcements pref, so announcements-off never burns a marker
    without an in-app reminder existing. Hired students (and block
    pairs with the employer) get no reminder. Deduped by an
    existing type='saved_deadline' notification carrying the exact
    (job, deadline, kind) marker suffix; a changed deadline
    re-reminds."""
    import html as _html
    if _hidden_user(student):
        return
    today = pkt_today()
    rows = (db.query(Job)
            .join(SavedJob, SavedJob.job_id == Job.id)
            .join(User, Job.employer_id == User.id)
            .filter(SavedJob.user_id == student.id,
                    Job.deadline.isnot(None),
                    Job.deadline >= today - timedelta(days=30),
                    Job.deadline <= today + timedelta(days=2),
                    published_condition(),
                    or_(Job.is_active == True,  # noqa: E712
                        Job.is_active.is_(None)),
                    or_(User.is_suspended == False,  # noqa: E712
                        User.is_suspended.is_(None)),
                    or_(User.is_deactivated == False,  # noqa: E712
                        User.is_deactivated.is_(None)),
                    _not_blocked_with(student.id, Job.employer_id),
                    ~exists().where(and_(
                        Application.job_id == Job.id,
                        Application.student_id == student.id,
                        Application.status == "hired")))
            .order_by(Job.deadline.asc(), Job.id.asc())
            .limit(200).all())
    if not rows:
        return
    existing = set()
    for (content,) in db.query(Notification.content).filter(
            Notification.user_id == student.id,
            Notification.type == "saved_deadline",
            or_(*[Notification.content.like(f"%(job #{j.id},%")
                  for j in rows])).all():
        existing.add((content or "").rstrip())
    fresh = []
    for job in rows:
        deadline = job.deadline
        if isinstance(deadline, datetime):
            deadline = deadline.date()
        if deadline < today:
            kind, title = "expired", "Saved job deadline passed"
            text = (f"The application deadline for your saved job "
                    f"'{job.title}' has passed ({deadline.isoformat()}).")
        else:
            kind, title = "soon", "Saved job deadline soon"
            text = (f"Your saved job '{job.title}' closes on "
                    f"{deadline.isoformat()} — apply before the deadline.")
        marker = f"(job #{job.id}, deadline {deadline.isoformat()}, {kind})"
        if any(c.endswith(marker) for c in existing):
            continue
        db.add(Notification(user_id=student.id, application_id=None,
                            type="saved_deadline", title=title,
                            content=f"{text} {marker}"))
        fresh.append((title, text))
        if len(fresh) >= 50:
            break
    if not fresh:
        return
    db.commit()
    if email_pref(student, "announcements"):
        for title, text in fresh:
            try:
                send_email(to=student.email,
                           to_name=student.full_name or "",
                           subject=title,
                           html=f"<p>{_html.escape(text)}</p>")
            except Exception:
                pass  # reminder email must never break the list


@router.get("/{job_id}/match",
            dependencies=[Depends(rate_limit("job-match", 120,
                                             per_user=True))])
def job_match(job_id: int, user: User = Depends(require_role("student")),
              db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if (not j or j.is_active is False or _hidden_user(j.employer)
            or _hidden_user(user)
            or (j.moderation_status or "approved") != "approved"
            or is_expired(j)):
        raise HTTPException(404, "Job not found")
    return {"score": match_score(user, j)}


def _saved_count(db: Session, user_id: int) -> int:
    return (db.query(func.count(SavedJob.id))
            .filter(SavedJob.user_id == user_id).scalar() or 0)


@router.put("/{job_id}/save",
            dependencies=[Depends(rate_limit("save-job", 120, per_user=True))])
@router.post("/{job_id}/save",
             dependencies=[Depends(rate_limit("save-job", 120, per_user=True))])
def save_job(job_id: int, user: User = Depends(require_role("student")),
             db: Session = Depends(get_db)):
    """Save (bookmark) a published job. Idempotent: saving twice keeps
    one row. Only published jobs are saveable — approved (legacy
    NULL/'' counts), active, employer not suspended; anything else is
    a 404, same as the public detail page."""
    # Lock job then employer rows: an admin reject / employer
    # suspend-deactivate / employer close either commits first (and
    # is seen here) or waits — a job cannot be saved in the gap.
    j = (db.query(Job).filter(Job.id == job_id)
         .with_for_update().populate_existing().first())
    employer = None
    if j is not None:
        employer = (db.query(User).filter(User.id == j.employer_id)
                    .with_for_update().populate_existing().first())
    if (not j or j.is_active is False or _hidden_user(employer)
            or _hidden_user(user)
            or (j.moderation_status or "approved") != "approved"
            or is_expired(j)):
        db.rollback()
        raise HTTPException(404, "Job not found")
    existing = (db.query(SavedJob)
                .filter(SavedJob.user_id == user.id,
                        SavedJob.job_id == job_id).first())
    if not existing:
        db.add(SavedJob(user_id=user.id, job_id=job_id))
        try:
            db.commit()
        except IntegrityError:  # parallel save won the unique race
            db.rollback()
    return {"ok": True, "job_id": job_id, "is_saved": True,
            "saved_count": _saved_count(db, user.id)}


@router.delete("/{job_id}/save",
               dependencies=[Depends(rate_limit("save-job", 120,
                                                per_user=True))])
def unsave_job(job_id: int, user: User = Depends(require_role("student")),
               db: Session = Depends(get_db)):
    """Unsave a job. Idempotent: unsaving a job that is not saved (or
    no longer exists) still succeeds."""
    db.query(SavedJob).filter(
        SavedJob.user_id == user.id,
        SavedJob.job_id == job_id).delete(synchronize_session=False)
    db.commit()
    return {"ok": True, "job_id": job_id, "is_saved": False,
            "saved_count": _saved_count(db, user.id)}


def _same_job_payload(existing: Job, data: JobCreate) -> bool:
    """Idempotency comparison: is this retry the SAME submission?"""
    skills = (existing.required_skills.split(",")
              if isinstance(existing.required_skills, str)
              else list(existing.required_skills or []))
    return ((existing.title or "") == (data.title or "")
            and (existing.description or "") == (data.description or "")
            and (existing.category or "General") == (data.category or "General")
            and (existing.city or "") == (data.city or "")
            and (existing.address or "") == (data.address or "")
            and (existing.pay or "") == (data.pay or "")
            and (existing.job_type or "Part-time") == (data.job_type or "Part-time")
            and skills == list(data.required_skills or [])
            and normalize_shift(existing.shift) == (data.shift or "")
            and existing.deadline == data.deadline)


def _idempotent_existing(existing: Job, data: JobCreate):
    """Same key + same payload = the same job (return it). Same key
    + DIFFERENT payload = a client bug: 409, never silently return
    the old job as if the new one posted."""
    if _same_job_payload(existing, data):
        return _enrich(existing)
    raise HTTPException(
        409, "This submission key was already used for a different "
             "job. Refresh the page and post again.")


def _fresh_employer_or_403(db: Session, employer_id: int) -> User:
    """Re-read the employer after the (slow) AI city check: role,
    email-verification and suspension/deactivation may have changed
    while validation ran, and the pre-check snapshot must not let a
    just-suspended/demoted employer post or edit."""
    fresh = db.get(User, employer_id, populate_existing=True)
    if fresh is None or fresh.role != "employer":
        raise HTTPException(403, "Only employers can post jobs")
    if _hidden_user(fresh):
        raise HTTPException(
            403, "Your account is suspended or deactivated, so you "
                 "cannot post or edit jobs right now.")
    if not fresh.is_verified:
        raise HTTPException(
            403, "Please verify your email before posting a job. "
                 "Check your inbox for the verification link, or "
                 "resend it from your dashboard.")
    return fresh


@router.post("", response_model=JobOut,
             dependencies=[Depends(rate_limit("job-create", 30, per_user=True))])
def create_job(data: JobCreate, user: User = Depends(require_role("employer")),
               db: Session = Depends(get_db)):
    if not user.is_verified:  # before the AI city check
        raise HTTPException(
            403,
            "Please verify your email before posting a job. "
            "Check your inbox for the verification link, or resend it from your dashboard.",
        )
    _validate_deadline(data.deadline)
    employer_id = user.id
    db.close()  # M4: release connection during AI city check
    try:
        data.city = validate_city(data.city)
    except ValueError as e:
        raise HTTPException(422, str(e))

    _fresh_employer_or_403(db, employer_id)
    payload = data.model_dump()
    client_request_id = (payload.pop("client_request_id", None) or "").strip() or None
    not_rejected = or_(Job.moderation_status.is_(None),
                       Job.moderation_status != "rejected")

    # Idempotency: same submission retried/double-clicked returns the same
    # job — but never a REJECTED one as if it succeeded (M5). A rejected
    # job's idempotency key is released so the repost creates a fresh
    # pending job instead of colliding with the unique constraint.
    if client_request_id:
        existing = (
            db.query(Job)
            .filter(Job.employer_id == employer_id,
                    Job.client_request_id == client_request_id)
            .first()
        )
        if existing and (existing.moderation_status or "approved") != "rejected":
            return _idempotent_existing(existing, data)
        if existing:  # rejected: free the key, fall through to fresh create
            released = db.execute(
                update(Job)
                .where(Job.id == existing.id,
                       Job.moderation_status == "rejected")
                .values(client_request_id=None))
            db.commit()
            if not released.rowcount:
                # Resubmitted meanwhile: it is a live job again, so
                # this retry is the idempotent return, not a new post.
                fresh = db.get(Job, existing.id, populate_existing=True)
                if fresh is not None:
                    return _idempotent_existing(fresh, data)

    # Double-click / retry safety: an identical job posted by the same
    # employer within 15 seconds is treated as the same job, not a copy.
    # Rejected jobs are excluded so a repost after rejection is fresh.
    candidates = (
        db.query(Job)
        .filter(
            Job.employer_id == employer_id,
            Job.is_active == True,  # noqa: E712 — a closed job must not swallow a repost
            not_rejected,
            Job.title == data.title,
            Job.description == data.description,
            Job.city == data.city,
            Job.created_at >= datetime.utcnow() - timedelta(seconds=15),
        )
        .order_by(Job.created_at.desc())
        .limit(10)
        .all()
    )
    for recent in candidates:
        # Dedupe ONLY when every field is identical; a same-title job with
        # different pay/category/skills/etc. is a genuinely different post.
        if ((recent.category or "General") == (data.category or "General")
                and (recent.address or "") == (data.address or "")
                and (recent.pay or "") == (data.pay or "")
                and (recent.job_type or "Part-time") == (data.job_type or "Part-time")
                and (recent.required_skills.split(",") if isinstance(recent.required_skills, str)
                     else list(recent.required_skills or [])) == list(data.required_skills or [])
                and normalize_shift(recent.shift) == (data.shift or "")
                and recent.deadline == data.deadline):
            return _enrich(recent)

    # New jobs wait for admin approval before students can see them.
    j = Job(employer_id=employer_id, client_request_id=client_request_id,
            moderation_status="pending", rejection_reason="", **payload)
    db.add(j)
    try:
        db.commit()
    except IntegrityError:
        # Lost a race with the same client_request_id: return the winner
        # unless it was rejected, in which case release its key and retry
        # the create once so the employer gets a fresh pending job.
        db.rollback()
        if client_request_id:
            existing = (
                db.query(Job)
                .filter(Job.employer_id == employer_id,
                        Job.client_request_id == client_request_id)
                .first()
            )
            if existing and (existing.moderation_status or "approved") != "rejected":
                return _idempotent_existing(existing, data)
            if existing:
                released = db.execute(
                    update(Job)
                    .where(Job.id == existing.id,
                           Job.moderation_status == "rejected")
                    .values(client_request_id=None))
                db.commit()
                if not released.rowcount:
                    fresh = db.get(Job, existing.id,
                                   populate_existing=True)
                    if fresh is not None:
                        return _idempotent_existing(fresh, data)
                    raise HTTPException(409, "This job was already posted")
                j = Job(employer_id=employer_id, client_request_id=client_request_id,
                        moderation_status="pending", rejection_reason="", **payload)
                db.add(j)
                db.commit()
                db.refresh(j)
                return _enrich(j)
        raise HTTPException(409, "This job was already posted")
    db.refresh(j)
    return _enrich(j)


@router.post("/{job_id}/resubmit", response_model=JobOut,
             dependencies=[Depends(rate_limit("job-resubmit", 5, per_user=True))])
def resubmit_job(job_id: int, user: User = Depends(require_role("employer")),
                 db: Session = Depends(get_db)):
    """Send a rejected job back to the admin queue (M5)."""
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Job not found or unauthorized")
    if not user.is_verified:
        raise HTTPException(
            403, "Please verify your email before posting a job. "
                 "Check your inbox for the verification link, or resend it from your dashboard.")
    if (j.moderation_status or "approved") != "rejected":
        raise HTTPException(
            400, f"Only a rejected job can be resubmitted "
                 f"(this job is {j.moderation_status or 'approved'})")
    if is_expired(j):
        raise HTTPException(
            422, "This job's application deadline has passed — edit the "
                 "deadline (or clear it) before resubmitting")
    # Revalidate stored fields (legacy rows may predate current rules);
    # employer fixes them via Edit, then resubmits.
    from ..schemas import _category_checked, _job_type_checked, _pay_checked
    try:
        title = validate_title(j.title or "")
        if not (j.description or "").strip():
            raise ValueError("Description is required")
        category = _category_checked(j.category)
        job_type = _job_type_checked(j.job_type)
        pay = _pay_checked(j.pay)
        address = validate_address(j.address or "")
    except ValueError as e:
        raise HTTPException(422, f"Please edit this job before resubmitting: {e}")
    city = j.city or ""
    db.close()  # M4: release connection during AI city check
    try:
        city = validate_city(city)
    except ValueError as e:
        raise HTTPException(422, f"Please edit this job before resubmitting: {e}")
    _fresh_employer_or_403(db, user.id)
    claimed = db.execute(
        update(Job)
        .where(Job.id == job_id, Job.employer_id == user.id,
               Job.moderation_status == "rejected")
        # Keep is_active as-is: resubmitting must not reopen a job the
        # employer had closed.
        .values(moderation_status="pending", rejection_reason="",
                moderation_version=func.coalesce(
                    Job.moderation_version, 0) + 1,
                title=title, category=category, job_type=job_type,
                pay=pay, address=address, city=city,
                shift=normalize_shift(j.shift))
    )
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(Job, job_id)
        if not fresh:
            raise HTTPException(404, "Job not found or unauthorized")
        raise HTTPException(
            400, f"Only a rejected job can be resubmitted "
                 f"(this job is {fresh.moderation_status or 'approved'})")
    # A rejected job should have no live interviews; clear any legacy
    # stranded one (with student notification) before it re-enters
    # the pending queue.
    clear_interviews_for_job(
        db, j, "The job was sent back for admin approval.", actor=user)
    db.add(Notification(
        user_id=user.id, type="job", title="Job resubmitted",
        content=f"Your job '{title}' was resubmitted and is waiting "
                f"for admin approval."))
    db.commit()
    j = db.get(Job, job_id)
    return _enrich(j)


@router.patch("/{job_id}", response_model=JobOut,
              dependencies=[Depends(rate_limit("job-edit", 30, per_user=True))])
def edit_job(job_id: int, data: JobUpdate,
             user: User = Depends(require_role("employer")),
             db: Session = Depends(get_db)):
    """Employer edits their own job. Same validation as create; any edit
    (approved, pending or rejected) returns the job to pending for admin
    re-approval and clears the rejection reason."""
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Job not found or unauthorized")
    if not user.is_verified:  # before the AI city check
        raise HTTPException(
            403, "Please verify your email before posting a job. "
                 "Check your inbox for the verification link, or resend it from your dashboard.")
    changes = data.model_dump(exclude_unset=True)
    changes.pop("client_request_id", None)
    # None means "not provided" for optional fields — EXCEPT deadline,
    # where an explicit null clears it. Explicit empty strings for
    # address/pay/shift are real edits and stay.
    changes = {k: v for k, v in changes.items()
               if v is not None or k == "deadline"}
    if not changes:
        raise HTTPException(400, "No changes provided")
    if "deadline" in changes:
        _validate_deadline(changes["deadline"])
    employer_id = user.id
    old_city = (j.city or "").strip()
    if "city" in changes and changes["city"].strip().lower() != old_city.lower():
        db.close()  # M4 + sync def = threadpool for the AI city check
        try:
            changes["city"] = validate_city(changes["city"])
        except ValueError as e:
            raise HTTPException(422, str(e))
    elif "city" in changes:
        changes["city"] = old_city  # unchanged legacy city doesn't block edits
    _fresh_employer_or_403(db, employer_id)
    # Lock the row so an admin approve/reject can't race the edit into a
    # stale moderation state.
    j = (db.query(Job).filter(Job.id == job_id, Job.employer_id == employer_id)
         .with_for_update().populate_existing().first())
    if not j:
        db.rollback()
        raise HTTPException(404, "Job not found or unauthorized")
    for field, value in changes.items():
        setattr(j, field, value)
    j.moderation_status = "pending"
    j.rejection_reason = ""
    # New content version: an admin who reviewed the previous version
    # gets a 409 on approve/reject instead of publishing this edit
    # sight-unseen (see admin._claim_moderation).
    j.moderation_version = (j.moderation_version or 0) + 1
    # Edit -> pending strands scheduled interviews (job invisible
    # until re-approved): clear them and tell the students now,
    # rather than leaving a phantom interview on their dashboard.
    clear_interviews_for_job(
        db, j, "The employer updated the job and it is waiting for "
               "admin approval again.", actor=user)
    db.add(Notification(
        user_id=employer_id, type="job", title="Job updated",
        content=f"Your job '{j.title}' was updated and is waiting for "
                f"admin approval before students can see it."))
    db.commit()
    db.refresh(j)
    return _enrich(j)


@router.delete("/{job_id}",
               dependencies=[Depends(rate_limit("job-delete", 30,
                                                per_user=True))])
def delete_job(job_id: int, user: User = Depends(require_role("employer")),
               db: Session = Depends(get_db)):
    j = (db.query(Job).filter(Job.id == job_id)
         .with_for_update().populate_existing().first())
    if not j or j.employer_id != user.id:
        db.rollback()
        raise HTTPException(404, "Not found")
    applicants = (db.query(Application)
                  .filter(Application.job_id == j.id,
                          Application.status != "withdrawn").all())
    applicant_count = (_applicant_count_query(db)
                       .filter(Application.job_id == j.id)
                       .with_entities(func.count(Application.id))
                       .scalar() or 0)
    # M8: audit-style record (visible in admin audit list) before delete.
    db.add(AdminAuditLog(
        admin_id=user.id, action="job_deleted_by_employer",
        target_type="job", target_id=j.id,
        details=f"Employer deleted job '{j.title}' "
                f"({applicant_count} applicant(s))"))
    # Tell applicants BEFORE the cascade deletes their applications.
    # application_id stays NULL so the notification itself survives
    # the cascade (a linked one would be deleted with the
    # application); the job title in the text is the history record.
    applicant_ids = set()
    for app in applicants:
        applicant_ids.add(app.student_id)
        interview_note = (" Your scheduled interview for it is "
                          "cancelled." if getattr(app, "interview_at", None)
                          else "")
        db.add(Notification(
            user_id=app.student_id, application_id=None,
            type="job_removed", title="Job removed",
            content=(f"The job '{j.title}' you applied for was removed "
                     f"by the employer, so your application is closed."
                     f"{interview_note}")))
    # Tell students who saved it (applicants already told above).
    saver_ids = {r[0] for r in db.query(SavedJob.user_id)
                 .filter(SavedJob.job_id == j.id).all()} - {user.id} - applicant_ids
    for saver_id in saver_ids:
        db.add(Notification(
            user_id=saver_id, application_id=None, type="job_removed",
            title="Saved job removed",
            content=f"Your saved job '{j.title}' was removed by the "
                    f"employer."))
    # Saved rows + view rows first (explicit, FK-safe on Postgres;
    # job_views has no ORM relationship to cascade through).
    db.query(SavedJob).filter(
        SavedJob.job_id == j.id).delete(synchronize_session=False)
    db.query(JobView).filter(
        JobView.job_id == j.id).delete(synchronize_session=False)
    db.delete(j)
    db.commit()
    return {"ok": True}
