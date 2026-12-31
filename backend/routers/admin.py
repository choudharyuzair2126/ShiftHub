"""
Admin panel API. Every endpoint requires the admin role (backend enforced,
not just hidden in the frontend). Every action is written to the audit log.
"""
import secrets
from datetime import datetime, timedelta, timezone
from typing import List, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, EmailStr, Field
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..database import get_db
from ..ratelimit import rate_limit
from ..deps import require_role
from ..models import (
    AdminAuditLog, Application, ContactMessage, Job, Notification, User,
    VerificationRequest, deadline_is_expired,
)
from ..schemas import (
    AdminApplicationOut, AdminDeleteUserRequest, AdminJobOut, AdminJobRejectRequest,
    AdminRejectRequest, AdminSuspendRequest,
    AdminUserDetailOut, AdminUserOut, AdminVerificationOverride, AdminVerificationSummary,
    AuditLogOut, ContactMessageOut, ContactReplyRequest, VerificationRequestOut,
)
from ..shift import normalize_shift
from ..config import get_settings
from ..services import verification_storage as storage
from ..services.account_deletion import UserAlreadyGone, delete_user_account
from ..services.interview_cleanup import (
    clear_interviews_for_job, clear_interviews_for_user,
)
from ..security import hash_password, hash_token, new_token
from ..services.email_service import (admin_invite_email, announcement_email,
                                      clean_header_value, contact_reply_email,
                                      email_pref, job_decision_email,
                                      reactivation_email, reset_email,
                                      send_email, suspension_email,
                                      verification_decision_email,
                                      verification_email)
from .auth import credential_clear_values
from ..services.cloudinary_service import fetch_resume_bytes
from .verification import request_out

router = APIRouter(prefix="/api/admin", tags=["admin"])


def audit(db: Session, admin: User, action: str, target_type: str,
          target_id: Optional[int], details: str = "") -> None:
    db.add(AdminAuditLog(
        admin_id=admin.id, action=action, target_type=target_type,
        target_id=target_id, details=details,
    ))


def notify(db: Session, user_id: int, title: str, content: str, type_: str = "admin") -> None:
    db.add(Notification(user_id=user_id, type=type_, title=title, content=content))


def _like(q: str) -> str:
    return "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _email_mismatch_for(msg: ContactMessage, db: Session,
                        registered: Optional[dict] = None) -> bool:
    """Snapshot taken at submission wins; only legacy rows (snapshot
    NULL) fall back to computing it live."""
    snapshot = getattr(msg, "email_mismatch", None)
    if snapshot is not None:
        return bool(snapshot)
    claimed = (msg.email or "").strip().lower()
    if msg.user_id:
        sender = db.get(User, msg.user_id)
        return bool(sender
                    and (sender.email or "").strip().lower() != claimed)
    if registered is not None:
        return claimed in registered
    return db.query(User.id).filter(
        func.lower(User.email) == claimed).first() is not None


def _queue_email(**kwargs) -> None:
    try:
        send_email(**kwargs)
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Admin-triggered email queue failed: "
              f"{type(e).__name__}: {e}")


