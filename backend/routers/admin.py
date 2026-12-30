"""
Admin panel API. Every endpoint requires the admin role (backend enforced,
not just hidden in the frontend). Every action is written to the audit log.
"""
from datetime import datetime
from typing import List, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from fastapi.responses import Response
from sqlalchemy import func, or_, update
from sqlalchemy.orm import Session

from ..database import get_db
from ..ratelimit import rate_limit
from ..deps import require_role
from ..models import (
    AdminAuditLog, Application, ContactMessage, Job, Notification, User, VerificationRequest,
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
from ..services.email_service import (contact_reply_email, reactivation_email,
                                      send_email, suspension_email)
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
                       offset: int = Query(0, ge=0),
                       admin: User = Depends(require_role("admin")),
                       db: Session = Depends(get_db)):
    # 'uploading' requests are in-flight submissions whose files may not
    # exist yet — never show/action them in the admin queue.
    q = db.query(VerificationRequest).filter(VerificationRequest.status != "uploading")
    if status and status != "all":
        q = q.filter(VerificationRequest.status == status)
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


@router.post("/verifications/{request_id}/approve", response_model=VerificationRequestOut)
def approve(request_id: int, admin: User = Depends(require_role("admin")),
            db: Session = Depends(get_db)):
    req = _claim_review(request_id, admin, "approved", "", db)
    user = db.get(User, req.user_id)
    if user:
        user.verification_status = "verified"
        if req.role == "employer" and req.organization:
            user.company_name = req.organization
        notify(db, user.id, "Verification approved ✓",
               f"Your {req.role} verification for '{req.organization}' has been approved. "
               "You now have a verified badge on ShiftHub.", "verification")
    audit(db, admin, "verification_approved", "verification_request", req.id,
          f"Approved {req.role} verification for user {req.user_id} ({req.organization})")
    db.commit()
    db.refresh(req)
    return request_out(req, db, enrich=True)


@router.post("/verifications/{request_id}/reject", response_model=VerificationRequestOut)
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
        if user:
            user.verification_status = "rejected"
            notify(db, user.id, "Verification rejected",
                   f"Your verification request was rejected. Reason: {reason}. "
                   "You can submit again with clearer photos/documents.",
                   "verification")
        audit(db, admin, "verification_rejected", "verification_request",
              existing.id,
              f"Updated rejection reason for user {existing.user_id}: {reason}")
        db.commit()
        db.refresh(existing)
        return request_out(existing, db, enrich=True)
    req = _claim_review(request_id, admin, "rejected", reason, db)
    user = db.get(User, req.user_id)
    if user:
        user.verification_status = "rejected"
        notify(db, user.id, "Verification rejected",
               f"Your verification request was rejected. Reason: {reason}. "
               "You can submit again with clearer photos/documents.", "verification")
    audit(db, admin, "verification_rejected", "verification_request", req.id,
          f"Rejected {req.role} verification for user {req.user_id}: {reason}")
    db.commit()
    db.refresh(req)
    return request_out(req, db, enrich=True)


