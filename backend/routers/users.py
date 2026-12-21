import os

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from sqlalchemy.orm import Session

from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import Application, Job, User
from ..schemas import UserOut, UserUpdate
from ..serializers import user_out
from ..services.ai_service import parse_resume_text
from ..services.cloudinary_service import delete_resume, upload_resume as cloudinary_upload_resume
from ..services.matching_service import match_score
from ..services.resume_service import extract_text_from_file
from ..uploads import read_capped, sniff_kind

router = APIRouter(prefix="/api/users", tags=["users"])
settings = get_settings()


@router.get("/me", response_model=UserOut)
def me(u: User = Depends(get_current_user)):
    return user_out(u)


@router.patch("/me", response_model=UserOut)
def update(data: UserUpdate, u: User = Depends(get_current_user), db: Session = Depends(get_db)):
    for k, v in data.model_dump(exclude_none=True).items():
        setattr(u, k, v)

    if u.role == "student":
        for app in db.query(Application).filter(Application.student_id == u.id).all():
            job = db.get(Job, app.job_id)
            if job:
                app.match_score = match_score(u, job)
                db.add(app)

    db.commit()
    db.refresh(u)
    return user_out(u)


@router.post("/me/resume", response_model=UserOut)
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
    kind = sniff_kind(file_bytes)
    if kind != ext.lstrip("."):
        raise HTTPException(400, "This file does not look like a real PDF/DOCX resume")

    try:
        stored = cloudinary_upload_resume(file_bytes, u.id, ext)
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    if not stored:
        raise HTTPException(500, "Upload failed — please try again")

    old_resume = u.resume_path
    u.resume_path = stored

    if u.role == "student":
        resume_text = extract_text_from_file(file_bytes, file.filename)
        if resume_text:
            extracted = parse_resume_text(resume_text)  # sanitized types/caps
            if extracted:
                for field in ("full_name", "phone", "city", "education",
                              "experience", "bio", "skills"):
                    if extracted.get(field):
                        setattr(u, field, extracted[field])
                for app in db.query(Application).filter(Application.student_id == u.id).all():
                    job = db.get(Job, app.job_id)
                    if job:
                        app.match_score = match_score(u, job)
                        db.add(app)

    db.commit()
    db.refresh(u)
    if old_resume and old_resume != stored:
        delete_resume(old_resume)
    return user_out(u)
