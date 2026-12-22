"""
Identity / business verification.

- Students: student ID card or enrollment proof (no CNIC required).
- Employers: 2-5 business photos required (shop front, inside, counter…),
  registration number and extra document optional (no CNIC required).
- Photos are compressed in the browser before upload and again here, so
  Cloudinary space stays small. Files are private: only the owner and
  admins can fetch them, through GET /api/verification/files/{id}.
- Submission is atomic: every file is read, sniffed and compressed BEFORE
  the request row exists; if storage fails part-way, stored files are
  deleted and no pending request is left behind.
"""
import os
from datetime import datetime, timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..cities import validate_address
from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..ratelimit import rate_limit
from ..models import Notification, User, VerificationFile, VerificationRequest
from ..schemas import VerificationRequestOut, VerificationStatusOut
from ..services import verification_storage as storage
from ..uploads import SNIFFED_CONTENT_TYPES, read_capped, sniff_kind

router = APIRouter(prefix="/api/verification", tags=["verification"])
settings = get_settings()

IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp")
DOC_EXTS = IMAGE_EXTS + (".pdf",)
MAX_PHOTO_BYTES = 10 * 1024 * 1024   # before compression (frontend compresses first)
MAX_DOC_BYTES = 5 * 1024 * 1024
MIN_BUSINESS_PHOTOS = 2
MAX_BUSINESS_PHOTOS = 5


def request_out(req: VerificationRequest, db: Session, enrich: bool = False) -> VerificationRequestOut:
    out = VerificationRequestOut.model_validate(req)
    out.files = req.files
    if enrich:
        user = db.get(User, req.user_id)
        if user:
            out.user_name = user.full_name
            out.user_email = user.email
            out.user_city = user.city
            out.user_phone = user.phone
    return out


def latest_request(user_id: int, db: Session) -> Optional[VerificationRequest]:
    return (
        db.query(VerificationRequest)
        .filter(VerificationRequest.user_id == user_id)
        .order_by(VerificationRequest.created_at.desc(), VerificationRequest.id.desc())
        .first()
    )


