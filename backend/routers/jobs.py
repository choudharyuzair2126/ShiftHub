import math
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..cities import validate_address, validate_city, validate_title
from ..database import get_db
from ..deps import get_current_user, optional_current_user, require_role
from ..models import AdminAuditLog, Application, Job, Notification, User
from ..ratelimit import rate_limit
from ..schemas import JobCreate, JobDraftRequest, JobDraftResponse, JobOut, JobUpdate
from ..services.ai_service import evaluate_match, generate_job_draft
from ..services.matching_service import match_score, rank_jobs

router = APIRouter(prefix="/api/jobs", tags=["jobs"])


def _enrich(j: Job) -> JobOut:
    out = JobOut.model_validate(j)
    out.employer_name = j.employer.full_name if j.employer else None
    out.company_name = j.employer.company_name if j.employer else None
    out.employer_verification_status = (
        (j.employer.verification_status or "unverified") if j.employer else "unverified"
    )
    return out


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
    return (
        db.query(Job)
        .join(User, Job.employer_id == User.id)
        .filter(or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
                or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
                published_condition())
    )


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
    live_jobs = (
        db.query(func.count(Job.id))
        .join(User, Job.employer_id == User.id)
        .filter(or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
                or_(User.is_suspended == False, User.is_suspended.is_(None)),  # noqa: E712
                published_condition())
        .scalar() or 0
    )
    return {
        "students": count(User, User.role == "student",
                          User.is_suspended == False, User.is_verified == True),  # noqa: E712
        "employers": count(User, User.role == "employer",
                           User.is_suspended == False, User.is_verified == True),  # noqa: E712
        "active_jobs": live_jobs,
    }


@router.get("", response_model=List[JobOut],
            dependencies=[Depends(rate_limit("public-jobs", 180))])
def list_jobs(
    city: Optional[str] = None,
    category: Optional[str] = None,
    q: Optional[str] = None,
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
    _viewer: Optional[User] = Depends(optional_current_user),
):
    # Guests see public jobs as before; a suspended token is limited to
    # the allowlist in deps and gets 403 here.
    query = _visible_jobs(db)
    if city:
        query = query.filter(Job.city.ilike(_like(city), escape="\\"))
    if category:
        query = query.filter(Job.category == category)
    if q:
        query = query.filter(Job.title.ilike(_like(q), escape="\\"))
    rows = query.order_by(Job.created_at.desc()).offset(offset).limit(limit).all()
    return [_enrich(j) for j in rows]


@router.get("/recommended",
            dependencies=[Depends(rate_limit("recommended", 30, per_user=True))])
