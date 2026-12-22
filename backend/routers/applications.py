from typing import List

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user, require_role
from ..models import Application, Job, Notification, User
from ..ratelimit import rate_limit
from ..schemas import ApplicationCreate, ApplicationOut
from fastapi.responses import Response

from ..services.cloudinary_service import fetch_resume_bytes
from ..services.matching_service import match_score

router = APIRouter(prefix="/api/applications", tags=["applications"])

ALLOWED_TRANSITIONS = {
    "pending": {"shortlisted", "rejected"},
    "shortlisted": {"hired", "rejected"},
    "hired": set(),
    "rejected": set(),
}


def _enrich(a: Application, db: Session) -> ApplicationOut:
    """Compute response fields only — never writes/commits in a GET."""
    out = ApplicationOut.model_validate(a)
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
        out.student_verification_status = getattr(student, "verification_status", "unverified")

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
    if (not j or not j.is_active or (j.employer and j.employer.is_suspended)
            or (j.moderation_status or "approved") != "approved"):
        db.rollback()
        raise HTTPException(404, "Job not available")

    exists = (
        db.query(Application)
        .filter(Application.job_id == job_id, Application.student_id == user.id)
        .first()
    )
    if exists:
        raise HTTPException(400, "Already applied")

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
        if (j.moderation_status or "approved") != "approved" or not j.is_active:
            db.rollback()
            raise HTTPException(404, "Job not available")
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(400, "Already applied")
    db.refresh(a)

    db.add(Notification(
        user_id=j.employer_id,
        application_id=a.id,
        type="application",
        title="New Application",
        content=f"{user.full_name} applied for your job '{j.title}'.",
    ))
    db.commit()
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
    return [_enrich(a, db) for a in rows]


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
    rows = (
        db.query(Application)
        .filter(Application.job_id == job_id)
        .order_by(Application.match_score.desc())
        .offset(offset)
        .limit(limit)
        .all()
    )
    return [_enrich(a, db) for a in rows]


@router.patch("/{app_id}/status")
def update_status(app_id: int, status: str,
                  user: User = Depends(require_role("employer")),
                  db: Session = Depends(get_db)):
    a = db.get(Application, app_id)
    if not a:
        raise HTTPException(404, "Not found")
    j = db.get(Job, a.job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Not found")  # no existence oracle
    if (j.moderation_status or "approved") == "rejected":
        raise HTTPException(
            400, "This job was rejected by admin, so its applications "
                 "can no longer be updated")
    if status not in ALLOWED_TRANSITIONS:
        raise HTTPException(400, "Invalid status")
    if status == a.status:
        return {"ok": True}  # no-op: no duplicate notification
    if status not in ALLOWED_TRANSITIONS.get(a.status, set()):
        raise HTTPException(
            400, f"Cannot change application status from {a.status} to {status}"
        )

    # Conditional claim: a parallel transition wins, this one 400s instead
    # of overwriting + double-notifying.
    claimed = db.execute(
        update(Application)
        .where(Application.id == a.id, Application.status == a.status)
        .values(status=status)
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
    db.commit()
    return {"ok": True}


@router.post("/job/{job_id}/auto-shortlist")
def auto_shortlist(job_id: int, user: User = Depends(require_role("employer")),
                   db: Session = Depends(get_db)):
    j = db.get(Job, job_id)
    if not j or j.employer_id != user.id:
        raise HTTPException(404, "Job not found or unauthorized")
    if (j.moderation_status or "approved") == "rejected":
        raise HTTPException(
            400, "This job was rejected by admin, so applicants "
                 "can no longer be shortlisted")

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
        raise HTTPException(400, "No applications to shortlist")

    # Recompute fresh scores; rejected/hired are never resurrected or demoted.
    # Scores are written with targeted UPDATEs (not ORM attribute writes) so
    # a concurrent status change (e.g. reject) is never overwritten by our
    # stale in-session copy.
    eligible = []
    for a in apps:
        student = db.get(User, a.student_id)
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

    for app_id, student_id in newly_shortlisted:
        db.add(Notification(
            user_id=student_id,
            application_id=app_id,
            type="status",
            title="Application Update",
            content=f"Your application for '{j.title}' is now SHORTLISTED.",
        ))
    db.commit()
    return {"ok": True, "shortlisted": len(newly_shortlisted),
            "message": f"Successfully shortlisted {len(newly_shortlisted)} new applicants."}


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
    return _enrich(a, db)


@router.get("/{application_id}/resume")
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
    job = db.get(Job, a.job_id)
    job_rejected = job is not None and (job.moderation_status or "approved") == "rejected"
    allowed = (
        user.role == "admin"
        or a.student_id == user.id
        or (user.role == "employer" and job is not None
            and job.employer_id == user.id and not job_rejected)
    )
    if not allowed:
        # 404, not 403: do not confirm the application/resume exists.
        raise HTTPException(404, "Not found")
    student = db.get(User, a.student_id)
    if not student or not student.resume_path:
        raise HTTPException(404, "No resume uploaded")
    try:
        data, ext = fetch_resume_bytes(student.resume_path)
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
        },
    )
