import hashlib
import os
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, ConfigDict
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import (Application, ContactMessage, Job, Notification,
                      SavedJob, User, VerificationRequest)
from sqlalchemy import update as sa_update
from ..services import verification_storage as _vstorage
from ..cities import validate_city
from ..ratelimit import rate_limit
from ..schemas import (AppealCreate, ChangeEmailRequest, ChangePassword,
                       DeleteAccountRequest, JobOut, Token, UserOut,
                       UserUpdate)
from ..security import (create_token, hash_password, hash_token, new_token,
                        verify_password)
from ..services.account_deletion import UserAlreadyGone, delete_user_account
from ..services import avatar_storage
from ..services.email_service import (EMAIL_PREF_KEYS, email_change_email,
                                      email_change_requested_notice_email,
                                      normalized_email_prefs, send_email)
from ..serializers import user_out
from ..services.ai_service import parse_resume_text
from ..services.cloudinary_service import delete_resume, fetch_resume_bytes, upload_resume as cloudinary_upload_resume
from ..services.matching_service import match_score
from ..services.resume_service import extract_text_from_file
from ..uploads import read_capped, sniff_kind

router = APIRouter(prefix="/api/users", tags=["users"])
settings = get_settings()


def _identity_change_effect(db: Session, u: User):
    """H3a: identity (name/company) change.
    - verified: badge drops.
    - pending: the pending/uploading request is cancelled (it was made
      under the old identity) and status returns to unverified.
    Returns storage file metas to delete AFTER commit."""
    status = getattr(u, "verification_status", "unverified") or "unverified"
    if status == "verified":
        u.verification_status = "unverified"
        db.add(Notification(
            user_id=u.id, type="verification",
            title="Verification removed",
            content="Your name/company name changed after verification, so your "
                    "verified badge was removed. Please submit verification again."))
        return []
    # Also cover an in-flight 'uploading' submit (user status not yet
    # flipped to pending): cancelling the row makes its flip fail.
    pending = (db.query(VerificationRequest)
               .filter(VerificationRequest.user_id == u.id,
                       VerificationRequest.status.in_(("pending", "uploading")))
               .first())
    if status != "pending" and not pending:
        return []
    file_metas = []
    if pending:
        claimed = db.execute(
            sa_update(VerificationRequest)
            .where(VerificationRequest.id == pending.id,
                   VerificationRequest.status == pending.status)
            .values(status="cancelled"))
        if claimed.rowcount:
            file_metas = [(vf.provider, vf.storage_key, vf.resource_type)
                          for vf in list(pending.files)]
            for vf in list(pending.files):
                db.delete(vf)
    u.verification_status = "unverified"
    db.add(Notification(
        user_id=u.id, type="verification",
        title="Verification request cancelled",
        content="Your name/company name changed while verification was "
                "pending, so the pending request was cancelled. Please "
                "submit verification again with your updated details."))
    return file_metas


def _delete_storage_files(file_metas):
    for provider, key, rtype in file_metas:
        _vstorage.delete_file(provider, key, rtype)


@router.get("/me", response_model=UserOut)
def me(u: User = Depends(get_current_user)):
    return user_out(u)


@router.post("/me/appeal",
             dependencies=[Depends(rate_limit("suspension-appeal", 3,
                                              window_seconds=86400,
                                              per_user=True))])