def recommended(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.role != "student":
        return []

    from types import SimpleNamespace

    applied_job_ids = [
        row[0]
        for row in db.query(Application.job_id)
        .filter(Application.student_id == user.id)
        .all()
    ]
    jobs = _visible_jobs(db).filter(Job.id.notin_(applied_job_ids)).all()
    if not jobs:
        return []

    # M4: extract plain data and release the DB session/connection BEFORE
    # the (slow, network) AI evaluations.
    student = SimpleNamespace(
        skills=list(user.skills) if isinstance(user.skills, list) else user.skills,
        city=user.city, experience=user.experience, education=user.education,
        bio=user.bio, role=user.role)
    plain_jobs = []
    for j in jobs:
        emp = j.employer
        plain = SimpleNamespace(
            id=j.id, title=j.title, description=j.description,
            category=j.category, city=j.city, address=j.address, pay=j.pay,
            job_type=j.job_type,
            required_skills=list(j.required_skills) if isinstance(j.required_skills, list) else j.required_skills,
            shift=j.shift, is_active=True if j.is_active is None else j.is_active,
            moderation_status=j.moderation_status or "approved",
            rejection_reason=j.rejection_reason or "",
            created_at=j.created_at, employer_id=j.employer_id)
        plain._out = {
            "id": j.id, "title": j.title or "", "description": j.description or "",
            "category": j.category or "", "city": j.city or "",
            "address": j.address or "", "pay": j.pay or "",
            "job_type": j.job_type or "",
            "required_skills": plain.required_skills or [],  # JobOut splits legacy strings
            "shift": j.shift or "", "is_active": plain.is_active,
            "moderation_status": plain.moderation_status,
            "rejection_reason": plain.rejection_reason,
            "created_at": j.created_at, "employer_id": j.employer_id,
            "employer_name": emp.full_name if emp else None,
            "company_name": emp.company_name if emp else None,
            "employer_verification_status": emp.verification_status if emp else "unverified",
            "match_reason": None,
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


@router.get("/employer/mine", response_model=List[JobOut])
def my_jobs(
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    user: User = Depends(require_role("employer")),
    db: Session = Depends(get_db),
):
    rows = (
        db.query(Job)
        .filter(Job.employer_id == user.id)
        .order_by(Job.created_at.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    return [_enrich(j) for j in rows]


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


@router.patch("/{job_id}/toggle")
def toggle_job_status(job_id: int, user: User = Depends(require_role("employer")),
                      db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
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
    db.commit()
    return {"ok": True, "is_active": not was_active}


@router.get("/{job_id}", dependencies=[Depends(rate_limit("public-job-detail", 180))])
def get_job(job_id: int, viewer: Optional[User] = Depends(optional_current_user),
            db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j:
        raise HTTPException(404, "Job not found")
    is_owner = viewer is not None and viewer.id == j.employer_id
    is_admin = viewer is not None and viewer.role == "admin"
    employer_suspended = bool(j.employer and j.employer.is_suspended)
    unpublished = (j.moderation_status or "approved") != "approved"
    inactive = j.is_active is False
    if (inactive or employer_suspended or unpublished) and not (is_owner or is_admin):
        raise HTTPException(404, "Job not found")
    return _enrich(j)


@router.get("/{job_id}/match", dependencies=[Depends(rate_limit("job-match", 120))])
def job_match(job_id: int, user: User = Depends(require_role("student")),
              db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if (not j or j.is_active is False or (j.employer and j.employer.is_suspended)
            or (j.moderation_status or "approved") != "approved"):
        raise HTTPException(404, "Job not found")
    return {"score": match_score(user, j)}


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
    employer_id = user.id
    db.close()  # M4: release connection during AI city check
    try:
        data.city = validate_city(data.city)
    except ValueError as e:
        raise HTTPException(422, str(e))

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
            return _enrich(existing)
        if existing:  # rejected: free the key, fall through to fresh create
            db.execute(update(Job).where(Job.id == existing.id)
                       .values(client_request_id=None))
            db.commit()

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
                and (recent.shift or "") == (data.shift or "")):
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
                return _enrich(existing)
            if existing:
                db.execute(update(Job).where(Job.id == existing.id)
                           .values(client_request_id=None))
                db.commit()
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
    claimed = db.execute(
        update(Job)
        .where(Job.id == job_id, Job.employer_id == user.id,
               Job.moderation_status == "rejected")
        # Keep is_active as-is: resubmitting must not reopen a job the
        # employer had closed.
        .values(moderation_status="pending", rejection_reason="",
                title=title, category=category, job_type=job_type,
                pay=pay, address=address, city=city)
    )
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(Job, job_id)
        if not fresh:
            raise HTTPException(404, "Job not found or unauthorized")
        raise HTTPException(
            400, f"Only a rejected job can be resubmitted "
                 f"(this job is {fresh.moderation_status or 'approved'})")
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
    # None means "not provided" for optional fields; explicit empty
    # strings for address/pay/shift are real edits and stay.
    changes = {k: v for k, v in changes.items() if v is not None}
    if not changes:
        raise HTTPException(400, "No changes provided")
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
    # Lock the row so an admin approve/reject can't race the edit into a
    # stale moderation state.
    j = (db.query(Job).filter(Job.id == job_id, Job.employer_id == employer_id)
         .with_for_update().first())
    if not j:
        db.rollback()
        raise HTTPException(404, "Job not found or unauthorized")
    for field, value in changes.items():
        setattr(j, field, value)
    j.moderation_status = "pending"
    j.rejection_reason = ""
    db.add(Notification(
        user_id=employer_id, type="job", title="Job updated",
        content=f"Your job '{j.title}' was updated and is waiting for "
                f"admin approval before students can see it."))
    db.commit()
    db.refresh(j)
    return _enrich(j)


@router.delete("/{job_id}")
def delete_job(job_id: int, user: User = Depends(require_role("employer")),
               db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    applicant_count = (db.query(func.count(Application.id))
                       .filter(Application.job_id == j.id).scalar() or 0)
    # M8: audit-style record (visible in admin audit list) before delete.
    db.add(AdminAuditLog(
        admin_id=user.id, action="job_deleted_by_employer",
        target_type="job", target_id=j.id,
        details=f"Employer deleted job '{j.title}' "
                f"({applicant_count} applicant(s))"))
    db.delete(j)
    db.commit()
    return {"ok": True}