@router.get("/stats", dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def stats(admin: User = Depends(require_role("admin")), db: Session = Depends(get_db)):
    def count(model, *conds):
        q = db.query(func.count(model.id))
        for c in conds:
            q = q.filter(c)
        return q.scalar() or 0

    return {
        "total_users": count(User),
        "students": count(User, User.role == "student"),
        "employers": count(User, User.role == "employer"),
        "admins": count(User, User.role == "admin"),
        "verified_users": count(User, User.verification_status == "verified"),
        "pending_verifications": count(VerificationRequest, VerificationRequest.status == "pending"),
        "suspended_users": count(User, User.is_suspended == True),  # noqa: E712
        "total_jobs": count(Job),
        "pending_jobs": count(Job, Job.moderation_status == "pending"),
        "active_jobs": count(Job, or_(Job.is_active == True, Job.is_active.is_(None)),  # noqa: E712
                             or_(Job.moderation_status == "approved",
                                 Job.moderation_status.is_(None),
                                 Job.moderation_status == "")),
        "total_applications": count(Application,
                                      Application.status != "withdrawn"),
        "unread_contact_messages": count(
            ContactMessage,
            or_(ContactMessage.is_read == False,  # noqa: E712
                ContactMessage.is_read.is_(None))),
    }


@router.get("/verifications", response_model=List[VerificationRequestOut],
            dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_verifications(status: str = "pending",
                       q: Optional[str] = None,
                       offset: int = Query(0, ge=0),
                       admin: User = Depends(require_role("admin")),
                       db: Session = Depends(get_db)):
    # 'uploading' requests are in-flight submissions whose files may not
    # exist yet — never show/action them in the admin queue.
    query = db.query(VerificationRequest).filter(VerificationRequest.status != "uploading")
    if status and status != "all":
        query = query.filter(VerificationRequest.status == status)
    if q:
        like = _like(q.strip())
        query = (query.join(User, VerificationRequest.user_id == User.id)
                 .filter(or_(
                     VerificationRequest.organization.ilike(like, escape="\\"),
                     VerificationRequest.registration_number.ilike(like, escape="\\"),
                     User.full_name.ilike(like, escape="\\"),
                     User.email.ilike(like, escape="\\"))))
    q = query
    rows = (q.order_by(VerificationRequest.created_at.desc(),
                       VerificationRequest.id.desc())
            .offset(offset).limit(200).all())
    return [request_out(r, db, enrich=True) for r in rows]


def _claim_review(request_id: int, admin: User, new_status: str, reason: str,
                  db: Session) -> VerificationRequest:
    """Atomically move a pending request to approved/rejected. If another
    admin (or a cancel) got there first, rowcount is 0 and we 400 instead
    of overwriting their decision."""
    result = db.execute(
        update(VerificationRequest)
        .where(VerificationRequest.id == request_id,
               VerificationRequest.status == "pending")
        .values(status=new_status, rejection_reason=reason,
                reviewed_by=admin.id, reviewed_at=datetime.utcnow())
    )
    if result.rowcount == 0:
        db.rollback()
        req = db.get(VerificationRequest, request_id)
        if not req:
            raise HTTPException(404, "Verification request not found")
        raise HTTPException(400, f"This request was already {req.status}")
    # NO commit here: caller adds user-status/notification/audit writes and
    # commits everything as ONE transaction, so a crash can't leave an
    # approved request with a still-pending user and no audit entry.
    db.flush()
    return db.get(VerificationRequest, request_id)


@router.post("/verifications/{request_id}/approve", response_model=VerificationRequestOut,
             dependencies=[Depends(rate_limit("admin-action", 300, per_user=True))])
def approve(request_id: int, admin: User = Depends(require_role("admin")),
            db: Session = Depends(get_db)):
    # Double-approve is idempotent (like reject): no duplicate
    # notification/audit/email for an already-approved request.
    existing = db.get(VerificationRequest, request_id)
    if existing is not None and existing.status == "approved":
        return request_out(existing, db, enrich=True)
    try:
        req = _claim_review(request_id, admin, "approved", "", db)
    except HTTPException:
        fresh = db.get(VerificationRequest, request_id)
        if fresh is not None and fresh.status == "approved":
            return request_out(fresh, db, enrich=True)
        raise
    user = db.get(User, req.user_id)
    email_to = email_name = None
    if user:
        user.verification_status = "verified"
        if req.role == "employer" and req.organization:
            user.company_name = req.organization
        notify(db, user.id, "Verification approved ✓",
               f"Your {req.role} verification for '{req.organization}' has been approved. "
               "You now have a verified badge on ShiftHub.", "verification")
        email_to, email_name = user.email, user.full_name
    audit(db, admin, "verification_approved", "verification_request", req.id,
          f"Approved {req.role} verification for user {req.user_id} ({req.organization})")
    organization = req.organization or ""
    db.commit()
    db.refresh(req)
    if email_to:  # essential mail: always sent, never pref-gated
        _queue_email(to=email_to, to_name=email_name,
                     subject="Verification approved ✓",
                     html=verification_decision_email(
                         email_name, True, organization))
    return request_out(req, db, enrich=True)


@router.post("/verifications/{request_id}/reject", response_model=VerificationRequestOut,
             dependencies=[Depends(rate_limit("admin-action", 300, per_user=True))])
def reject(request_id: int, data: AdminRejectRequest,
           admin: User = Depends(require_role("admin")),
           db: Session = Depends(get_db)):
    reason = (data.reason or "").strip()
    if len(reason) < 3:
        raise HTTPException(400, "A rejection reason of at least 3 characters is required")
    existing = db.get(VerificationRequest, request_id)
    if existing and existing.status == "rejected":
        if (existing.rejection_reason or "").strip() == reason:
            return request_out(existing, db, enrich=True)  # same reason: no-op
        claimed = db.execute(
            update(VerificationRequest)
            .where(VerificationRequest.id == request_id,
                   VerificationRequest.status == "rejected",
                   VerificationRequest.rejection_reason == existing.rejection_reason)
            .values(rejection_reason=reason, reviewed_by=admin.id,
                    reviewed_at=datetime.utcnow()))
        if claimed.rowcount == 0:
            db.rollback()
            raise HTTPException(409, "This request changed meanwhile; please reload")
        user = db.get(User, existing.user_id)
        email_to = email_name = None
        if user:
            user.verification_status = "rejected"
            notify(db, user.id, "Verification rejected",
                   f"Your verification request was rejected. Reason: {reason}. "
                   "You can submit again with clearer photos/documents.",
                   "verification")
            email_to, email_name = user.email, user.full_name
        audit(db, admin, "verification_rejected", "verification_request",
              existing.id,
              f"Updated rejection reason for user {existing.user_id}: {reason}")
        organization = existing.organization or ""
        db.commit()
        db.refresh(existing)
        if email_to:
            _queue_email(to=email_to, to_name=email_name,
                         subject="Verification not approved",
                         html=verification_decision_email(
                             email_name, False, organization, reason))
        return request_out(existing, db, enrich=True)
    req = _claim_review(request_id, admin, "rejected", reason, db)
    user = db.get(User, req.user_id)
    email_to = email_name = None
    if user:
        user.verification_status = "rejected"
        notify(db, user.id, "Verification rejected",
               f"Your verification request was rejected. Reason: {reason}. "
               "You can submit again with clearer photos/documents.", "verification")
        email_to, email_name = user.email, user.full_name
    audit(db, admin, "verification_rejected", "verification_request", req.id,
          f"Rejected {req.role} verification for user {req.user_id}: {reason}")
    organization = req.organization or ""
    db.commit()
    db.refresh(req)
    if email_to:  # essential mail: always sent, never pref-gated
        _queue_email(to=email_to, to_name=email_name,
                     subject="Verification not approved",
                     html=verification_decision_email(
                         email_name, False, organization, reason))
    return request_out(req, db, enrich=True)


@router.get("/users", response_model=List[AdminUserOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_users(q: Optional[str] = None, role: Optional[str] = None,
               status: Optional[str] = None,
               offset: int = Query(0, ge=0),
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    query = db.query(User)
    if role:
        query = query.filter(User.role == role)
    if status == "suspended":
        query = query.filter(User.is_suspended == True)  # noqa: E712
    elif status == "deactivated":
        query = query.filter(User.is_deactivated == True)  # noqa: E712
    elif status in ("verified", "pending", "rejected", "unverified"):
        query = query.filter(User.verification_status == status)
    if q:
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        query = query.filter(or_(User.full_name.ilike(like, escape="\\"), User.email.ilike(like, escape="\\"),
                                 User.company_name.ilike(like, escape="\\")))
    rows = (query.order_by(User.created_at.desc(), User.id.desc())
            .offset(offset).limit(200).all())
    out = []
    for u in rows:
        item = AdminUserOut.model_validate(u)
        item.jobs_count = db.query(func.count(Job.id)).filter(Job.employer_id == u.id).scalar() or 0
        item.applications_count = (
            db.query(func.count(Application.id)).filter(Application.student_id == u.id).scalar() or 0
        )
        out.append(item)
    return out


@router.get("/users/{user_id}", response_model=AdminUserDetailOut,
            dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def user_detail(user_id: int, admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    """Complete student/employer profile for the admin panel. Secrets
    (password hash, tokens) and the resume storage path are never in
    the payload — see AdminUserDetailOut."""
    u = db.get(User, user_id)
    if not u:
        raise HTTPException(404, "User not found")
    item = AdminUserDetailOut.model_validate(u)
    item.email_verified = bool(u.is_verified)
    item.has_resume = bool(u.resume_path)
    item.applications_count = (
        db.query(func.count(Application.id)).filter(Application.student_id == u.id).scalar() or 0
    )
    item.jobs_count = db.query(func.count(Job.id)).filter(Job.employer_id == u.id).scalar() or 0
    for status, attr in (("pending", "jobs_pending"), ("approved", "jobs_approved"),
                         ("rejected", "jobs_rejected")):
        cond = Job.moderation_status == status
        if status == "approved":  # legacy NULL/'' counts as approved
            cond = or_(cond, Job.moderation_status.is_(None),
                       Job.moderation_status == "")
        setattr(item, attr, db.query(func.count(Job.id))
                .filter(Job.employer_id == u.id, cond).scalar() or 0)
    latest = (db.query(VerificationRequest)
              .filter(VerificationRequest.user_id == u.id)
              .order_by(VerificationRequest.created_at.desc(), VerificationRequest.id.desc())
              .first())
    if latest:
        item.latest_verification = AdminVerificationSummary(
            status=latest.status or "", organization=latest.organization or "",
            document_type=latest.document_type or "", submitted_at=latest.created_at,
            note=("Upload in progress — not yet submitted for admin review"
                  if latest.status == "uploading" else ""))
    return item


@router.get("/users/{user_id}/resume",
            dependencies=[Depends(rate_limit("admin-resume", 60, per_user=True))])
def user_resume(user_id: int, admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    """Admin-only resume streaming, same guarded logic as the applicant
    endpoint: real type sniffed from bytes (DOCX downloads, PDF opens),
    storage link never sent to the browser."""
    u = db.get(User, user_id)
    if not u or not u.resume_path:
        raise HTTPException(404, "No resume uploaded")
    resume_path, target_id, admin_id = u.resume_path, u.id, admin.id
    db.close()  # M4: release session before network fetch
    try:
        data, ext = fetch_resume_bytes(resume_path)
    except Exception:
        raise HTTPException(502, "Could not load the resume right now")
    if not data:
        raise HTTPException(404, "No resume uploaded")
    db.add(AdminAuditLog(
        admin_id=admin_id, action="user_resume_viewed", target_type="user",
        target_id=target_id,
        details=f"Admin viewed resume of user {target_id}"))  # no email
    db.commit()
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


@router.patch("/users/{user_id}/suspend",
              dependencies=[Depends(rate_limit("admin-action", 300, per_user=True))])
def suspend_user(user_id: int, data: AdminSuspendRequest,
                 admin: User = Depends(require_role("admin")),
                 db: Session = Depends(get_db)):
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(404, "User not found")
    if user.id == admin.id:
        raise HTTPException(400, "You cannot suspend your own account")
    if user.role == "admin":
        raise HTTPException(400, "Admin accounts cannot be suspended")
    # Schema already enforces this (422); belt-and-braces so a reasonless
    # suspension can never slip through another call path.
    reason = (data.reason or "").strip()
    if data.suspended and len(reason) < 5:
        raise HTTPException(
            422, "A suspension reason of at least 5 characters is required "
                 "— it is emailed to the user")
    if bool(user.is_suspended) == bool(data.suspended):
        if not data.suspended:
            # Repeated reactivate still clears any lockout (H1) and any
            # stale suspension fields, but no duplicate email/audit for
            # a same-state call.
            user.failed_login_attempts = 0
            user.lockout_until = None
            user.suspension_reason = ""
            user.suspended_at = None
            db.commit()
        return {"ok": True, "is_suspended": bool(user.is_suspended),
                "suspension_reason": user.suspension_reason or "",
                "suspended_at": user.suspended_at}
    # Atomic claim: two admins acting at once — only one flips the state,
    # so only one email/notification/audit entry is produced.
    # Both transitions bump token_version: suspension revokes every
    # existing session (the user logs in again for limited access),
    # and reactivation revokes the limited token instead of silently
    # upgrading it — pre-suspension tokens never revive.
    values = (
        {"is_suspended": True, "suspension_reason": reason,
         "suspended_at": datetime.utcnow(),
         "token_version": func.coalesce(User.token_version, 0) + 1}
        if data.suspended else
        {"is_suspended": False, "suspension_reason": "",
         "suspended_at": None, "failed_login_attempts": 0,
         "lockout_until": None,
         "token_version": func.coalesce(User.token_version, 0) + 1}
    )
    claimed = db.execute(
        update(User)
        .where(User.id == user.id,
               func.coalesce(User.is_suspended, False) == (not data.suspended))
        .values(**values)
    )
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, user_id)
        if not fresh:
            raise HTTPException(404, "User not found")
        return {"ok": True, "is_suspended": bool(fresh.is_suspended),
                "suspension_reason": fresh.suspension_reason or "",
                "suspended_at": fresh.suspended_at}
    db.expire(user)  # reload claimed values
    if data.suspended:
        # Stranded interviews (own, or on an employer's jobs) are
        # cleared + students notified, in this same transaction.
        clear_interviews_for_user(
            db, user,
            "The account involved in this interview has been suspended.",
            actor=admin)
        notify(db, user.id, "Account suspended",
               f"Your account has been suspended. Reason: {reason}. "
               "You can log in with limited access to appeal or "
               "resubmit verification.")
    else:
        notify(db, user.id, "Account reactivated",
               "Your account has been reactivated. Welcome back to ShiftHub.")
    audit(db, admin, "user_suspended" if data.suspended else "user_reactivated",
          "user", user.id,
          f"Suspended user {user.id}. Reason: {reason}" if data.suspended
          else f"Reactivated user {user.id}")
    # Capture everything the email needs, commit first, then queue the
    # mail: a mail failure must never fail/roll back the suspension.
    email_to, email_name = user.email, user.full_name
    result = {"ok": True, "is_suspended": bool(user.is_suspended),
              "suspension_reason": user.suspension_reason or "",
              "suspended_at": user.suspended_at}
    db.commit()
    try:
        if data.suspended:
            contact_url = (get_settings().APP_BASE_URL or "").rstrip("/") + "/#/contact"
            send_email(
                to=email_to,
                subject="Your ShiftHub account has been suspended",
                html=suspension_email(email_name, reason, contact_url),
                to_name=email_name,
            )
        else:
            send_email(
                to=email_to,
                subject="Your ShiftHub account has been reactivated",
                html=reactivation_email(email_name),
                to_name=email_name,
            )
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Suspension email queue failed for user {user_id}: "
              f"{type(e).__name__}: {e}")
    return result


@router.delete("/users/{user_id}",
               dependencies=[Depends(rate_limit("admin-delete-user", 30,
                                                per_user=True))])
def delete_user(user_id: int,
                data: Optional[AdminDeleteUserRequest] = Body(default=None),
                admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    """Delete a student/employer account completely (shared cascade:
    counterparty notifications, jobs/applications/messages/saved jobs/
    verification files removed, contact + audit history detached).
    Optional reason is audit-logged and emailed to the deleted user.
    Admins cannot delete themselves or another admin."""
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(404, "User not found")
    if user.id == admin.id:
        raise HTTPException(400, "You cannot delete your own account")
    if user.role == "admin":
        raise HTTPException(403, "Admin accounts cannot be deleted")
    reason = (data.reason or "").strip() if data else ""
    try:
        result = delete_user_account(db, user_id, actor_admin=admin,
                                     reason=reason)
    except UserAlreadyGone:
        raise HTTPException(404, "User not found")
    except IntegrityError:
        # Concurrent self/admin delete race: clean 404/409, never 500.
        db.rollback()
        if db.get(User, user_id) is None:
            raise HTTPException(404, "User not found")
        raise HTTPException(
            409, "This user changed meanwhile. Please reload and retry.")
    return {"ok": True, "deleted_user_id": result["id"],
            "message": "User account deleted."}


@router.patch("/users/{user_id}/verification",
              dependencies=[Depends(rate_limit("admin-action", 300, per_user=True))])
def override_verification(user_id: int, data: AdminVerificationOverride,
                          admin: User = Depends(require_role("admin")),
                          db: Session = Depends(get_db)):
    if data.status not in ("verified", "unverified"):
        raise HTTPException(400, "Status must be 'verified' or 'unverified'")
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(404, "User not found")
    file_metas = []
    # Include in-flight 'uploading' requests: if we ignore them, the submit
    # can flip to pending afterwards and overwrite this override. The
    # submit flip is conditional on status='uploading', so cancelling the
    # row here makes the in-flight submit fail cleanly instead.
    pending = (
        db.query(VerificationRequest)
        .filter(VerificationRequest.user_id == user.id,
                VerificationRequest.status.in_(("pending", "uploading")))
        .first()
    )
    if not pending and (user.verification_status or "unverified") == data.status:
        return {"ok": True, "verification_status": user.verification_status}
    user.verification_status = data.status
    if pending:
        # An uploading request has incomplete files, so it can never be
        # approved — it is cancelled either way; only a real pending
        # request is approved by a 'verified' override.
        approve_it = data.status == "verified" and pending.status == "pending"
        claimed = db.execute(
            update(VerificationRequest)
            .where(VerificationRequest.id == pending.id,
                   VerificationRequest.status == pending.status)
            .values(status="approved" if approve_it else "cancelled",
                    reviewed_by=admin.id, reviewed_at=datetime.utcnow())
        )
        if claimed.rowcount:
            if approve_it and pending.role == "employer" and pending.organization:
                user.company_name = pending.organization
            if not approve_it:
                file_metas = [(vf.provider, vf.storage_key, vf.resource_type)
                              for vf in list(pending.files)]
                for vf in list(pending.files):
                    db.delete(vf)
        else:
            # State changed under us (submit flipped / user cancelled):
            # re-read and cancel whatever is now pending/uploading so the
            # override still wins, without approving incomplete files.
            db.expire(pending)
            if pending.status in ("pending", "uploading"):
                claimed = db.execute(
                    update(VerificationRequest)
                    .where(VerificationRequest.id == pending.id,
                           VerificationRequest.status == pending.status)
                    .values(status="cancelled", reviewed_by=admin.id,
                            reviewed_at=datetime.utcnow())
                )
                if claimed.rowcount:
                    file_metas = [(vf.provider, vf.storage_key, vf.resource_type)
                                  for vf in list(pending.files)]
                    for vf in list(pending.files):
                        db.delete(vf)
    notify(db, user.id, "Verification updated",
           f"An admin set your verification status to {data.status}.", "verification")
    audit(db, admin, "verification_override", "user", user.id, f"Set to {data.status}")
    email_to, email_name = user.email, user.full_name
    db.commit()
    if data.status == "verified":  # essential decision mail
        _queue_email(to=email_to, to_name=email_name,
                     subject="Verification approved ✓",
                     html=verification_decision_email(email_name, True))
    for provider, key, rtype in file_metas:  # storage cleanup after commit
        storage.delete_file(provider, key, rtype)
    return {"ok": True, "verification_status": user.verification_status}


@router.get("/jobs", response_model=List[AdminJobOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_jobs(q: Optional[str] = None,
              status: Optional[str] = None,
              offset: int = Query(0, ge=0),
              admin: User = Depends(require_role("admin")),
              db: Session = Depends(get_db)):
    query = db.query(Job)
    if status == "approved":
        query = query.filter(or_(Job.moderation_status == "approved",
                                 Job.moderation_status.is_(None),
                                 Job.moderation_status == ""))
    elif status in ("pending", "rejected"):
        query = query.filter(Job.moderation_status == status)
    if q:
        query = query.filter(Job.title.ilike("%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%", escape="\\"))
    rows = (query.order_by(Job.created_at.desc(), Job.id.desc())
            .offset(offset).limit(200).all())
    out = []
    for j in rows:
        item = AdminJobOut.model_validate(j)
        item.shift = normalize_shift(item.shift)  # legacy "5-9 PM" label
        item.employer_name = j.employer.full_name if j.employer else None
        item.company_name = j.employer.company_name if j.employer else None
        item.employer_email = j.employer.email if j.employer else None
        item.employer_verification_status = (
            (j.employer.verification_status or "unverified") if j.employer else "unverified"
        )
        item.applicant_count = (
            db.query(func.count(Application.id))
            .filter(Application.job_id == j.id,
                    Application.status != "withdrawn").scalar() or 0
        )
        out.append(item)
    return out


def _claim_moderation(job_id: int, new_status: str, reason: str,
                      db: Session) -> Job:
    """Atomically move a job to approved/rejected (M1), mirroring the
    verification-review claim: the UPDATE only lands if the status is
    still the one we read, so concurrent approve+reject has exactly one
    winner and the loser gets a clean 409 (404 if deleted meanwhile)."""
    job = db.get(Job, job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    current = job.moderation_status  # may be None/'' for legacy rows
    if (current or "approved") == new_status:
        if new_status == "rejected" and (job.rejection_reason or "").strip() != reason:
            pass  # fall through: update reason + re-notify (claimed=True)
        elif current != new_status:
            # Repair legacy NULL/'' to 'approved' on approve, silently
            # (job was already live; no duplicate notification/audit).
            db.execute(update(Job).where(Job.id == job_id,
                                         Job.moderation_status.is_(None)
                                         if current is None
                                         else Job.moderation_status == "")
                       .values(moderation_status="approved", rejection_reason=""))
            db.commit()
            return db.get(Job, job_id), False
        else:
            return job, False  # idempotent: already there, no re-notify
    cond = (Job.moderation_status.is_(None) if current is None
            else Job.moderation_status == current)
    if new_status == "rejected" and current == "rejected":
        # Only the caller that still sees the old reason wins.
        from sqlalchemy import and_
        cond = and_(cond, Job.rejection_reason == job.rejection_reason)
    result = db.execute(
        update(Job).where(Job.id == job_id, cond)
        .values(moderation_status=new_status, rejection_reason=reason)
    )
    if result.rowcount == 0:
        db.rollback()
        fresh = db.get(Job, job_id)
        if not fresh:
            raise HTTPException(404, "Job not found")
        if (fresh.moderation_status or "approved") == new_status:
            # Simultaneous same action: the other admin won, this call is
            # an idempotent success — but only the winner notified/audited.
            return fresh, False
        raise HTTPException(
            409, f"This job was already {fresh.moderation_status or 'approved'} "
                 f"by another admin action")
    db.flush()
    return db.get(Job, job_id), True


@router.post("/jobs/{job_id}/approve",
             dependencies=[Depends(rate_limit("admin-action", 300, per_user=True))])
def approve_job(job_id: int, admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    before = db.get(Job, job_id)
    if not before:
        raise HTTPException(404, "Job not found")
    job, claimed = _claim_moderation(job_id, "approved", "", db)
    if claimed:
        employer = db.get(User, job.employer_id)
        expired = deadline_is_expired(getattr(job, "deadline", None))
        closed = job.is_active is False
        hidden = bool(employer and (employer.is_suspended
                                    or getattr(employer,
                                               "is_deactivated", False)))
        live = not expired and not closed and not hidden
        if live:
            note = "It is now live for students."
        elif expired and closed:
            note = ("Its application deadline has passed and it is "
                    "currently closed, so it is not live for students. "
                    "Edit the deadline and reopen it to publish it.")
        elif expired:
            note = ("Its application deadline has passed, so it is not "
                    "live for students. Edit the deadline to publish it.")
        elif closed:
            note = ("It is currently closed, so students will see it "
                    "once you reopen it.")
        else:
            note = ("It will become visible to students once your "
                    "account is reactivated.")
        content = f"Your job '{job.title}' was approved. {note}"
        title = "Job published" if live else "Job approved"
        notify(db, job.employer_id, title, content, "job")
        if live:
            # Job alerts to matching students, same transaction
            # (deduped per student+job inside notify_job_alerts).
            from .jobs import notify_job_alerts
            notify_job_alerts(db, job, actor=admin)
        audit(db, admin, "job_approved", "job", job.id, job.title)
        employer_snapshot = (
            (employer.email, employer.full_name)
            if employer is not None
            and email_pref(employer, "application_updates") else None)
        job_title = job.title
        try:
            db.commit()
        except Exception:
            db.rollback()
            if not db.get(Job, job_id):
                raise HTTPException(404, "Job not found")
            raise
        if employer_snapshot:  # gated by application_updates pref
            _queue_email(
                to=employer_snapshot[0], to_name=employer_snapshot[1],
                subject=title,
                html=job_decision_email(employer_snapshot[1], job_title,
                                        True, live_note=note))
    return {"ok": True, "moderation_status": "approved"}


@router.post("/jobs/{job_id}/reject",
             dependencies=[Depends(rate_limit("admin-action", 300, per_user=True))])
def reject_job(job_id: int, data: AdminJobRejectRequest,
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    before = db.get(Job, job_id)
    if not before:
        raise HTTPException(404, "Job not found")
    reason = data.reason.strip()
    job, claimed = _claim_moderation(job_id, "rejected", reason, db)
    if claimed:
        clear_interviews_for_job(
            db, job,
            "This job was not approved by admin, so the interview "
            "cannot go ahead.",
            actor=admin)
        notify(db, job.employer_id, "Job not approved",
               f"Your job '{job.title}' was not approved. Reason: {reason}", "job")
        audit(db, admin, "job_rejected", "job", job.id, f"{job.title} — {reason}")
        employer = db.get(User, job.employer_id)
        employer_snapshot = (
            (employer.email, employer.full_name)
            if employer is not None
            and email_pref(employer, "application_updates") else None)
        job_title = job.title
        try:
            db.commit()
        except Exception:
            db.rollback()
            if not db.get(Job, job_id):
                raise HTTPException(404, "Job not found")
            raise
        if employer_snapshot:  # gated by application_updates pref
            _queue_email(
                to=employer_snapshot[0], to_name=employer_snapshot[1],
                subject="Job not approved",
                html=job_decision_email(employer_snapshot[1], job_title,
                                        False, reason=reason))
    return {"ok": True, "moderation_status": "rejected"}



@router.get("/applications", response_model=List[AdminApplicationOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_applications(offset: int = Query(0, ge=0),
                      admin: User = Depends(require_role("admin")),
                      db: Session = Depends(get_db)):
    rows = (db.query(Application)
            .order_by(Application.created_at.desc(), Application.id.desc())
            .offset(offset).limit(100).all())
    out = []
    for a in rows:
        item = AdminApplicationOut.model_validate(a)
        job = db.get(Job, a.job_id)
        student = db.get(User, a.student_id)
        item.job_title = job.title if job else None
        item.student_name = student.full_name if student else None
        if job:
            employer = db.get(User, job.employer_id)
            item.employer_name = employer.full_name if employer else None
        out.append(item)
    return out


@router.get("/audit-logs", response_model=List[AuditLogOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def audit_logs(q: Optional[str] = None,
               action: Optional[str] = None,
               offset: int = Query(0, ge=0),
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    query = db.query(AdminAuditLog)
    if action:
        query = query.filter(AdminAuditLog.action == action.strip())
    if q:
        like = _like(q.strip())
        query = query.filter(or_(
            AdminAuditLog.action.ilike(like, escape="\\"),
            AdminAuditLog.target_type.ilike(like, escape="\\"),
            AdminAuditLog.details.ilike(like, escape="\\")))
    rows = (query
            .order_by(AdminAuditLog.created_at.desc(), AdminAuditLog.id.desc())
            .offset(offset).limit(100).all())
    out = []
    for r in rows:
        item = AuditLogOut.model_validate(r)
        item.admin_name = r.admin.full_name if r.admin else None
        out.append(item)
    return out


@router.get("/contact-messages", response_model=List[ContactMessageOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_contact_messages(q: Optional[str] = None,
                          status: Optional[str] = None,
                          subject: Optional[str] = None,
                          offset: int = Query(0, ge=0),
                          admin: User = Depends(require_role("admin")),
                          db: Session = Depends(get_db)):
    """Filters: q (name/email/subject/message), status=unread|read,
    subject (exact, e.g. 'Report user' / 'Account suspension appeal')."""
    query = db.query(ContactMessage)
    if status == "unread":
        query = query.filter(or_(ContactMessage.is_read == False,  # noqa: E712
                                 ContactMessage.is_read.is_(None)))
    elif status == "read":
        query = query.filter(ContactMessage.is_read == True)  # noqa: E712
    if subject:
        query = query.filter(ContactMessage.subject == subject.strip())
    if q:
        like = _like(q.strip())
        query = query.filter(or_(
            ContactMessage.name.ilike(like, escape="\\"),
            ContactMessage.email.ilike(like, escape="\\"),
            ContactMessage.subject.ilike(like, escape="\\"),
            ContactMessage.message.ilike(like, escape="\\")))
    rows = (query
            .order_by(ContactMessage.created_at.desc(), ContactMessage.id.desc())
            .offset(offset).limit(200).all())
    # Impersonation flag: claimed email != logged-in sender's email, or an
    # anonymous sender claimed a registered user's email.
    emails = {(r.email or "").strip().lower() for r in rows}
    registered = {}
    if emails:
        for u in db.query(User).filter(func.lower(User.email).in_(emails)).all():
            registered.setdefault((u.email or "").strip().lower(), u.id)
    out = []
    for r in rows:
        item = ContactMessageOut.model_validate(r)
        # Snapshot at submission; live compute only for legacy rows.
        item.email_mismatch = _email_mismatch_for(r, db, registered)
        out.append(item)
    return out


@router.patch("/contact-messages/{message_id}/read",
              dependencies=[Depends(rate_limit("admin-contact-write", 300,
                                                per_user=True))])
def mark_contact_message_read(message_id: int,
                              admin: User = Depends(require_role("admin")),
                              db: Session = Depends(get_db)):
    msg = db.get(ContactMessage, message_id)
    if not msg:
        raise HTTPException(404, "Contact message not found")
    # Conditional claim: only one parallel caller writes the audit entry.
    claimed = db.execute(
        update(ContactMessage)
        .where(ContactMessage.id == message_id,
               or_(ContactMessage.is_read == False,  # noqa: E712
                   ContactMessage.is_read.is_(None)))
        .values(is_read=True))
    if claimed.rowcount:
        audit(db, admin, "contact_message_read", "contact_message", msg.id,
              f"{msg.subject} from {msg.email}")
        db.commit()
    else:
        db.rollback()
    return {"ok": True, "is_read": True}


@router.delete("/contact-messages/{message_id}",
               dependencies=[Depends(rate_limit("admin-contact-write", 300,
                                                 per_user=True))])
def delete_contact_message(message_id: int,
                           admin: User = Depends(require_role("admin")),
                           db: Session = Depends(get_db)):
    msg = db.get(ContactMessage, message_id)
    if not msg:
        raise HTTPException(404, "Contact message not found")
    subject, email = msg.subject, msg.email
    # Conditional bulk delete: a concurrent delete wins cleanly and
    # only the winner writes the audit entry (no 500 race).
    deleted = (db.query(ContactMessage)
               .filter(ContactMessage.id == message_id)
               .delete(synchronize_session=False))
    if not deleted:
        db.rollback()
        raise HTTPException(404, "Contact message not found")
    audit(db, admin, "contact_message_deleted", "contact_message",
          message_id, f"{subject} from {email}")
    db.commit()
    return {"ok": True}


@router.post("/contact-messages/{message_id}/reply",
             response_model=ContactMessageOut,
             dependencies=[Depends(rate_limit("admin-contact-reply", 30,
                                              per_user=True))])
def reply_contact_message(message_id: int, data: ContactReplyRequest,
                          admin: User = Depends(require_role("admin")),
                          db: Session = Depends(get_db)):
    """Reply to a Contact Us message by email. The latest reply is
    stored on the row (re-replying overwrites reply_text/replied_at/
    replied_by and emails again), the message is marked read, and the
    action is audit-logged. Reply + original text are HTML-escaped in
    the email."""
    msg = db.get(ContactMessage, message_id)
    if not msg:
        raise HTTPException(404, "Contact message not found")
    reply_text = data.reply_text.strip()
    msg.reply_text = reply_text
    msg.replied_at = datetime.utcnow()
    msg.replied_by = admin.id
    msg.is_read = True
    audit(db, admin, "contact_message_replied", "contact_message", msg.id,
          f"{msg.subject} from {msg.email}: {reply_text[:200]}")
    # Capture everything the email needs, commit first: a mail failure
    # must never fail/roll back the stored reply.
    to_email, to_name = msg.email, msg.name
    subject = "Re: " + (msg.subject or "Your message").replace("\r", " ").replace("\n", " ").strip()
    original = msg.message or ""
    db.commit()
    db.refresh(msg)
    item = ContactMessageOut.model_validate(msg)
    # Submission-time snapshot (legacy rows: live compute), matching
    # the list so the frontend can replace the row with this response.
    item.email_mismatch = _email_mismatch_for(msg, db)
    try:
        send_email(to=to_email, to_name=to_name, subject=subject,
                   html=contact_reply_email(to_name, reply_text, original))
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Contact reply email queue failed for message "
              f"{message_id}: {type(e).__name__}: {e}")
    return item


# ---------------------------------------------------------------------------
# Locked-out help, broadcast, admin management
# ---------------------------------------------------------------------------

def _target_user_or_404(user_id: int, db: Session) -> User:
    user = db.get(User, user_id)
    if user is None:
        raise HTTPException(404, "User not found")
    return user


@router.post("/users/{user_id}/send-password-reset",
             dependencies=[Depends(rate_limit("admin-account-help", 30,
                                              per_user=True))])
def send_password_reset(user_id: int,
                        admin: User = Depends(require_role("admin")),
                        db: Session = Depends(get_db)):
    """Email the user a fresh 30-minute password-reset link (locked-out
    help). Replaces any previous reset link; completing the reset
    invalidates other credential paths and clears lockout."""
    user = _target_user_or_404(user_id, db)
    token = new_token()
    user.reset_token = hash_token(token)
    user.reset_expires = (datetime.now(timezone.utc)
                          + timedelta(minutes=30))
    audit(db, admin, "password_reset_sent", "user", user.id,
          f"Admin sent a password-reset email to user {user.id}")
    email_to, email_name = user.email, user.full_name
    db.commit()
    link = f"{get_settings().APP_BASE_URL}/#/reset?token={token}"
    _queue_email(to=email_to, to_name=email_name,
                 subject="Reset your ShiftHub password",
                 html=reset_email(email_name, link))
    return {"ok": True,
            "message": "Password reset email sent. The link expires "
                       "in 30 minutes."}


@router.post("/users/{user_id}/resend-verification",
             dependencies=[Depends(rate_limit("admin-account-help", 30,
                                              per_user=True))])
def resend_verification_email(user_id: int,
                              admin: User = Depends(require_role("admin")),
                              db: Session = Depends(get_db)):
    """Email the user a fresh 24-hour email-verification link."""
    user = _target_user_or_404(user_id, db)
    if user.is_verified:
        raise HTTPException(400, "This user's email is already verified")
    token = new_token()
    user.verify_token = hash_token(token)
    user.verify_expires = (datetime.now(timezone.utc)
                           + timedelta(hours=24))
    audit(db, admin, "verification_email_resent", "user", user.id,
          f"Admin resent the verification email to user {user.id}")
    email_to, email_name = user.email, user.full_name
    db.commit()
    link = f"{get_settings().APP_BASE_URL}/#/verify?token={token}"
    _queue_email(to=email_to, to_name=email_name,
                 subject="Verify your ShiftHub account",
                 html=verification_email(email_name, link))
    return {"ok": True, "message": "Verification email sent."}


@router.post("/users/{user_id}/unlock",
             dependencies=[Depends(rate_limit("admin-account-help", 30,
                                              per_user=True))])
def unlock_user(user_id: int,
                admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    """Clear failed-login attempts/lockout so the user can log in
    again immediately (idempotent)."""
    user = _target_user_or_404(user_id, db)
    was_locked = bool(user.lockout_until
                      or (user.failed_login_attempts or 0) > 0)
    user.failed_login_attempts = 0
    user.lockout_until = None
    audit(db, admin, "account_unlocked", "user", user.id,
          f"Admin unlocked user {user.id} "
          f"({'was locked' if was_locked else 'was not locked'})")
    db.commit()
    return {"ok": True, "was_locked": was_locked,
            "message": "Account unlocked."}


class BroadcastRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=120)
    message: str = Field(min_length=1, max_length=2000)
    target: str = Field(default="all", max_length=20)


@router.post("/broadcast",
             dependencies=[Depends(rate_limit("admin-broadcast", 10,
                                              per_user=True))])
def broadcast_announcement(data: BroadcastRequest,
                           admin: User = Depends(require_role("admin")),
                           db: Session = Depends(get_db)):
    """Announcement to all/students/employers: in-app notification for
    every active recipient + email gated by each recipient's
    announcements pref. Suspended/deactivated accounts are skipped.
    The announcements toggle is therefore real: off = no email."""
    target = (data.target or "all").strip().lower()
    if target not in ("all", "students", "employers"):
        raise HTTPException(
            422, "Target must be 'all', 'students' or 'employers'")
    title = clean_header_value(data.title, 120)
    message = data.message.strip()
    if not title or not message:
        raise HTTPException(422, "Title and message are required")
    roles = (("student", "employer") if target == "all"
             else (target[:-1],))  # students->student, employers->employer
    recipients = (db.query(User)
                  .filter(User.role.in_(roles),
                          func.coalesce(User.is_suspended, False) == False,  # noqa: E712
                          func.coalesce(User.is_deactivated, False) == False)  # noqa: E712
                  .all())
    email_list = []
    for user in recipients:
        notify(db, user.id, title, message, "announcement")
        if user.is_verified and email_pref(user, "announcements"):
            email_list.append((user.email, user.full_name))
    audit(db, admin, "announcement_broadcast", "announcement", None,
          f"Broadcast to {target}: {title} "
          f"({len(recipients)} recipients, {len(email_list)} emails)")
    db.commit()
    for email_to, email_name in email_list:
        _queue_email(to=email_to, to_name=email_name, subject=title,
                     html=announcement_email(email_name, title, message))
    return {"ok": True, "target": target,
            "recipients": len(recipients),
            "notifications_created": len(recipients),
            "emails_queued": len(email_list),
            "emails_skipped": len(recipients) - len(email_list)}


@router.post("/users/{user_id}/promote",
             dependencies=[Depends(rate_limit("admin-manage", 30,
                                              per_user=True))])
def promote_to_admin(user_id: int,
                     admin: User = Depends(require_role("admin")),
                     db: Session = Depends(get_db)):
    """Promote a student/employer to admin. Revokes their sessions and
    credential links (an old JWT must not silently become an admin
    token); clears suspension/deactivation so the admin can function.
    Idempotent for existing admins."""
    user = _target_user_or_404(user_id, db)
    if user.role == "admin":
        return {"ok": True, "user_id": user_id, "role": "admin",
                "already_admin": True}
    values = credential_clear_values()
    values.update({
        "role": "admin", "is_verified": True,
        "verification_status": "verified",
        "is_suspended": False, "suspension_reason": "",
        "suspended_at": None, "is_deactivated": False,
        "failed_login_attempts": 0, "lockout_until": None,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        update(User)
        .where(User.id == user_id, User.role != "admin")
        .values(**values))
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, user_id)
        if fresh is not None and fresh.role == "admin":
            return {"ok": True, "user_id": user_id, "role": "admin",
                    "already_admin": True}
        raise HTTPException(404, "User not found")
    notify(db, user_id, "You are now an admin",
           "An admin promoted your account to admin. Please log in "
           "again to continue.")
    audit(db, admin, "admin_promoted", "user", user_id,
          f"Promoted user {user_id} to admin")
    db.commit()
    return {"ok": True, "user_id": user_id, "role": "admin",
            "already_admin": False}


class DemoteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: str = Field(default="student", max_length=20)


@router.post("/users/{user_id}/demote",
             dependencies=[Depends(rate_limit("admin-manage", 30,
                                              per_user=True))])
def demote_admin(user_id: int,
                 data: Optional[DemoteRequest] = Body(default=None),
                 admin: User = Depends(require_role("admin")),
                 db: Session = Depends(get_db)):
    """Demote an admin to student/employer. Cannot demote yourself or
    the last remaining admin. Revokes sessions/credential links and
    drops the verified badge (it was granted for the admin role)."""
    if user_id == admin.id:
        raise HTTPException(400, "You cannot demote your own account")
    new_role = ((data.role if data else "student") or "student").strip().lower()
    if new_role not in ("student", "employer"):
        raise HTTPException(422, "Role must be 'student' or 'employer'")
    user = _target_user_or_404(user_id, db)
    if user.role != "admin":
        raise HTTPException(400, "This user is not an admin")
    values = credential_clear_values()
    values.update({
        "role": new_role, "verification_status": "unverified",
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    admin_count = (select(func.count(User.id))
                   .where(User.role == "admin").scalar_subquery())
    claimed = db.execute(
        update(User)
        .where(User.id == user_id, User.role == "admin",
               admin_count > 1)
        .values(**values))
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, user_id)
        if fresh is None:
            raise HTTPException(404, "User not found")
        if fresh.role != "admin":
            raise HTTPException(400, "This user is not an admin")
        raise HTTPException(
            409, "Cannot demote the last remaining admin")
    notify(db, user_id, "Admin access removed",
           f"An admin changed your account role to {new_role}. "
           "Please log in again to continue.")
    audit(db, admin, "admin_demoted", "user", user_id,
          f"Demoted admin {user_id} to {new_role}")
    db.commit()
    return {"ok": True, "user_id": user_id, "role": new_role}


class CreateAdminRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: EmailStr
    full_name: str = Field(min_length=1, max_length=120)


@router.post("/admins",
             dependencies=[Depends(rate_limit("admin-manage", 10,
                                              per_user=True))])
def create_admin_account(data: CreateAdminRequest,
                         admin: User = Depends(require_role("admin")),
                         db: Session = Depends(get_db)):
    """Create a new admin account. No password is set by anyone: the
    account gets an unguessable random password hash plus a 24-hour
    set-password (reset-token) link emailed to the new admin."""
    email = str(data.email).strip().lower()
    clash = db.query(User.id).filter(
        or_(func.lower(User.email) == email,
            func.lower(func.coalesce(User.pending_email, "")) == email)
    ).first()
    if clash:
        raise HTTPException(409, "That email is already in use")
    token = new_token()
    user = User(
        email=email,
        password_hash=hash_password(secrets.token_urlsafe(32)),
        full_name=clean_header_value(data.full_name, 120),
        role="admin", city="", is_verified=True,
        verification_status="verified", is_suspended=False,
        is_deactivated=False, token_version=0,
        reset_token=hash_token(token),
        reset_expires=datetime.now(timezone.utc) + timedelta(hours=24),
    )
    db.add(user)
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "That email is already in use")
    audit(db, admin, "admin_created", "user", user.id,
          f"Created admin account {user.id} ({email})")
    new_id, email_name = user.id, user.full_name
    db.commit()
    link = f"{get_settings().APP_BASE_URL}/#/reset?token={token}"
    _queue_email(to=email, to_name=email_name,
                 subject="Your ShiftHub admin account",
                 html=admin_invite_email(email_name, link))
    return {"ok": True, "user_id": new_id, "email": email,
            "role": "admin",
            "message": "Admin account created. A set-password link "
                       "(valid 24 hours) was emailed to them."}
