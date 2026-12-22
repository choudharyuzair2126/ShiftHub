import os

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from sqlalchemy.orm import Session

from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import Application, Job, Notification, User
from ..cities import validate_city
from ..ratelimit import rate_limit
from ..schemas import UserOut, UserUpdate
from ..serializers import user_out
from ..services.ai_service import parse_resume_text
from ..services.cloudinary_service import delete_resume, fetch_resume_bytes, upload_resume as cloudinary_upload_resume
from ..services.matching_service import match_score
from ..services.resume_service import extract_text_from_file
from ..uploads import read_capped, sniff_kind

router = APIRouter(prefix="/api/users", tags=["users"])
settings = get_settings()


@router.get("/me", response_model=UserOut)
def me(u: User = Depends(get_current_user)):
    return user_out(u)


@router.get("/me/resume-file")
def my_resume_file(u: User = Depends(get_current_user)):
    """The signed-in user's own resume, streamed after auth — the storage
    link itself is never exposed."""
    if not u.resume_path:
        raise HTTPException(404, "No resume uploaded")
    try:
        data, ext = fetch_resume_bytes(u.resume_path)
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


@router.patch("/me", response_model=UserOut,
              dependencies=[Depends(rate_limit("profile-update", 30, per_user=True))])
def update(data: UserUpdate, u: User = Depends(get_current_user), db: Session = Depends(get_db)):
    changes = data.model_dump(exclude_none=True)
    if "city" in changes and not str(changes["city"] or "").strip():
        raise HTTPException(422, "City is required and cannot be cleared")
    if changes.get("city") and str(changes["city"]).strip():
        try:
            changes["city"] = validate_city(str(changes["city"]))
        except ValueError as e:
            raise HTTPException(422, str(e))
    # H1: the verified badge belongs to the identity the admin approved.
    # Renaming yourself/your company after verification drops the badge
    # (re-verification required); pending requests are unaffected because
    # the admin reviews the organization stored on the request.
    identity_changed = (
        ("full_name" in changes and changes["full_name"].strip() != (u.full_name or "").strip())
        or ("company_name" in changes
            and (changes["company_name"] or "").strip() != (u.company_name or "").strip())
    )
    # Match score depends on these fields only; recomputing every
    # application's score on e.g. a phone-number edit is wasted work.
    match_relevant_changed = any(
        field in changes and changes[field] != getattr(u, field, None)
        for field in ("skills", "city", "education", "experience")
    )
    for k, v in changes.items():
        setattr(u, k, v)
    if identity_changed and getattr(u, "verification_status", "unverified") == "verified":
        u.verification_status = "unverified"
        db.add(Notification(
            user_id=u.id, type="verification",
            title="Verification removed",
            content="Your name/company name changed after verification, so your "
                    "verified badge was removed. Please submit verification again.",
        ))

    if u.role == "student" and match_relevant_changed:
        for app in db.query(Application).filter(Application.student_id == u.id).all():
            job = db.get(Job, app.job_id)
            if job:
                app.match_score = match_score(u, job)
                db.add(app)

    db.commit()
    db.refresh(u)
    return user_out(u)


@router.post("/me/resume", response_model=UserOut,
             dependencies=[Depends(rate_limit("resume-upload", 10, per_user=True))])
async def upload_resume_endpoint(
    file: UploadFile = File(...),
    u: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    ext = os.path.splitext(file.filename or "")[1].lower()
    if ext == ".doc":
        raise HTTPException(
            400,
            "Old .doc files are not supported. Please upload your resume as PDF or DOCX.",
        )
    if ext not in (".pdf", ".docx"):
        raise HTTPException(400, "Only PDF or DOCX resumes are allowed")

    file_bytes = await read_capped(
        file, settings.MAX_UPLOAD_MB * 1024 * 1024, "Resume"
    )
    kind = await run_in_threadpool(sniff_kind, file_bytes)
    if kind != ext.lstrip("."):
        raise HTTPException(400, "This file does not look like a real PDF/DOCX resume")

    try:
        # Blocking network/CPU work off the event loop.
        stored = await run_in_threadpool(cloudinary_upload_resume, file_bytes, u.id, ext)
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    if not stored:
        raise HTTPException(500, "Upload failed — please try again")

    old_resume = u.resume_path
    u.resume_path = stored

    if u.role == "student":
        def _extract_and_parse():
            text = extract_text_from_file(file_bytes, file.filename)
            return parse_resume_text(text) if text else {}
        extracted = await run_in_threadpool(_extract_and_parse)
        if extracted and extracted.get("city"):
            # Full AI-backed check off the event loop; invalid extracted
            # city is dropped rather than written.
            try:
                extracted["city"] = await run_in_threadpool(
                    validate_city, str(extracted["city"]))
            except ValueError:
                extracted.pop("city", None)
        if extracted:
            old_full_name = u.full_name
            for field in ("full_name", "phone", "city", "education",
                          "experience", "bio", "skills"):
                if extracted.get(field):
                    setattr(u, field, extracted[field])
            # Same H1 rule via the resume auto-fill path.
            if (u.full_name or "").strip() != (old_full_name or "").strip() \
                    and getattr(u, "verification_status", "unverified") == "verified":
                u.verification_status = "unverified"
                db.add(Notification(
                    user_id=u.id, type="verification",
                    title="Verification removed",
                    content="Your name changed after verification, so your verified "
                            "badge was removed. Please submit verification again.",
                ))
            for app in db.query(Application).filter(Application.student_id == u.id).all():
                job = db.get(Job, app.job_id)
                if job:
                    app.match_score = match_score(u, job)
                    db.add(app)

    db.commit()
    db.refresh(u)
    if old_resume and old_resume != stored:
        await run_in_threadpool(delete_resume, old_resume)
    return user_out(u)
