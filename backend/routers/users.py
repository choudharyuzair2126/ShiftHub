import hashlib
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from pydantic import BaseModel, ConfigDict, Field, field_validator
from fastapi.concurrency import run_in_threadpool
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response
from sqlalchemy import bindparam, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import (Application, ApplicationEvent, BlockedUser,
                      ContactMessage, Job, JobView, Message, Notification,
                      PendingAiAction, SavedJob, User, VerificationFile,
                      VerificationRequest)
from sqlalchemy import update as sa_update
from ..services import verification_storage as _vstorage
from ..cities import validate_city
from ..ratelimit import check_rate_limit, rate_limit
from .auth import credential_clear_values, token_json_response
from ..schemas import (AppealCreate, ChangeEmailRequest, ChangePassword,
                       DeleteAccountRequest, Token, UserOut,
                       UserUpdate)
from ..security import (create_token, hash_password, hash_token, new_token,
                        verify_password)
from ..services.account_deletion import UserAlreadyGone, delete_user_account
from ..services import avatar_storage
from ..services.email_service import (EMAIL_PREF_KEYS, clean_header_value,
                                      email_change_email,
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
    # Fresh status, not the session snapshot: an admin may have
    # approved the request while e.g. resume parsing ran, and the
    # stale 'pending' here would send the wrong notice (and a stale
    # 'unverified' would skip the downgrade entirely).
    db.expire(u, ["verification_status"])
    status = getattr(u, "verification_status", "unverified") or "unverified"
    # Also cover an in-flight 'uploading' submit (user status not yet
    # flipped to pending): cancelling the row makes its flip fail.
    pending = (db.query(VerificationRequest)
               .filter(VerificationRequest.user_id == u.id,
                       VerificationRequest.status.in_(("pending", "uploading")))
               .first())
    if status == "verified" and not pending:
        u.verification_status = "unverified"
        db.add(Notification(
            user_id=u.id, type="verification",
            title="Verification removed",
            content="Your name/company name changed after verification, so your "
                    "verified badge was removed. Please submit verification again."))
        return []
    if status != "pending" and status != "verified" and not pending:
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


def _recompute_match_scores(db: Session, u: User) -> None:
    """Refresh stored match_score on all the student's applications
    after a profile change: ONE joined load + ONE executemany update
    (was a db.get(Job) + ORM write per application)."""
    pairs = (db.query(Application.id, Job)
             .join(Job, Application.job_id == Job.id)
             .filter(Application.student_id == u.id).all())
    if not pairs:
        return
    db.execute(
        sa_update(Application.__table__)
        .where(Application.id == bindparam("b_id"))
        .values(match_score=bindparam("b_score"))
        .execution_options(synchronize_session=None),
        [{"b_id": app_id, "b_score": match_score(u, job)}
         for app_id, job in pairs])


@router.get("/me", response_model=UserOut,
            dependencies=[Depends(rate_limit("me", 1200, per_user=True))])
def me(u: User = Depends(get_current_user)):
    # UserOut now carries is_deactivated; payload kept explicit so
    # the flag is present even for legacy NULL rows.
    payload = user_out(u).model_dump()
    payload["is_deactivated"] = bool(getattr(u, "is_deactivated", False))
    payload["is_primary_admin"] = bool(
        getattr(u, "is_primary_admin", False))
    return JSONResponse(content=jsonable_encoder(payload))


@router.post("/me/appeal")  # limit checked in-handler (shared bucket)
def appeal_suspension(data: AppealCreate,
                      u: User = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Suspended user's appeal. Stored as a contact_messages row with
    subject 'Account suspension appeal' so it lands in the admin panel's
    Contact Messages tab, and every admin gets a notification."""
    if not getattr(u, "is_suspended", False):
        raise HTTPException(400, "Your account is not suspended")
    # Same bucket the contact form charges for suspended senders, so
    # the 3/day appeal limit cannot be bypassed via /api/contact.
    check_rate_limit(f"suspension-appeal:user:{u.id}", 3,
                     window_seconds=86400)
    msg = ContactMessage(
        name=u.full_name, email=u.email,
        subject="Account suspension appeal",
        message=data.message.strip(), user_id=u.id, is_read=False,
        email_mismatch=False,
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
    """Logged-in password change (all roles). Atomic claim on the old
    password hash: two concurrent changes with the same current
    password — exactly one wins, the loser gets a clean 409 (its
    session is revoked by the winner's token_version bump anyway).
    H1: also invalidates reset/pending-email-change/verify links and
    clears any login lockout. Returns a fresh token for this session."""
    if not verify_password(data.current_password, u.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    if data.new_password == data.current_password:
        raise HTTPException(400, "New password must be different from the current one")
    had_pending = bool((u.pending_email or "").strip())
    values = credential_clear_values()
    values.update({
        "password_hash": hash_password(data.new_password),
        "failed_login_attempts": 0,
        "lockout_until": None,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id, User.password_hash == u.password_hash)
        .values(**values))
    if claimed.rowcount == 0:
        db.rollback()
        raise HTTPException(
            409, "Your password was just changed in another session. "
                 "Please log in again with the new password.")
    if had_pending:
        db.add(Notification(
            user_id=u.id, type="account",
            title="Pending email change cancelled",
            content="Your password was changed, so the pending email "
                    "change was cancelled for security. Request it "
                    "again if you still want to change your email."))
    db.commit()
    db.refresh(u)
    return token_json_response(u)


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
    /api/auth/confirm-email-change). Suspended/deactivated users are
    blocked by the deps gate (not allowlisted).

    H1: requesting a change invalidates every other credential path —
    outstanding reset/verify links die, any previous pending change is
    replaced (its link then fails with a clear error and does not
    disturb the new pending state), and token_version bumps so other
    sessions are revoked. The response carries a fresh access_token
    for THIS session; the frontend must store it."""
    if not verify_password(data.current_password, u.password_hash):
        raise HTTPException(400, "Current password is incorrect")
    new_email = str(data.new_email).strip().lower()
    if new_email == (u.email or "").strip().lower():
        raise HTTPException(400, "That is already your email address")
    if _email_taken(db, new_email, u.id):
        raise HTTPException(409, "That email is already in use")
    token = new_token()
    old_email, name = u.email, u.full_name
    # Serialized claim: only the request that still sees the previous
    # email-change token (and password hash) wins. A concurrent second
    # request gets a clean 409 instead of silently overwriting; a
    # later sequential request replaces the pending change cleanly.
    values = credential_clear_values()
    values.update({
        "pending_email": new_email,
        "email_change_token": hash_token(token),  # only hash stored
        "email_change_expires": (datetime.now(timezone.utc)
                                 + timedelta(hours=EMAIL_CHANGE_TOKEN_HOURS)),
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id,
               User.password_hash == u.password_hash,
               func.coalesce(User.email_change_token, "")
               == (u.email_change_token or ""))
        .values(**values))
    if claimed.rowcount == 0:
        db.rollback()
        raise HTTPException(
            409, "Another email-change request was just made. "
                 "Please wait a moment and try again.")
    db.commit()
    db.refresh(u)
    link = f"{settings.APP_BASE_URL}/#/confirm-email-change?token={token}"
    try:
        send_email(to=new_email, to_name=name,
                   subject="Confirm your new ShiftHub email",
                   html=email_change_email(name, link), essential=True)
        send_email(to=old_email, to_name=name,
                   subject="Email change requested on your ShiftHub account",
                   html=email_change_requested_notice_email(name, new_email), essential=True)
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Email-change mail queue failed for user {u.id}: "
              f"{type(e).__name__}: {e}")
    return {"ok": True, "pending_email": new_email,
            # Sessions were revoked (H1): this is the fresh token for
            # the current session — frontend must replace the stored one.
            "access_token": create_token(
                u.id, getattr(u, "token_version", 0)),
            "token_type": "bearer",
            "message": "Confirmation link sent to your new email. "
                       "Your login email changes only after you confirm."}


@router.post("/me/change-email/cancel",
             dependencies=[Depends(rate_limit("change-email-cancel", 10,
                                              per_user=True))])
def cancel_email_change(u: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Cancel a pending email change (idempotent). Suspended and
    deactivated users may cancel (deps allowlist) even though they
    cannot confirm. Conditional on the token we read, so a cancel
    racing a brand-new request cannot clear the new pending change."""
    if not (u.pending_email or "").strip():
        return {"ok": True, "pending_email": "",
                "message": "No pending email change."}
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id,
               func.coalesce(User.email_change_token, "")
               == (u.email_change_token or ""))
        .values(pending_email="", email_change_token="",
                email_change_expires=None))
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, u.id)
        if fresh is not None and not (fresh.pending_email or "").strip():
            return {"ok": True, "pending_email": "",
                    "message": "Pending email change cancelled."}
        raise HTTPException(
            409, "The pending email change just changed. "
                 "Please reload and try again.")
    db.commit()
    return {"ok": True, "pending_email": "",
            "message": "Pending email change cancelled."}


@router.post("/me/change-email/resend",
             dependencies=[Depends(rate_limit("change-email-resend", 5,
                                              per_user=True))])
def resend_email_change(u: User = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Resend the pending email-change confirmation with a NEW token
    (the old link dies immediately). Authenticated only; suspended /
    deactivated users are blocked by the deps gate (they may cancel,
    not resend). Does not revoke sessions — that already happened at
    request time."""
    pending = (u.pending_email or "").strip().lower()
    if not pending:
        raise HTTPException(400, "No pending email change to resend")
    # Recheck before sending: never mail a link that is already dead.
    # An expired pending change must be requested again (410), and an
    # address taken since the request is a clear 409 — in both cases
    # no email is sent and the pending state is left for cancel/retry.
    expires = u.email_change_expires
    if expires is not None and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)
    if expires is None or expires < datetime.now(timezone.utc):
        raise HTTPException(
            410, "This email-change request has expired. Please "
                 "request the email change again.")
    if _email_taken(db, pending, u.id):
        raise HTTPException(
            409, "That email is already in use. Please cancel this "
                 "change and request a different address.")
    token = new_token()
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id,
               func.coalesce(User.email_change_token, "")
               == (u.email_change_token or ""))
        .values(email_change_token=hash_token(token),
                email_change_expires=(
                    datetime.now(timezone.utc)
                    + timedelta(hours=EMAIL_CHANGE_TOKEN_HOURS))))
    if claimed.rowcount == 0:
        db.rollback()
        raise HTTPException(
            409, "The pending email change just changed. "
                 "Please reload and try again.")
    db.commit()
    link = f"{settings.APP_BASE_URL}/#/confirm-email-change?token={token}"
    try:
        send_email(to=pending, to_name=u.full_name,
                   subject="Confirm your new ShiftHub email",
                   html=email_change_email(u.full_name, link), essential=True)
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Email-change resend queue failed for user {u.id}: "
              f"{type(e).__name__}: {e}")
    return {"ok": True, "pending_email": pending,
            "message": "A new confirmation link has been sent to your "
                       "new email. The previous link no longer works."}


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
                 "The primary admin must remove admin access first.")
    if not verify_password(data.password, u.password_hash):
        raise HTTPException(400, "Password is incorrect")
    try:
        delete_user_account(db, u.id,
                            expected_password_hash=u.password_hash)
    except UserAlreadyGone:
        raise HTTPException(404, "Account not found")
    except ValueError:
        raise HTTPException(400, "Password is incorrect")
    except IntegrityError:
        # Concurrent admin/self delete race: clean 404/409, never 500.
        db.rollback()
        if db.get(User, u.id) is None:
            raise HTTPException(404, "Account not found")
        raise HTTPException(
            409, "Your account changed meanwhile. Please try again.")
    return {"ok": True, "message": "Your account has been deleted."}