@router.get("/me", response_model=VerificationStatusOut)
def my_status(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    latest = latest_request(user.id, db)
    return VerificationStatusOut(
        verification_status=getattr(user, "verification_status", None) or "unverified",
        latest_request=request_out(latest, db) if latest else None,
    )


async def _prepare(file: UploadFile, allowed_exts, max_bytes: int, label: str) -> dict:
    """Read (chunked, capped), content-sniff and compress one file.
    Returns everything needed to store it later; raises before any DB row
    or stored file exists if the file is bad."""
    name = (file.filename or "").lower()
    ext = os.path.splitext(name)[1]
    if ext not in allowed_exts:
        raise HTTPException(400, f"{label}: only {', '.join(allowed_exts)} files are allowed")
    data = await read_capped(file, max_bytes, label)
    kind = await run_in_threadpool(sniff_kind, data)
    if ext == ".pdf":
        if kind != "pdf":
            raise HTTPException(400, f"{label}: this file is not a real PDF")
        return {"data": data, "filename": file.filename, "content_type": "application/pdf",
                "original_size": len(data)}
    # Image extensions must contain a real image (never trust client type).
    if kind != "image":
        raise HTTPException(400, f"{label}: this file is not a real image")
    try:
        compressed = await run_in_threadpool(storage.compress_image, data)
    except Exception:
        raise HTTPException(400, f"{label}: this image could not be read")
    return {"data": compressed, "filename": file.filename,
            "content_type": SNIFFED_CONTENT_TYPES["image"],
            "original_size": len(data)}


@router.post("/submit", response_model=VerificationRequestOut,
             dependencies=[Depends(rate_limit("verification-submit", 5, per_user=True))])
async def submit(
    organization: str = Form(..., max_length=200),
    business_type: str = Form("", max_length=60),
    address: str = Form("", max_length=300),
    registration_number: str = Form("", max_length=120),   # OPTIONAL for everyone
    document_type: str = Form("", max_length=60),
    note: str = Form("", max_length=2000),
    document: Optional[UploadFile] = File(None),
    business_photos: List[UploadFile] = File(default=[]),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if user.role not in ("student", "employer"):
        raise HTTPException(403, "Only students and employers can request verification")
    if not user.is_verified:
        raise HTTPException(403, "Please verify your email first, then request verification")
    if getattr(user, "verification_status", "unverified") == "verified":
        raise HTTPException(400, "Your account is already verified")
    pending = (
        db.query(VerificationRequest)
        .filter(VerificationRequest.user_id == user.id,
                VerificationRequest.status.in_(("pending", "uploading")))
        .first()
    )
    if pending:
        raise HTTPException(400, "Your verification request is already pending admin review")
    if not organization.strip():
        raise HTTPException(400, "University / business name is required")

    photos = [f for f in (business_photos or []) if f and f.filename]
    has_document = bool(document and document.filename)

    if user.role == "student":
        if photos:
            raise HTTPException(400, "Students cannot upload business photos")
        if document_type not in ("student_id", "enrollment_proof", "other"):
            raise HTTPException(400, "Choose a document type: student ID card or enrollment proof")
        if not has_document:
            raise HTTPException(400, "Please upload your student ID card or enrollment proof")
    else:  # employer
        if not business_type.strip():
            raise HTTPException(400, "Business type is required")
        if not address.strip():
            raise HTTPException(400, "Business address is required")
        try:
            address = validate_address(address)
        except ValueError as e:
            raise HTTPException(400, str(e))
        if len(photos) < MIN_BUSINESS_PHOTOS:
            raise HTTPException(400, f"Please upload at least {MIN_BUSINESS_PHOTOS} photos of your business (shop front, inside, counter/menu)")
        if len(photos) > MAX_BUSINESS_PHOTOS:
            raise HTTPException(400, f"Maximum {MAX_BUSINESS_PHOTOS} business photos allowed")

    # 1) Validate + compress EVERYTHING before creating anything.
    prepared = []
    if has_document:
        prepared.append(("document", await _prepare(document, DOC_EXTS, MAX_DOC_BYTES, "Document")))
    for f in photos:
        prepared.append(("business_photo",
                         await _prepare(f, IMAGE_EXTS, MAX_PHOTO_BYTES, f"Photo {f.filename}")))

    # 2) Create the request (partial unique index guards parallel submits).
    req = VerificationRequest(
        user_id=user.id,
        role=user.role,
        organization=organization.strip(),
        business_type=business_type.strip(),
        address=address.strip(),
        registration_number=(registration_number or "").strip(),
        document_type=document_type.strip(),
        note=(note or "").strip(),
        status="uploading",  # not admin-actionable until files are stored
    )
    db.add(req)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(400, "Your verification request is already pending admin review")
    db.refresh(req)

    # 3) Store files; on any failure delete stored files + the request so
    #    the user is never stuck in "pending" with an incomplete request.
    stored = []
    try:
        for kind, item in prepared:
            meta = await run_in_threadpool(
                storage.store_file,
                item["data"], item["filename"] or "file", item["content_type"],
                user.id, user.role, kind,
            )
            stored.append(meta)
            db.add(VerificationFile(
                request_id=req.id,
                kind=kind,
                provider=meta["provider"],
                storage_key=meta["storage_key"],
                resource_type=meta["resource_type"],
                original_name=item["filename"] or "",
                content_type=meta["content_type"],
                size_bytes=meta["size_bytes"],
                original_size_bytes=item["original_size"],
            ))
        # Flip to pending only now that every file exists; conditional so
        # a concurrent state change is never overwritten.
        flipped = db.execute(
            update(VerificationRequest)
            .where(VerificationRequest.id == req.id,
                   VerificationRequest.status == "uploading")
            .values(status="pending")
        )
        if flipped.rowcount == 0:
            raise RuntimeError("request state changed during upload")
        user.verification_status = "pending"
        # NOTE: company_name is only updated when an admin APPROVES, so an
        # unapproved name can't impersonate another business.
        for admin in db.query(User).filter(User.role == "admin").all():
            db.add(Notification(
                user_id=admin.id,
                type="verification",
                title="New verification request",
                content=f"{user.full_name} ({user.role}) submitted a verification request for '{req.organization}'.",
            ))
        db.commit()
    except Exception:
        db.rollback()
        for meta in stored:
            await run_in_threadpool(storage.delete_file, meta["provider"],
                                    meta["storage_key"], meta["resource_type"])
        db.query(VerificationFile).filter(VerificationFile.request_id == req.id).delete()
        db.query(VerificationRequest).filter(VerificationRequest.id == req.id).delete()
        db.commit()
        raise HTTPException(500, "Could not store your verification files. Please try again.")

    db.refresh(req)
    return request_out(req, db)


# An 'uploading' request older than this is assumed interrupted (process
# died mid-submit); the user may cancel it instead of waiting for a restart.
STALE_UPLOADING_MINUTES = 10


@router.post("/cancel", response_model=VerificationStatusOut)
def cancel(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    stale_before = datetime.utcnow() - timedelta(minutes=STALE_UPLOADING_MINUTES)
    pending = (
        db.query(VerificationRequest)
        .filter(VerificationRequest.user_id == user.id,
                VerificationRequest.status.in_(("pending", "uploading")))
        .first()
    )
    if not pending:
        raise HTTPException(400, "No pending verification request to cancel")
    if pending.status == "uploading" and (pending.created_at or stale_before) > stale_before:
        raise HTTPException(
            400, "Your verification upload is still in progress. "
                 "Please wait a few minutes and try again.")
    # Atomic: only cancel if still in the state we read (an admin may have
    # just approved, or the upload may have just flipped to pending — in
    # the stale case the created_at guard is re-checked too).
    conds = [VerificationRequest.id == pending.id,
             VerificationRequest.status == pending.status]
    if pending.status == "uploading":
        conds.append(VerificationRequest.created_at <= stale_before)
    result = db.execute(
        update(VerificationRequest).where(*conds).values(status="cancelled")
    )
    if result.rowcount == 0:
        db.rollback()
        raise HTTPException(400, "This request was already reviewed and cannot be cancelled")
    file_metas = [(vf.provider, vf.storage_key, vf.resource_type)
                  for vf in list(pending.files)]
    for vf in list(pending.files):
        db.delete(vf)
    if user.verification_status in ("pending", None):
        user.verification_status = "unverified"
    db.commit()
    # Storage cleanup only after the DB commit succeeds (a failed commit
    # must not leave a pending request whose files are gone).
    for provider, key, rtype in file_metas:
        storage.delete_file(provider, key, rtype)
    return my_status(user, db)


@router.get("/files/{file_id}")
def get_file(file_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Private file access: only the owner and admins. Never public."""
    vf = db.get(VerificationFile, file_id)
    if not vf:
        raise HTTPException(404, "File not found")
    req = db.get(VerificationRequest, vf.request_id)
    if not req or (user.role != "admin" and req.user_id != user.id):
        raise HTTPException(404, "File not found")  # no existence oracle
    if vf.provider == "cloudinary":
        return RedirectResponse(storage.signed_url(vf.storage_key, vf.resource_type))
    path = storage.local_path(vf.storage_key)
    if not os.path.exists(path):
        raise HTTPException(404, "File no longer exists on the server")
    # Serve only sniffed-safe types; anything else downloads as binary.
    media_type = vf.content_type if vf.content_type in (
        "image/jpeg", "application/pdf"
    ) else "application/octet-stream"
    return FileResponse(
        path, media_type=media_type,
        headers={"X-Content-Type-Options": "nosniff"},
    )