@router.get("/users", response_model=List[AdminUserOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_users(q: Optional[str] = None, role: Optional[str] = None,
               offset: int = Query(0, ge=0),
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    query = db.query(User)
    if role:
        query = query.filter(User.role == role)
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


@router.get("/users/{user_id}", response_model=AdminUserDetailOut)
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


@router.patch("/users/{user_id}/suspend")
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
    values = (
        {"is_suspended": True, "suspension_reason": reason,
         "suspended_at": datetime.utcnow()}
        if data.suspended else
        {"is_suspended": False, "suspension_reason": "",
         "suspended_at": None, "failed_login_attempts": 0,
         "lockout_until": None}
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
    return {"ok": True, "deleted_user_id": result["id"],
            "message": "User account deleted."}


@router.patch("/users/{user_id}/verification")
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
    db.commit()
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


@router.post("/jobs/{job_id}/approve")
def approve_job(job_id: int, admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    before = db.get(Job, job_id)
    if not before:
        raise HTTPException(404, "Job not found")
    job, claimed = _claim_moderation(job_id, "approved", "", db)
    if claimed:
        employer = db.get(User, job.employer_id)
        if job.is_active is not False and not (employer and employer.is_suspended):
            content = f"Your job '{job.title}' was approved and is now live for students."
        elif job.is_active is False:
            content = (f"Your job '{job.title}' was approved. It is currently "
                       f"closed, so students will see it once you reopen it.")
        else:
            content = (f"Your job '{job.title}' was approved. It will become "
                       f"visible to students once your account is reactivated.")
        notify(db, job.employer_id, "Job published", content, "job")
        audit(db, admin, "job_approved", "job", job.id, job.title)
        try:
            db.commit()
        except Exception:
            db.rollback()
            if not db.get(Job, job_id):
                raise HTTPException(404, "Job not found")
            raise
    return {"ok": True, "moderation_status": "approved"}


@router.post("/jobs/{job_id}/reject")
def reject_job(job_id: int, data: AdminJobRejectRequest,
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    before = db.get(Job, job_id)
    if not before:
        raise HTTPException(404, "Job not found")
    reason = data.reason.strip()
    job, claimed = _claim_moderation(job_id, "rejected", reason, db)
    if claimed:
        notify(db, job.employer_id, "Job not approved",
               f"Your job '{job.title}' was not approved. Reason: {reason}", "job")
        audit(db, admin, "job_rejected", "job", job.id, f"{job.title} — {reason}")
        try:
            db.commit()
        except Exception:
            db.rollback()
            if not db.get(Job, job_id):
                raise HTTPException(404, "Job not found")
            raise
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
def audit_logs(offset: int = Query(0, ge=0),
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    rows = (db.query(AdminAuditLog)
            .order_by(AdminAuditLog.created_at.desc(), AdminAuditLog.id.desc())
            .offset(offset).limit(100).all())
    out = []
    for r in rows:
        item = AuditLogOut.model_validate(r)
        item.admin_name = r.admin.full_name if r.admin else None
        out.append(item)
    return out


@router.get("/contact-messages", response_model=List[ContactMessageOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_contact_messages(offset: int = Query(0, ge=0),
                          admin: User = Depends(require_role("admin")),
                          db: Session = Depends(get_db)):
    rows = (db.query(ContactMessage)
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
        claimed = (r.email or "").strip().lower()
        if r.user_id:
            sender = db.get(User, r.user_id)
            item.email_mismatch = bool(
                sender and (sender.email or "").strip().lower() != claimed)
        else:
            item.email_mismatch = claimed in registered
        out.append(item)
    return out


@router.patch("/contact-messages/{message_id}/read")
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


@router.delete("/contact-messages/{message_id}")
def delete_contact_message(message_id: int,
                           admin: User = Depends(require_role("admin")),
                           db: Session = Depends(get_db)):
    msg = db.get(ContactMessage, message_id)
    if not msg:
        raise HTTPException(404, "Contact message not found")
    audit(db, admin, "contact_message_deleted", "contact_message", msg.id,
          f"{msg.subject} from {msg.email}")
    db.delete(msg)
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
    # Same impersonation flag the list computes, so the frontend can
    # replace the row with this response.
    claimed = (msg.email or "").strip().lower()
    if msg.user_id:
        sender = db.get(User, msg.user_id)
        item.email_mismatch = bool(
            sender and (sender.email or "").strip().lower() != claimed)
    else:
        item.email_mismatch = db.query(User.id).filter(
            func.lower(User.email) == claimed).first() is not None
    try:
        send_email(to=to_email, to_name=to_name, subject=subject,
                   html=contact_reply_email(to_name, reply_text, original))
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Contact reply email queue failed for message "
              f"{message_id}: {type(e).__name__}: {e}")
    return item