@router.delete("/me/resume", response_model=UserOut,
               dependencies=[Depends(rate_limit("resume-delete", 20,
                                                per_user=True))])
def delete_my_resume(u: User = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Student removes their uploaded resume (file deleted from storage)."""
    if not u.resume_path:
        raise HTTPException(404, "No resume uploaded")
    old = u.resume_path
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id, User.resume_path == old)
        .values(resume_path=""))
    if not claimed.rowcount:
        db.rollback()
        raise HTTPException(409, "Your resume just changed. Please reload.")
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
    # Names land in email headers: strip CRLF/control chars.
    for _field in ("full_name", "company_name"):
        if _field in changes and changes[_field] is not None:
            changes[_field] = clean_header_value(changes[_field], 120)
    # Only an EMPLOYER's company name is part of the verified identity;
    # a student editing company_name (unused for students) must not
    # drop their verified badge.
    identity_changed = (
        ("full_name" in changes and changes["full_name"].strip() != (u.full_name or "").strip())
        or (u.role == "employer" and "company_name" in changes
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
        _recompute_match_scores(db, u)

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
    if u is None:  # account deleted during the upload: no orphan file
        await run_in_threadpool(delete_resume, stored)
        raise HTTPException(404, "Account not found")
    old_resume = u.resume_path
    # Claim the path swap conditionally on the value we read: two
    # parallel uploads (or an upload racing a delete) cannot both
    # win and orphan the loser's stored file / resurrect a deleted
    # resume. Commit now so no row lock is held during AI parsing.
    claimed = db.execute(
        sa_update(User)
        .where(User.id == uid,
               func.coalesce(User.resume_path, "") == (old_resume or ""))
        .values(resume_path=stored))
    if not claimed.rowcount:
        db.rollback()
        await run_in_threadpool(delete_resume, stored)
        raise HTTPException(
            409, "Your resume just changed. Please try again.")
    db.commit()
    db.expire(u, ["resume_path"])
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
                    value = extracted[field]
                    if field == "full_name":
                        value = clean_header_value(str(value), 120)
                    setattr(u, field, value)
            # Same identity rule via resume auto-fill, incl. cancelling a
            # pending request (H3a).
            if (u.full_name or "").strip() != (old_full_name or "").strip():
                file_metas = _identity_change_effect(db, u)
            _recompute_match_scores(db, u)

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
# Session / account-state endpoints
# ---------------------------------------------------------------------------

@router.post("/me/logout-all", response_model=Token,
             dependencies=[Depends(rate_limit("logout-all", 20,
                                              per_user=True))])
@router.post("/me/logout-everywhere", response_model=Token,
             dependencies=[Depends(rate_limit("logout-all", 20,
                                              per_user=True))])
def logout_everywhere(u: User = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Log out everywhere: token_version bump revokes every existing
    session; a fresh token for THIS session is returned (store it).
    Credential links (reset/pending email change) are untouched."""
    db.execute(
        sa_update(User).where(User.id == u.id)
        .values(token_version=func.coalesce(User.token_version, 0) + 1))
    db.commit()
    db.refresh(u)
    return token_json_response(u)


class DeactivateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    password: str = Field(min_length=1, max_length=200)


@router.post("/me/deactivate",
             dependencies=[Depends(rate_limit("deactivate", 5,
                                              per_user=True))])
def deactivate_account(data: DeactivateRequest,
                       u: User = Depends(get_current_user),
                       db: Session = Depends(get_db)):
    """Self-chosen pause (distinct from admin suspension): jobs and
    profile are hidden, applications paused, all sessions revoked
    (including this one — no token is returned). Login afterwards
    returns is_deactivated=true with a limited token; reactivate via
    POST /api/auth/reactivate {email, password}. Pending email
    change / reset / verify links are cancelled."""
    if u.role == "admin":
        raise HTTPException(
            403, "Admin accounts cannot be deactivated from here.")
    if not verify_password(data.password, u.password_hash):
        raise HTTPException(400, "Password is incorrect")
    if getattr(u, "is_deactivated", False):
        return {"ok": True, "is_deactivated": True,
                "message": "Your account is already deactivated."}
    values = credential_clear_values()
    values.update({
        "is_deactivated": True,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id, User.password_hash == u.password_hash,
               func.coalesce(User.is_deactivated, False) == False)  # noqa: E712
        .values(**values))
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, u.id)
        if fresh is not None and getattr(fresh, "is_deactivated", False):
            return {"ok": True, "is_deactivated": True,
                    "message": "Your account is already deactivated."}
        raise HTTPException(
            409, "Your account changed meanwhile. Please log in again.")
    # Tell active counterparties the account paused (deduped, one
    # notification per person): employers holding this student's
    # active applications, and applicants on this employer's jobs.
    # Employer deactivating: applicants with a scheduled interview
    # are excluded here — the interview cleanup below already
    # notifies those students specifically. (It never notifies
    # employers, so a deactivating student's employers always get
    # this notice.)
    _active = ("pending", "shortlisted", "hired")
    _interview_holders = set()
    _counterparties = {}  # user_id -> job title (first seen)
    if u.role == "student":
        for app, job in (db.query(Application, Job)
                         .join(Job, Application.job_id == Job.id)
                         .filter(Application.student_id == u.id,
                                 Application.status.in_(_active))
                         .all()):
            _counterparties.setdefault(job.employer_id, job.title)
        _note = ("{name} has deactivated their ShiftHub account, so "
                 "their application for '{title}' is paused. They "
                 "may reactivate later.")
    else:
        for app, job in (db.query(Application, Job)
                         .join(Job, Application.job_id == Job.id)
                         .filter(Job.employer_id == u.id,
                                 Application.status.in_(_active))
                         .all()):
            if (app.interview_at is not None
                    and app.status in ("pending", "shortlisted")):
                _interview_holders.add(app.student_id)
            _counterparties.setdefault(app.student_id, job.title)
        _note = ("The employer for '{title}' has deactivated their "
                 "ShiftHub account, so this job and your application "
                 "are paused. They may reactivate later.")
    for _uid, _title in _counterparties.items():
        if _uid == u.id or _uid in _interview_holders:
            continue
        db.add(Notification(
            user_id=_uid, type="account",
            title="Account deactivated",
            content=_note.format(name=u.full_name, title=_title)))
    # A pending AI-action proposal must not execute after a quick
    # deactivate/reactivate cycle.
    db.query(PendingAiAction).filter(
        PendingAiAction.user_id == u.id,
        PendingAiAction.status == "pending").update(
            {"status": "cancelled"}, synchronize_session=False)
    # Paused account: stranded interviews cleared + students told,
    # in this same transaction (mirrors admin suspension).
    from ..services.interview_cleanup import clear_interviews_for_user
    clear_interviews_for_user(
        db, u,
        "The account involved in this interview has been deactivated.")
    db.commit()
    return {"ok": True, "is_deactivated": True,
            "message": "Your account has been deactivated. Your jobs "
                       "and profile are hidden. Log in and reactivate "
                       "any time to come back."}


class ReactivateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    password: str = Field(min_length=1, max_length=200)


@router.post("/me/reactivate", response_model=Token,
             dependencies=[Depends(rate_limit("reactivate-me", 10,
                                              per_user=True))])
def reactivate_my_account(data: ReactivateRequest,
                          u: User = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    """Reactivate with the limited deactivated token + password.
    Canonical alternative: POST /api/auth/reactivate {email,password}.
    Returns a fresh full token (limited token revoked)."""
    if not verify_password(data.password, u.password_hash):
        raise HTTPException(400, "Password is incorrect")
    if not getattr(u, "is_deactivated", False):
        return token_json_response(u)
    values = credential_clear_values()
    values.update({
        "is_deactivated": False,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id,
               # Verified password must still be current (a concurrent
               # password change revokes this reactivation).
               User.password_hash == u.password_hash,
               func.coalesce(User.is_deactivated, False) == True)  # noqa: E712
        .values(**values))
    if not claimed.rowcount:
        db.rollback()
        fresh = db.get(User, u.id, populate_existing=True)
        if (fresh is not None
                and not getattr(fresh, "is_deactivated", False)
                and fresh.password_hash == u.password_hash):
            return token_json_response(fresh)  # parallel reactivation won
        raise HTTPException(400, "Password is incorrect")
    db.commit()
    db.refresh(u)
    return token_json_response(u)


# ---------------------------------------------------------------------------
# Data export (own data only; no hashes/tokens/storage keys)
# ---------------------------------------------------------------------------

@router.get("/me/export",
            dependencies=[Depends(rate_limit("data-export", 5,
                                              per_user=True))])
def export_my_data(u: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Downloadable JSON of everything ShiftHub holds about the
    signed-in user: profile, applications (+timeline, interview
    location/response), own jobs, saved jobs, notifications,
    verification requests (status only — no file storage keys),
    contact messages (+admin replies), chat messages sent/received,
    blocked users. Password hashes, tokens and storage paths are
    never included. Suspended/deactivated users may still export
    (allowlisted in deps). Every section is capped in SQL
    (LIMIT cap+1), never loaded unbounded then trimmed.

    Other people's email addresses are redacted from free text
    (contact messages/replies, chat, notifications, cover notes):
    the export is the user's data, not a directory of third-party
    addresses — including addresses embedded by older report rows."""
    cap = 1000
    _email_re = re.compile(
        r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
    own_emails = {(u.email or "").strip().lower(),
                  (u.pending_email or "").strip().lower()} - {""}

    def redact(text):
        if not text:
            return text
        return _email_re.sub(
            lambda m: (m.group(0) if m.group(0).lower() in own_emails
                       else "[redacted email]"),
            str(text))

    def capped(query):
        """(rows, truncated) with the cap applied in SQL."""
        rows = query.limit(cap + 1).all()
        return rows[:cap], len(rows) > cap

    app_rows, applications_truncated = capped(
        db.query(Application)
        .filter(Application.student_id == u.id)
        .order_by(Application.created_at, Application.id))
    # Batched lookups (was db.get(Job) + timeline lazy-load per row).
    _job_ids = {a.job_id for a in app_rows}
    _titles = {j.id: j.title for j in db.query(Job.id, Job.title).filter(
        Job.id.in_(_job_ids)).all()} if _job_ids else {}
    _timelines = {}
    if app_rows:
        for e in (db.query(ApplicationEvent)
                  .filter(ApplicationEvent.application_id.in_(
                      [a.id for a in app_rows]))
                  .order_by(ApplicationEvent.created_at,
                            ApplicationEvent.id).all()):
            _timelines.setdefault(e.application_id, []).append(
                {"event": e.event, "created_at": e.created_at,
                 "note": e.note})
    applications = []
    for app in app_rows:
        applications.append({
            "id": app.id, "job_id": app.job_id,
            "job_title": _titles.get(app.job_id),
            "status": app.status, "cover_note": redact(app.cover_note),
            "match_score": app.match_score,
            "interview_at": app.interview_at,
            "interview_note": redact(app.interview_note),
            "interview_location": redact(
                getattr(app, "interview_location", "") or ""),
            "interview_response": getattr(app, "interview_response", None),
            "created_at": app.created_at,
            "timeline": [{**e, "note": redact(e.get("note"))}
                         for e in _timelines.get(app.id, [])],
        })

    job_rows, jobs_truncated = capped(
        db.query(Job).filter(Job.employer_id == u.id)
        .order_by(Job.created_at, Job.id))
    jobs = [{
        "id": j.id, "title": j.title, "description": redact(j.description),
        "category": j.category, "city": j.city, "address": j.address,
        "pay": j.pay, "job_type": j.job_type,
        "required_skills": j.required_skills, "shift": j.shift,
        "is_active": j.is_active,
        "moderation_status": j.moderation_status,
        "rejection_reason": redact(j.rejection_reason),
        "deadline": j.deadline, "created_at": j.created_at,
    } for j in job_rows]

    saved_rows, saved_truncated = capped(
        db.query(SavedJob).filter(SavedJob.user_id == u.id)
        .order_by(SavedJob.created_at, SavedJob.id))
    _saved_titles = {j.id: j.title for j in db.query(Job.id, Job.title)
                     .filter(Job.id.in_(
                         {r.job_id for r in saved_rows})).all()
                     } if saved_rows else {}
    saved = [{"job_id": row.job_id,
              "job_title": _saved_titles.get(row.job_id),
              "saved_at": row.created_at} for row in saved_rows]

    notif_rows, notifications_truncated = capped(
        db.query(Notification)
        .filter(Notification.user_id == u.id)
        .order_by(Notification.created_at, Notification.id))
    notifications = [{
        "id": n.id, "type": n.type, "title": redact(n.title),
        "content": redact(n.content), "is_read": bool(n.is_read),
        "application_id": n.application_id, "created_at": n.created_at,
    } for n in notif_rows]

    verif_rows, verification_truncated = capped(
        db.query(VerificationRequest)
        .filter(VerificationRequest.user_id == u.id)
        .order_by(VerificationRequest.created_at,
                  VerificationRequest.id))
    _file_counts = {}
    if verif_rows:
        _file_counts = {rid: n for rid, n in db.query(
            VerificationFile.request_id,
            func.count(VerificationFile.id)).filter(
            VerificationFile.request_id.in_(
                [r.id for r in verif_rows])).group_by(
            VerificationFile.request_id).all()}
    verification = [{
        "id": r.id, "role": r.role, "organization": r.organization,
        "business_type": r.business_type, "address": r.address,
        "registration_number": r.registration_number,
        "document_type": r.document_type, "status": r.status,
        "rejection_reason": redact(r.rejection_reason),
        "created_at": r.created_at, "reviewed_at": r.reviewed_at,
        "files_count": _file_counts.get(r.id, 0),
    } for r in verif_rows]

    contact_rows, contact_truncated = capped(
        db.query(ContactMessage)
        .filter(ContactMessage.user_id == u.id)
        .order_by(ContactMessage.created_at, ContactMessage.id))
    contact = [{
        "id": m.id, "subject": m.subject,
        "message": redact(m.message),
        "is_read": bool(m.is_read),
        "reply_text": redact(getattr(m, "reply_text", "") or ""),
        "replied_at": getattr(m, "replied_at", None),
        "created_at": m.created_at,
    } for m in contact_rows]

    # Chat: messages on applications the user is party to (as the
    # student, or as the employer who owns the job), sent + received.
    # Counterparties are identified by user id only — no emails.
    chat_rows, chat_truncated = capped(
        db.query(Message)
        .join(Application, Message.application_id == Application.id)
        .join(Job, Application.job_id == Job.id)
        .filter(or_(Application.student_id == u.id,
                    Job.employer_id == u.id))
        .order_by(Message.created_at, Message.id))
    chat = [{
        "id": m.id, "application_id": m.application_id,
        "sender_id": m.sender_id,
        "direction": "sent" if m.sender_id == u.id else "received",
        # Deleted messages stay deleted in the export too (legacy
        # rows may carry is_deleted with the original body intact).
        "content": ("Message deleted"
                    if getattr(m, "is_deleted", False)
                    else redact(m.content)),
        "is_read": bool(m.is_read),
        "is_deleted": bool(getattr(m, "is_deleted", False)),
        "created_at": m.created_at,
    } for m in chat_rows]

    blocked_rows, blocked_truncated = capped(
        db.query(BlockedUser)
        .filter(BlockedUser.blocker_id == u.id)
        .order_by(BlockedUser.created_at, BlockedUser.id))
    _names = {t.id: t.full_name for t in db.query(User.id, User.full_name)
              .filter(User.id.in_(
                  {r.blocked_id for r in blocked_rows})).all()
              } if blocked_rows else {}
    blocked = [{
        "user_id": row.blocked_id,
        "full_name": _names.get(row.blocked_id),
        "blocked_at": row.created_at} for row in blocked_rows]

    ai_rows, ai_truncated = capped(
        db.query(PendingAiAction)
        .filter(PendingAiAction.user_id == u.id)
        .order_by(PendingAiAction.created_at, PendingAiAction.id))
    ai_actions = [{
        "id": r.id, "type": r.type, "summary": redact(r.summary),
        "status": r.status, "expires_at": r.expires_at,
        "created_at": r.created_at,
    } for r in ai_rows]

    view_rows, views_truncated = capped(
        db.query(JobView)
        .filter(JobView.viewer_key == f"user:{u.id}")
        .order_by(JobView.view_date, JobView.id))
    job_views = [{"job_id": r.job_id, "view_date": r.view_date}
                 for r in view_rows]

    payload = {
        "exported_at": datetime.now(timezone.utc),
        "profile": {
            "id": u.id, "email": u.email, "full_name": u.full_name,
            "role": u.role, "city": u.city, "phone": u.phone,
            "bio": u.bio, "skills": u.skills,
            "education": u.education, "experience": u.experience,
            "company_name": u.company_name,
            "email_verified": bool(u.is_verified),
            "verification_status": u.verification_status,
            "is_suspended": bool(u.is_suspended),
            "is_deactivated": bool(getattr(u, "is_deactivated", False)),
            "is_primary_admin": bool(
                getattr(u, "is_primary_admin", False)),
            "pending_email": u.pending_email or "",
            "has_resume": bool(u.resume_path),
            "has_avatar": bool(getattr(u, "has_avatar", False)),
            "email_prefs": normalized_email_prefs(u),
            "created_at": u.created_at,
        },
        "applications": applications,
        "applications_truncated": applications_truncated,
        "jobs": jobs, "jobs_truncated": jobs_truncated,
        "saved_jobs": saved, "saved_jobs_truncated": saved_truncated,
        "notifications": notifications,
        "notifications_truncated": notifications_truncated,
        "verification_requests": verification,
        "verification_requests_truncated": verification_truncated,
        "contact_messages": contact,
        "contact_messages_truncated": contact_truncated,
        "chat_messages": chat,
        "chat_messages_truncated": chat_truncated,
        "blocked_users": blocked,
        "blocked_users_truncated": blocked_truncated,
        "ai_actions": ai_actions,
        "ai_actions_truncated": ai_truncated,
        "job_views": job_views,
        "job_views_truncated": views_truncated,
    }
    return JSONResponse(
        content=jsonable_encoder(payload),
        headers={
            "Content-Disposition":
                'attachment; filename="shifthub-export.json"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        })


# ---------------------------------------------------------------------------
# Block / report
# ---------------------------------------------------------------------------

@router.get("/me/blocked",
            dependencies=[Depends(rate_limit("blocked-list", 120,
                                              per_user=True))])
def list_blocked(u: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    # One joined query (was one db.get per blocked user); a
    # deactivated target's name is redacted, matching messages.py.
    rows = (db.query(BlockedUser, User)
            .join(User, User.id == BlockedUser.blocked_id)
            .filter(BlockedUser.blocker_id == u.id)
            .order_by(BlockedUser.created_at.desc(), BlockedUser.id.desc())
            .all())
    return {"blocked": [
        {"user_id": target.id,
         "full_name": ("Deactivated user"
                       if getattr(target, "is_deactivated", False)
                       else target.full_name),
         "role": target.role, "blocked_at": row.created_at}
        for row, target in rows]}


@router.post("/{user_id}/block",
             dependencies=[Depends(rate_limit("block-user", 60,
                                              per_user=True))])
def block_user(user_id: int, u: User = Depends(get_current_user),
               db: Session = Depends(get_db)):
    """Block a user (idempotent). Message/application enforcement is
    in those routers via models.blocked_pair_exists()."""
    if user_id == u.id:
        raise HTTPException(400, "You cannot block yourself")
    target = db.get(User, user_id)
    if target is None:
        raise HTTPException(404, "User not found")
    if target.role == "admin":
        raise HTTPException(400, "Admin accounts cannot be blocked")
    existing = (db.query(BlockedUser)
                .filter(BlockedUser.blocker_id == u.id,
                        BlockedUser.blocked_id == user_id).first())
    if existing is not None:
        return {"ok": True, "blocked_user_id": user_id,
                "already_blocked": True}
    db.add(BlockedUser(blocker_id=u.id, blocked_id=user_id))
    try:
        db.commit()
    except IntegrityError:  # concurrent block of the same user
        db.rollback()
        return {"ok": True, "blocked_user_id": user_id,
                "already_blocked": True}
    return {"ok": True, "blocked_user_id": user_id,
            "already_blocked": False}


@router.delete("/{user_id}/block",
               dependencies=[Depends(rate_limit("block-user", 60,
                                                per_user=True))])
def unblock_user(user_id: int, u: User = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """Unblock a user (idempotent)."""
    db.query(BlockedUser).filter(
        BlockedUser.blocker_id == u.id,
        BlockedUser.blocked_id == user_id).delete(
            synchronize_session=False)
    db.commit()
    return {"ok": True, "blocked_user_id": user_id, "blocked": False}


class ReportUserRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # Reason minimum is 10 characters after trimming (frontend
    # validates the same); padding must not satisfy it.
    reason: str = Field(min_length=10, max_length=2000)
    category: str = Field(default="", max_length=60)

    @field_validator("reason")
    @classmethod
    def _reason_trimmed(cls, v):
        v = (v or "").strip()
        if len(v) < 10:
            raise ValueError(
                "Please give a reason of at least 10 characters")
        return v


@router.post("/{user_id}/report",
             dependencies=[Depends(rate_limit("report-user", 10,
                                              per_user=True))])
def report_user(user_id: int, data: ReportUserRequest,
                u: User = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """Report a user: lands in the admin Contact Messages queue with
    subject 'Report user' and notifies every admin (except a reported
    admin). Reporting an admin is allowed.

    Privacy / anti-oracle rules:
    - The stored message carries the target's user ID ONLY — never
      their email, name or role (admins look the ID up in the panel;
      the reporter's own export must not leak the target's email).
    - Nonexistent target returns the SAME 200 response as a real
      report (and creates no row), so the endpoint cannot be used to
      probe which user IDs exist. Self-report is still a clear 400
      (the reporter knows their own ID).
    - Duplicate dedupe: the same reporter reporting the same target
      again within 24h while the first report is still unread gets
      the same response with no duplicate row/notification."""
    if user_id == u.id:
        raise HTTPException(400, "You cannot report yourself")
    response = {"ok": True,
                "message": "Thanks — your report has been sent to the "
                           "ShiftHub team."}
    target = db.get(User, user_id)
    if target is None:
        return response  # indistinguishable; no row created
    marker = f"Reported user #{target.id}."
    since = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=24)
    duplicate = (db.query(ContactMessage.id)
                 .filter(ContactMessage.user_id == u.id,
                         ContactMessage.subject == "Report user",
                         ContactMessage.message.like(marker + "%"),
                         or_(ContactMessage.is_read == False,  # noqa: E712
                             ContactMessage.is_read.is_(None)),
                         ContactMessage.created_at >= since)
                 .first())
    if duplicate is not None:
        return response
    category = clean_header_value(data.category, 60)
    message = marker
    if category:
        message += f" Category: {category}."
    message += f" Reason: {data.reason.strip()}"
    msg = ContactMessage(
        name=u.full_name, email=u.email, subject="Report user",
        message=message, user_id=u.id, is_read=False,
        email_mismatch=False)
    db.add(msg)
    for admin in db.query(User).filter(User.role == "admin").all():
        if admin.id == target.id:
            continue  # reported admin does not get the heads-up
        db.add(Notification(
            user_id=admin.id, type="admin", title="User reported",
            content=(f"A user report about account #{target.id} was "
                     "submitted. Read it in Admin Panel → "
                     "Contact Messages.")))
    db.commit()
    return response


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
    try:
        stored = await run_in_threadpool(avatar_storage.store_avatar,
                                         jpeg, uid)
    except avatar_storage.AvatarStorageError as e:
        # Cloudinary configured but failed: fail the upload rather than
        # silently keeping an ephemeral local file (old avatar intact).
        raise HTTPException(502, str(e))
    u = db.get(User, uid)
    if u is None:
        await run_in_threadpool(avatar_storage.delete_avatar, stored)
        raise HTTPException(404, "Account not found")
    if getattr(u, "is_suspended", False):
        await run_in_threadpool(avatar_storage.delete_avatar, stored)
        raise HTTPException(403, "Suspended accounts cannot upload an avatar")
    old = getattr(u, "avatar_path", None)
    # Conditional path swap (parallel upload/delete cannot orphan or
    # resurrect a file), also re-checking suspension/deactivation in
    # the claim itself.
    claimed = db.execute(
        sa_update(User)
        .where(User.id == uid,
               func.coalesce(User.avatar_path, "") == (old or ""),
               func.coalesce(User.is_suspended, False) == False,  # noqa: E712
               func.coalesce(User.is_deactivated, False) == False)  # noqa: E712
        .values(avatar_path=stored))
    if not claimed.rowcount:
        db.rollback()
        await run_in_threadpool(avatar_storage.delete_avatar, stored)
        raise HTTPException(
            409, "Your profile picture just changed. Please try again.")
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
    claimed = db.execute(
        sa_update(User)
        .where(User.id == u.id, User.avatar_path == old)
        .values(avatar_path=None))
    if not claimed.rowcount:
        db.rollback()
        raise HTTPException(
            409, "Your profile picture just changed. Please reload.")
    db.commit()
    db.refresh(u)
    # DB no longer points at it; storage cleanup is best-effort.
    await run_in_threadpool(avatar_storage.delete_avatar, old)
    return user_out(u)


@router.get("/{user_id}/avatar",
            # Campus NAT: many viewers share one IP.
            dependencies=[Depends(rate_limit("avatar-stream", 6000))])
async def get_avatar(user_id: int, request: Request,
                     db: Session = Depends(get_db)):
    """Public avatar stream (profile pictures are public by design).
    404 when the user does not exist, has no avatar, or is suspended —
    a suspended account's picture is not served. The storage path/URL
    itself is never sent to the browser."""
    target = db.get(User, user_id)
    stored = getattr(target, "avatar_path", None) if target else None
    if (target is None or not stored
            or getattr(target, "is_suspended", False)
            or getattr(target, "is_deactivated", False)):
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
        # Short cache: the URL is stable across avatar changes, and a
        # deleted/suspended/deactivated avatar must stop being served
        # quickly (server 404s; cached copies live at most 5 minutes).
        # The content-hash ETag makes revalidation cheap.
        "Cache-Control": "public, max-age=300, must-revalidate",
        "ETag": etag,
        "Content-Disposition": 'inline; filename="avatar.jpg"',
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
    }
    if_none_match = request.headers.get("if-none-match", "")
    candidates = [c.strip().removeprefix("W/").strip()
                  for c in if_none_match.split(",")]
    if etag in candidates or "*" in candidates:
        return Response(status_code=304, headers=headers)
    return Response(content=data, media_type="image/jpeg", headers=headers)
