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
        if not job_approved(j) or j.is_active is False:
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
    return [_enrich(a, db) for a in rows]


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
            and job.employer_id == user.id and not student_suspended)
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
