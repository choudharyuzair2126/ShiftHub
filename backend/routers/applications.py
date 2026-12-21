from typing import List

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import get_current_user, require_role
from ..models import Application, Job, Notification, User
from ..schemas import ApplicationCreate, ApplicationOut
from ..services.cloudinary_service import resume_signed_url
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
        out.student_resume_path = resume_signed_url(student.resume_path or "")
        out.student_verification_status = getattr(student, "verification_status", "unverified")

    if job and student:
        out.match_score = match_score(student, job)

    return out


@router.post("/job/{job_id}", response_model=ApplicationOut)
def apply(job_id: int, data: ApplicationCreate,
          user: User = Depends(require_role("student")),
          db: Session = Depends(get_db)):
    if not user.is_verified:
        raise HTTPException(403, "Please verify your email before applying to jobs")

    j = db.get(Job, job_id)
    if not j or not j.is_active or (j.employer and j.employer.is_suspended):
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
        raise HTTPException(403, "Not allowed")
    if status not in ALLOWED_TRANSITIONS:
        raise HTTPException(400, "Invalid status")
    if status == a.status:
        return {"ok": True}  # no-op: no duplicate notification
    if status not in ALLOWED_TRANSITIONS.get(a.status, set()):
        raise HTTPException(
            400, f"Cannot change application status from {a.status} to {status}"
        )

    a.status = status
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

    apps = db.query(Application).filter(Application.job_id == job_id).all()
    if not apps:
        raise HTTPException(400, "No applications to shortlist")

    # Recompute fresh scores; rejected/hired are never resurrected or demoted.
    eligible = []
    for a in apps:
        student = db.get(User, a.student_id)
        if student:
            a.match_score = match_score(student, j)
        if a.status in ("pending", "shortlisted"):
            eligible.append(a)
    eligible.sort(key=lambda a: a.match_score, reverse=True)

    top_ids = {a.id for a in eligible[:10]}
    newly_shortlisted = []
    for a in eligible:
        if a.id in top_ids:
            if a.status != "shortlisted":
                a.status = "shortlisted"
                newly_shortlisted.append(a)
        elif a.status == "shortlisted":
            a.status = "pending"

    for a in newly_shortlisted:
        db.add(Notification(
            user_id=a.student_id,
            application_id=a.id,
            type="status",
            title="Application Update",
            content=f"Your application for '{j.title}' is now SHORTLISTED.",
        ))
    db.commit()
    return {"ok": True, "message": f"Successfully shortlisted top {len(top_ids)} applicants."}


@router.get("/{app_id}", response_model=ApplicationOut)
def get_app(app_id: int, user: User = Depends(get_current_user),
            db: Session = Depends(get_db)):
    a = db.get(Application, app_id)
    if not a:
        raise HTTPException(404, "Not found")
    j = db.get(Job, a.job_id)
    if user.id != a.student_id and (not j or user.id != j.employer_id):
        raise HTTPException(403, "Not authorized")
    return _enrich(a, db)
