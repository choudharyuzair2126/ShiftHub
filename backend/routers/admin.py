"""
Admin panel API. Every endpoint requires the admin role (backend enforced,
not just hidden in the frontend). Every action is written to the audit log.
"""
from datetime import datetime
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, or_, update
from sqlalchemy.orm import Session

from ..database import get_db
from ..deps import require_role
from ..models import (
    AdminAuditLog, Application, Job, Notification, User, VerificationRequest,
)
from ..schemas import (
    AdminApplicationOut, AdminJobOut, AdminJobRejectRequest, AdminRejectRequest, AdminSuspendRequest,
    AdminUserOut, AdminVerificationOverride, AuditLogOut, VerificationRequestOut,
)
from ..services import verification_storage as storage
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


@router.get("/stats")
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
        "active_jobs": count(Job, Job.is_active == True,  # noqa: E712
                             or_(Job.moderation_status == "approved",
                                 Job.moderation_status.is_(None))),
        "total_applications": count(Application),
    }


@router.get("/verifications", response_model=List[VerificationRequestOut])
def list_verifications(status: str = "pending",
                       admin: User = Depends(require_role("admin")),
                       db: Session = Depends(get_db)):
    # 'uploading' requests are in-flight submissions whose files may not
    # exist yet — never show/action them in the admin queue.
    q = db.query(VerificationRequest).filter(VerificationRequest.status != "uploading")
    if status and status != "all":
        q = q.filter(VerificationRequest.status == status)
    rows = q.order_by(VerificationRequest.created_at.desc()).limit(200).all()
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


@router.get("/users", response_model=List[AdminUserOut])
def list_users(q: Optional[str] = None, role: Optional[str] = None,
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    query = db.query(User)
    if role:
        query = query.filter(User.role == role)
    if q:
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        query = query.filter(or_(User.full_name.ilike(like, escape="\\"), User.email.ilike(like, escape="\\"),
                                 User.company_name.ilike(like, escape="\\")))
    rows = query.order_by(User.created_at.desc()).limit(200).all()
    out = []
    for u in rows:
        item = AdminUserOut.model_validate(u)
        item.jobs_count = db.query(func.count(Job.id)).filter(Job.employer_id == u.id).scalar() or 0
        item.applications_count = (
            db.query(func.count(Application.id)).filter(Application.student_id == u.id).scalar() or 0
        )
        out.append(item)
    return out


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
    user.is_suspended = data.suspended
    if data.suspended:
        notify(db, user.id, "Account suspended",
               (data.reason or "").strip() or "Your account has been suspended by an admin.")
    else:
        notify(db, user.id, "Account reactivated",
               "Your account has been reactivated. Welcome back to ShiftHub.")
    audit(db, admin, "user_suspended" if data.suspended else "user_reactivated",
          "user", user.id, (data.reason or "").strip())
    db.commit()
    return {"ok": True, "is_suspended": user.is_suspended}


@router.patch("/users/{user_id}/verification")
def override_verification(user_id: int, data: AdminVerificationOverride,
                          admin: User = Depends(require_role("admin")),
                          db: Session = Depends(get_db)):
    if data.status not in ("verified", "unverified"):
        raise HTTPException(400, "Status must be 'verified' or 'unverified'")
    user = db.get(User, user_id)
    if not user:
        raise HTTPException(404, "User not found")
    user.verification_status = data.status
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


@router.get("/jobs", response_model=List[AdminJobOut])
def list_jobs(q: Optional[str] = None,
              status: Optional[str] = None,
              admin: User = Depends(require_role("admin")),
              db: Session = Depends(get_db)):
    query = db.query(Job)
    if status in ("pending", "approved", "rejected"):
        query = query.filter(Job.moderation_status == status)
    if q:
        query = query.filter(Job.title.ilike("%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%", escape="\\"))
    rows = query.order_by(Job.created_at.desc()).limit(200).all()
    out = []
    for j in rows:
        item = AdminJobOut.model_validate(j)
        item.employer_name = j.employer.full_name if j.employer else None
        item.company_name = j.employer.company_name if j.employer else None
        item.employer_verification_status = (
            j.employer.verification_status if j.employer else "unverified"
        )
        item.applicant_count = (
            db.query(func.count(Application.id)).filter(Application.job_id == j.id).scalar() or 0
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
    current = job.moderation_status  # may be None for legacy rows
    if (current or "approved") == new_status:
        return job, False  # idempotent: already there, no re-notify
    cond = (Job.moderation_status.is_(None) if current is None
            else Job.moderation_status == current)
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
        if job.is_active and not (employer and employer.is_suspended):
            content = f"Your job '{job.title}' was approved and is now live for students."
        elif not job.is_active:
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


@router.patch("/jobs/{job_id}/toggle")
def toggle_job(job_id: int, admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    job = db.get(Job, job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    was_active = bool(job.is_active)
    result = db.execute(
        update(Job)
        .where(Job.id == job_id, Job.is_active == was_active)
        .values(is_active=not was_active)
    )
    if result.rowcount == 0:
        # A parallel toggle already flipped it; report current state
        # instead of flipping it back.
        db.rollback()
        db.refresh(job)
        return {"ok": True, "is_active": job.is_active}
    audit(db, admin, "job_closed" if was_active else "job_reopened",
          "job", job.id, job.title)
    db.commit()
    return {"ok": True, "is_active": not was_active}


@router.delete("/jobs/{job_id}")
def delete_job(job_id: int, admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    job = db.get(Job, job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    audit(db, admin, "job_deleted", "job", job.id, job.title)
    db.delete(job)
    db.commit()
    return {"ok": True}


@router.get("/applications", response_model=List[AdminApplicationOut])
def list_applications(admin: User = Depends(require_role("admin")),
                      db: Session = Depends(get_db)):
    rows = db.query(Application).order_by(Application.created_at.desc()).limit(100).all()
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


@router.get("/audit-logs", response_model=List[AuditLogOut])
def audit_logs(admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    rows = db.query(AdminAuditLog).order_by(AdminAuditLog.created_at.desc()).limit(100).all()
    out = []
    for r in rows:
        item = AuditLogOut.model_validate(r)
        item.admin_name = r.admin.full_name if r.admin else None
        out.append(item)
    return out
