import math
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..cities import validate_city
from ..database import get_db
from ..deps import get_current_user, optional_current_user, require_role
from ..models import Application, Job, Notification, User
from ..ratelimit import rate_limit
from ..schemas import JobCreate, JobDraftRequest, JobDraftResponse, JobOut
from ..services.ai_service import evaluate_match, generate_job_draft
from ..services.matching_service import match_score, rank_jobs

router = APIRouter(prefix="/api/jobs", tags=["jobs"])


def _enrich(j: Job) -> JobOut:
    out = JobOut.model_validate(j)
    out.employer_name = j.employer.full_name if j.employer else None
    out.company_name = j.employer.company_name if j.employer else None
    out.employer_verification_status = (
        j.employer.verification_status if j.employer else "unverified"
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
               Job.moderation_status.is_(None))


def _visible_jobs(db: Session):
    """Published jobs: active, admin-approved, employer not suspended.
    Pending/rejected jobs are visible only to their employer and admins."""
    return (
        db.query(Job)
        .join(User, Job.employer_id == User.id)
        .filter(Job.is_active == True, User.is_suspended == False,  # noqa: E712
                published_condition())
    )


@router.get("/public-stats",
            dependencies=[Depends(rate_limit("public-stats", 120))])
def public_stats(db: Session = Depends(get_db)):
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
        .filter(Job.is_active == True, User.is_suspended == False,  # noqa: E712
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


@router.get("", response_model=List[JobOut])
def list_jobs(
    city: Optional[str] = None,
    category: Optional[str] = None,
    q: Optional[str] = None,
    limit: int = Query(50, ge=1, le=100),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
):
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

    applied_job_ids = [
        row[0]
        for row in db.query(Application.job_id)
        .filter(Application.student_id == user.id)
        .all()
    ]
    jobs = _visible_jobs(db).filter(Job.id.notin_(applied_job_ids)).all()
    if not jobs:
        return []

    top_candidates = rank_jobs(user, jobs)[:12]
    final_results = []
    for item in top_candidates:
        job = item["job"]
        final_score = item["score"]
        reason = "Matches your skills, education, and location."
        ai_result = evaluate_match(user, job)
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
            job_data = _enrich(job).model_dump()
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
def create_job_draft(data: JobDraftRequest, user: User = Depends(require_role("employer"))):
    city = data.city or user.city or ""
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
    was_active = bool(j.is_active)
    result = db.execute(
        update(Job)
        .where(Job.id == job_id, Job.employer_id == user.id,
               Job.is_active == was_active)
        .values(is_active=not was_active)
    )
    if result.rowcount == 0:
        db.rollback()
        db.refresh(j)
        return {"ok": True, "is_active": j.is_active}
    db.commit()
    return {"ok": True, "is_active": not was_active}


@router.get("/{job_id}")
def get_job(job_id: int, viewer: Optional[User] = Depends(optional_current_user),
            db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j:
        raise HTTPException(404, "Job not found")
    is_owner = viewer is not None and viewer.id == j.employer_id
    is_admin = viewer is not None and viewer.role == "admin"
    employer_suspended = bool(j.employer and j.employer.is_suspended)
    unpublished = (j.moderation_status or "approved") != "approved"
    if (not j.is_active or employer_suspended or unpublished) and not (is_owner or is_admin):
        raise HTTPException(404, "Job not found")
    return _enrich(j)


@router.get("/{job_id}/match")
def job_match(job_id: int, user: User = Depends(require_role("student")),
              db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if (not j or not j.is_active or (j.employer and j.employer.is_suspended)
            or (j.moderation_status or "approved") != "approved"):
        raise HTTPException(404, "Job not found")
    return {"score": match_score(user, j)}


@router.post("", response_model=JobOut,
             dependencies=[Depends(rate_limit("job-create", 30, per_user=True))])
def create_job(data: JobCreate, user: User = Depends(require_role("employer")),
               db: Session = Depends(get_db)):
    try:
        data.city = validate_city(data.city)
    except ValueError as e:
        raise HTTPException(422, str(e))
    if not user.is_verified:
        raise HTTPException(
            403,
            "Please verify your email before posting a job. "
            "Check your inbox for the verification link, or resend it from your dashboard.",
        )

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
            .filter(Job.employer_id == user.id,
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
    recent = (
        db.query(Job)
        .filter(
            Job.employer_id == user.id,
            Job.is_active == True,  # noqa: E712 — a closed job must not swallow a repost
            not_rejected,
            Job.title == data.title,
            Job.description == data.description,
            Job.city == data.city,
            Job.created_at >= datetime.utcnow() - timedelta(seconds=15),
        )
        .order_by(Job.created_at.desc())
        .first()
    )
    if recent:
        return _enrich(recent)

    # New jobs wait for admin approval before students can see them.
    j = Job(employer_id=user.id, client_request_id=client_request_id,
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
                .filter(Job.employer_id == user.id,
                        Job.client_request_id == client_request_id)
                .first()
            )
            if existing and (existing.moderation_status or "approved") != "rejected":
                return _enrich(existing)
            if existing:
                db.execute(update(Job).where(Job.id == existing.id)
                           .values(client_request_id=None))
                db.commit()
                j = Job(employer_id=user.id, client_request_id=client_request_id,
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
    claimed = db.execute(
        update(Job)
        .where(Job.id == job_id, Job.employer_id == user.id,
               Job.moderation_status == "rejected")
        # Keep is_active as-is: resubmitting must not reopen a job the
        # employer had closed.
        .values(moderation_status="pending", rejection_reason="")
    )
    if claimed.rowcount == 0:
        db.rollback()
        db.refresh(j)
        raise HTTPException(
            400, f"Only a rejected job can be resubmitted "
                 f"(this job is {j.moderation_status or 'approved'})")
    db.add(Notification(
        user_id=user.id, type="job", title="Job resubmitted",
        content=f"Your job '{j.title}' was resubmitted and is waiting "
                f"for admin approval."))
    db.commit()
    db.refresh(j)
    return _enrich(j)


@router.delete("/{job_id}")
def delete_job(job_id: int, user: User = Depends(require_role("employer")),
               db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")
    db.delete(j)
    db.commit()
    return {"ok": True}