def appeal_suspension(data: AppealCreate,
                      u: User = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Suspended user's appeal. Stored as a contact_messages row with
    subject 'Account suspension appeal' so it lands in the admin panel's
    Contact Messages tab, and every admin gets a notification."""
    if not getattr(u, "is_suspended", False):
        raise HTTPException(400, "Your account is not suspended")
    msg = ContactMessage(
        name=u.full_name, email=u.email,
        subject="Account suspension appeal",
        message=data.message.strip(), user_id=u.id, is_read=False,
    )
    db.add(msg)
    for admin in db.query(User).filter(User.role == "admin").all():
        db.add(Notification(
            user_id=admin.id, type="admin",
            title="Suspension appeal",
            content=(f"{u.full_name} ({u.email}) appealed their account "
                     "suspension. Read it in Admin Panel → Contact Messages.")))
    db.commit()
    db.refresh(msg)
    return {"ok": True, "id": msg.id,
            "message": "Your appeal has been sent to the admin."}


@router.post("/me/change-password", response_model=Token,
             dependencies=[Depends(rate_limit("change-password", 10, per_user=True))])
def change_password(data: ChangePassword,
                    u: User = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    """Logged-in password change (all roles). Bumps token_version so every
    other session is revoked; returns a fresh token for this session."""
    if not verify_password(data.current_password, u.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    if data.new_password == data.current_password:
        raise HTTPException(400, "New password must be different from the current one")
    u.password_hash = hash_password(data.new_password)
    u.token_version = int(getattr(u, "token_version", 0) or 0) + 1
    db.commit()
    db.refresh(u)
    return Token(access_token=create_token(u.id, u.token_version),
                 user=user_out(u))


EMAIL_CHANGE_TOKEN_HOURS = 24


def _email_taken(db: Session, email: str, exclude_user_id: int) -> bool:
    """Case-insensitive uniqueness against current emails AND other
    users' unexpired pending emails."""
    now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
    return db.query(User.id).filter(
        User.id != exclude_user_id,
        or_(
            func.lower(User.email) == email,
            (func.lower(func.coalesce(User.pending_email, "")) == email)
            & (User.email_change_expires.isnot(None))
            & (User.email_change_expires > now_naive),
        ),
    ).first() is not None


@router.post("/me/change-email",
             dependencies=[Depends(rate_limit("change-email", 5,
                                              per_user=True))])
def change_email(data: ChangeEmailRequest,
                 u: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Request an email change. Nothing swaps yet: a confirmation link
    goes to the NEW address (frontend route
    #/confirm-email-change?token=..., which POSTs the token to
    /api/auth/confirm-email-change). Suspended users are blocked by
    the deps gate (not allowlisted)."""
    if not verify_password(data.current_password, u.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    new_email = str(data.new_email).strip().lower()
    if new_email == (u.email or "").strip().lower():
        raise HTTPException(400, "That is already your email address")
    if _email_taken(db, new_email, u.id):
        raise HTTPException(409, "That email is already in use")
    token = new_token()
    u.pending_email = new_email
    u.email_change_token = hash_token(token)  # only the hash is stored
    u.email_change_expires = (datetime.now(timezone.utc)
                              + timedelta(hours=EMAIL_CHANGE_TOKEN_HOURS))
    old_email, name = u.email, u.full_name
    db.commit()
    link = f"{settings.APP_BASE_URL}/#/confirm-email-change?token={token}"
    try:
        send_email(to=new_email, to_name=name,
                   subject="Confirm your new ShiftHub email",
                   html=email_change_email(name, link))
        send_email(to=old_email, to_name=name,
                   subject="Email change requested on your ShiftHub account",
                   html=email_change_requested_notice_email(name, new_email))
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Email-change mail queue failed for user {u.id}: "
              f"{type(e).__name__}: {e}")
    return {"ok": True, "pending_email": new_email,
            "message": "Confirmation link sent to your new email. "
                       "Your login email changes only after you confirm."}


@router.post("/me/change-email/cancel",
             dependencies=[Depends(rate_limit("change-email-cancel", 10,
                                              per_user=True))])
def cancel_email_change(u: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Cancel a pending email change (idempotent)."""
    u.pending_email = ""
    u.email_change_token = ""
    u.email_change_expires = None
    db.commit()
    return {"ok": True, "pending_email": "",
            "message": "Pending email change cancelled."}


@router.post("/me/delete",
             dependencies=[Depends(rate_limit("delete-account", 5,
                                              per_user=True))])
@router.delete("/me/delete",
               dependencies=[Depends(rate_limit("delete-account", 5,
                                                per_user=True))])
def delete_my_account(data: DeleteAccountRequest,
                      u: User = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Self-delete with password confirmation. Suspended users may do
    this (allowlisted in deps); admins may not delete themselves."""
    if u.role == "admin":
        raise HTTPException(
            403, "Admin accounts cannot be deleted from here. "
                 "Another admin must remove admin access first.")
    if not verify_password(data.password, u.password_hash):
        raise HTTPException(400, "Password is incorrect")
    try:
        delete_user_account(db, u.id)
    except UserAlreadyGone:
        raise HTTPException(404, "Account not found")
    return {"ok": True, "message": "Your account has been deleted."}


@router.delete("/me/resume", response_model=UserOut)
def delete_my_resume(u: User = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Student removes their uploaded resume (file deleted from storage)."""
    if not u.resume_path:
        raise HTTPException(404, "No resume uploaded")
    old = u.resume_path
    u.resume_path = ""
    db.commit()
    db.refresh(u)
    try:
        delete_resume(old)
    except Exception:
        pass  # DB no longer points at it; storage cleanup is best-effort
    return user_out(u)


@router.get("/me/resume-file",
            dependencies=[Depends(rate_limit("resume-stream", 60, per_user=True))])
def my_resume_file(u: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """The signed-in user's own resume, streamed after auth — the storage
    link itself is never exposed."""
    if not u.resume_path:
        raise HTTPException(404, "No resume uploaded")
    resume_path = u.resume_path
    db.close()  # M4: release session before network fetch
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


@router.patch("/me", response_model=UserOut,
              dependencies=[Depends(rate_limit("profile-update", 30, per_user=True))])
def update(data: UserUpdate, u: User = Depends(get_current_user), db: Session = Depends(get_db)):
    changes = data.model_dump(exclude_none=True)
    if "city" in changes and not str(changes["city"] or "").strip():
        raise HTTPException(422, "City is required and cannot be cleared")
    # Unchanged legacy city must not block other profile edits.
    if (changes.get("city")
            and str(changes["city"]).strip().lower() == (u.city or "").strip().lower()):
        changes["city"] = u.city
    elif changes.get("city") and str(changes["city"]).strip():
        db.close()  # M4: release connection during AI city check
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
    file_metas = _identity_change_effect(db, u) if identity_changed else []

    if u.role == "student" and match_relevant_changed:
        for app in db.query(Application).filter(Application.student_id == u.id).all():
            job = db.get(Job, app.job_id)
            if job:
                app.match_score = match_score(u, job)
                db.add(app)

    db.commit()
    _delete_storage_files(file_metas)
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

    uid, role = u.id, u.role
    db.close()  # M4: no DB connection held during network/AI work
    try:
        # Blocking network/CPU work off the event loop.
        stored = await run_in_threadpool(cloudinary_upload_resume, file_bytes, uid, ext)
    except RuntimeError as e:
        raise HTTPException(500, str(e))
    if not stored:
        raise HTTPException(500, "Upload failed — please try again")

    u = db.get(User, uid)
    old_resume = u.resume_path
    u.resume_path = stored
    file_metas = []

    if role == "student":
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
            # Same identity rule via resume auto-fill, incl. cancelling a
            # pending request (H3a).
            if (u.full_name or "").strip() != (old_full_name or "").strip():
                file_metas = _identity_change_effect(db, u)
            for app in db.query(Application).filter(Application.student_id == u.id).all():
                job = db.get(Job, app.job_id)
                if job:
                    app.match_score = match_score(u, job)
                    db.add(app)

    db.commit()
    _delete_storage_files(file_metas)
    db.refresh(u)
    if old_resume and old_resume != stored:
        await run_in_threadpool(delete_resume, old_resume)
    return user_out(u)


# ---------------------------------------------------------------------------
# Email preferences (non-essential mail only; essential account mail is
# never gated — see services/email_service.email_pref)
# ---------------------------------------------------------------------------

class EmailPrefsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    application_updates: Optional[bool] = None
    interview: Optional[bool] = None
    announcements: Optional[bool] = None


@router.patch("/me/email-prefs",
              dependencies=[Depends(rate_limit("email-prefs", 30,
                                               per_user=True))])
def update_email_prefs(data: EmailPrefsUpdate,
                       u: User = Depends(get_current_user),
                       db: Session = Depends(get_db)):
    """Partial update: only the keys sent change; omitted keys keep
    their current value (default True). Unknown keys are rejected."""
    changes = data.model_dump(exclude_none=True)
    prefs = normalized_email_prefs(u)
    for key in EMAIL_PREF_KEYS:
        if key in changes:
            prefs[key] = bool(changes[key])
    # Assign a fresh dict so SQLAlchemy sees the JSON column change.
    u.email_prefs = prefs
    db.commit()
    db.refresh(u)
    return {"ok": True, "email_prefs": normalized_email_prefs(u)}


# ---------------------------------------------------------------------------
# Avatar (profile picture)
# Server-side compression is mandatory regardless of what the client
# sent: max 512px, JPEG, EXIF/GPS stripped, <=100 KB before storage
# (services/avatar_storage.compress_avatar). The storage path is never
# exposed; payloads carry has_avatar and the image is streamed from
# GET /api/users/{id}/avatar.
# ---------------------------------------------------------------------------

@router.post("/me/avatar", response_model=UserOut,
             dependencies=[Depends(rate_limit("avatar-upload", 20,
                                              per_user=True))])
async def upload_avatar_endpoint(
    file: UploadFile = File(...),
    u: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    # Suspended users are already blocked by the deps limited-login
    # gate (this route is not allowlisted); check again explicitly so
    # the rule holds even if the allowlist changes.
    if getattr(u, "is_suspended", False):
        raise HTTPException(403, "Suspended accounts cannot upload an avatar")
    file_bytes = await read_capped(
        file, settings.MAX_UPLOAD_MB * 1024 * 1024, "Avatar")
    uid = u.id
    db.close()  # M4: no DB connection held during CPU/storage work
    try:
        jpeg = await run_in_threadpool(avatar_storage.compress_avatar,
                                       file_bytes)
    except avatar_storage.InvalidAvatar as e:
        raise HTTPException(400, str(e))
    stored = await run_in_threadpool(avatar_storage.store_avatar, jpeg, uid)
    u = db.get(User, uid)
    if u is None:
        await run_in_threadpool(avatar_storage.delete_avatar, stored)
        raise HTTPException(404, "Account not found")
    if getattr(u, "is_suspended", False):
        await run_in_threadpool(avatar_storage.delete_avatar, stored)
        raise HTTPException(403, "Suspended accounts cannot upload an avatar")
    old = getattr(u, "avatar_path", None)
    u.avatar_path = stored
    db.commit()
    db.refresh(u)
    if old and old != stored:
        await run_in_threadpool(avatar_storage.delete_avatar, old)
    return user_out(u)


@router.delete("/me/avatar", response_model=UserOut,
               dependencies=[Depends(rate_limit("avatar-delete", 20,
                                                per_user=True))])
async def delete_avatar_endpoint(u: User = Depends(get_current_user),
                                 db: Session = Depends(get_db)):
    old = getattr(u, "avatar_path", None)
    if not old:
        raise HTTPException(404, "No avatar uploaded")
    u.avatar_path = None
    db.commit()
    db.refresh(u)
    # DB no longer points at it; storage cleanup is best-effort.
    await run_in_threadpool(avatar_storage.delete_avatar, old)
    return user_out(u)


@router.get("/{user_id}/avatar",
            dependencies=[Depends(rate_limit("avatar-stream", 1800))])
async def get_avatar(user_id: int, request: Request,
                     db: Session = Depends(get_db)):
    """Public avatar stream (profile pictures are public by design).
    404 when the user does not exist, has no avatar, or is suspended —
    a suspended account's picture is not served. The storage path/URL
    itself is never sent to the browser."""
    target = db.get(User, user_id)
    stored = getattr(target, "avatar_path", None) if target else None
    if (target is None or not stored
            or getattr(target, "is_suspended", False)):
        raise HTTPException(404, "No avatar")
    db.close()  # release session before possible network fetch
    try:
        data = await run_in_threadpool(avatar_storage.fetch_avatar, stored)
    except Exception:
        raise HTTPException(502, "Could not load the avatar right now")
    if not data:
        raise HTTPException(404, "No avatar")
    etag = '"' + hashlib.sha256(data).hexdigest()[:32] + '"'
    headers = {
        # Short public cache: the URL is stable across avatar changes,
        # so a long max-age would keep showing the old picture. The
        # ETag makes revalidation cheap after it expires.
        "Cache-Control": "public, max-age=3600",
        "ETag": etag,
        "Content-Disposition": 'inline; filename="avatar.jpg"',
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
    }
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(content=data, media_type="image/jpeg", headers=headers)
