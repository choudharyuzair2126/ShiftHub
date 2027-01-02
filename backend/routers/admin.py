"""
Admin panel API. Every endpoint requires the admin role (backend enforced,
not just hidden in the frontend). Every action is written to the audit log.
"""
from datetime import datetime, timedelta, timezone
from typing import List, Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response
from pydantic import (BaseModel, ConfigDict, EmailStr, Field,
                      ValidationError, field_validator)
from sqlalchemy import exists, func, insert, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload, selectinload

from ..database import get_db
from ..ratelimit import rate_limit
from ..deps import require_role
from ..models import (
    AdminAuditLog, Application, ContactMessage, Job, Notification,
    PendingAiAction, User, VerificationFile, VerificationRequest,
    deadline_is_expired,
)
from ..schemas import (
    AdminApplicationOut, AdminDeleteUserRequest, AdminJobApproveRequest,
    AdminJobOut, AdminJobRejectRequest,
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
from ..services.email_service import (admin_demoted_email,
                                      admin_invite_email, announcement_email,
                                      clean_header_value, contact_reply_email,
                                      email_pref, job_decision_email,
                                      reactivation_email, reset_email,
                                      send_email, suspension_email,
                                      verification_decision_email,
                                      verification_email)
from ..services.cloudinary_service import fetch_resume_bytes
from .verification import request_out

router = APIRouter(prefix="/api/admin", tags=["admin"])

# Moderation review versions this process has shown each admin, keyed
# (admin_id, job_id) -> Job.moderation_version at list-fetch time. The
# current frontend approves with an empty body, so the server remembers
# what the admin actually reviewed: if the employer edits the job in
# between (bumping moderation_version), approve/reject 409s with
# "reload" instead of publishing unreviewed content. Clients may also
# echo expected_moderation_version explicitly, which always wins.
# Bounded; a missing entry (restart / other worker / direct API call)
# falls back to the status-only claim, never worse than before.
_seen_moderation: dict = {}


def _remember_seen(admin_id, rows):
    if len(_seen_moderation) > 5000:
        _seen_moderation.clear()
    for j in rows:
        _seen_moderation[(admin_id, j.id)] = j.moderation_version or 0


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


def _queue_email(**kwargs) -> bool:
    """Queue one email; True only if it actually entered the bounded
    send queue (False = dropped, e.g. queue full). Callers that report
    counts (broadcast) must use this, not the intended count."""
    try:
        return bool(send_email(**kwargs))
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Admin-triggered email queue failed: "
              f"{type(e).__name__}: {e}")
        return False


def _lock_state(user: User):
    """(is_locked, locked_until) for the admin LOCKED badge. Locked
    only while lockout_until is in the future; an expired timestamp
    left on the row is not a lock. DB datetimes are naive UTC."""
    until = getattr(user, "lockout_until", None)
    if until is None:
        return False, None
    aware = until if until.tzinfo else until.replace(tzinfo=timezone.utc)
    if aware > datetime.now(timezone.utc):
        return True, until
    return False, None


# --- Admin list pagination contract -------------------------------------
# Every admin list accepts ?limit=&offset=. limit is capped per list
# (default = the historical cap when omitted). When the caller passes
# limit explicitly, the response is an envelope
#   {"items": [...], "has_more": bool, "total": int,
#    "limit": int, "offset": int}
# Without limit, the historical bare JSON list is returned (existing
# callers/tests). Both shapes carry X-Has-More / X-Total-Count headers.
def _page(query, limit, offset, default_limit, max_limit):
    """Apply limit/offset in SQL (fetching one extra row to know
    has_more) and return (rows, has_more, total, effective_limit)."""
    effective = default_limit if limit is None else max(1, min(limit, max_limit))
    total = query.order_by(None).count()
    rows = query.offset(offset).limit(effective + 1).all()
    return rows[:effective], len(rows) > effective, total, effective


def _page_response(items, limit, offset, has_more, total, effective):
    headers = {"X-Has-More": "true" if has_more else "false",
               "X-Total-Count": str(total)}
    if limit is None:  # legacy bare-list shape
        return JSONResponse(content=jsonable_encoder(items), headers=headers)
    return JSONResponse(
        content=jsonable_encoder({
            "items": items, "has_more": has_more, "total": total,
            "limit": effective, "offset": offset}),
        headers=headers)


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
                       limit: Optional[int] = Query(None, ge=1),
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
    rows, has_more, total, effective = _page(
        query.options(selectinload(VerificationRequest.files))
        .order_by(VerificationRequest.created_at.desc(),
                  VerificationRequest.id.desc()),
        limit, offset, default_limit=200, max_limit=200)
    # Batch the enrich lookups (was one user query + one files query
    # per row).
    users = {}
    if rows:
        users = {u.id: u for u in db.query(User).filter(
            User.id.in_({r.user_id for r in rows})).all()}
    items = [request_out(r, db, enrich=True, user=users.get(r.user_id))
             for r in rows]
    return _page_response(items, limit, offset, has_more, total, effective)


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
                         email_name, True, organization), essential=True)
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
        # Only the user's LATEST request drives their status: updating
        # the reason on an old rejected request must not downgrade a
        # user who has since been verified (or has a newer request
        # pending), nor re-notify/email them about the stale decision.
        # The NOT EXISTS is inside the UPDATE itself, so a new request
        # submitted between the check and the write cannot be stomped
        # back to 'rejected' while it is pending.
        newer = exists(select(1).where(
            VerificationRequest.user_id == existing.user_id,
            VerificationRequest.id > existing.id))
        status_claimed = db.execute(
            update(User)
            .where(User.id == existing.user_id, ~newer)
            .values(verification_status="rejected"))
        if user and status_claimed.rowcount:
            db.expire(user, ["verification_status"])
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
                             email_name, False, organization, reason), essential=True)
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
                         email_name, False, organization, reason), essential=True)
    return request_out(req, db, enrich=True)


@router.get("/users", response_model=List[AdminUserOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_users(q: Optional[str] = None, role: Optional[str] = None,
               status: Optional[str] = None,
               limit: Optional[int] = Query(None, ge=1),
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
    rows, has_more, total, effective = _page(
        query.order_by(User.created_at.desc(), User.id.desc()),
        limit, offset, default_limit=200, max_limit=200)
    # Batched counts for the page (was 2 queries per row: up to 400
    # queries for a 200-row page).
    job_counts, app_counts = {}, {}
    if rows:
        ids = [u.id for u in rows]
        job_counts = {uid: n for uid, n in db.query(
            Job.employer_id, func.count(Job.id))
            .filter(Job.employer_id.in_(ids))
            .group_by(Job.employer_id).all()}
        app_counts = {uid: n for uid, n in db.query(
            Application.student_id, func.count(Application.id))
            .filter(Application.student_id.in_(ids))
            .group_by(Application.student_id).all()}
    out = []
    for u in rows:
        item = AdminUserOut.model_validate(u)
        item.is_primary_admin = bool(getattr(u, "is_primary_admin", False))
        item.is_locked, item.locked_until = _lock_state(u)
        item.jobs_count = job_counts.get(u.id, 0)
        item.applications_count = app_counts.get(u.id, 0)
        out.append(item)
    return _page_response(out, limit, offset, has_more, total, effective)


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
    item.is_primary_admin = bool(getattr(u, "is_primary_admin", False))
    item.is_locked, item.locked_until = _lock_state(u)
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
            # a same-state call. Conditional on still being unsuspended:
            # a suspension landing meanwhile must not have its reason
            # wiped while is_suspended stays True.
            cleared = db.execute(
                update(User)
                .where(User.id == user.id,
                       func.coalesce(User.is_suspended, False) == False)  # noqa: E712
                .values(failed_login_attempts=0, lockout_until=None,
                        suspension_reason="", suspended_at=None))
            db.commit()
            if not cleared.rowcount:
                fresh = db.get(User, user_id, populate_existing=True)
                if not fresh:
                    raise HTTPException(404, "User not found")
                return {"ok": True,
                        "is_suspended": bool(fresh.is_suspended),
                        "suspension_reason": fresh.suspension_reason or "",
                        "suspended_at": fresh.suspended_at}
            db.expire(user)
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
        # A pending AI-action proposal must not survive suspension
        # and execute after a quick reactivation.
        db.query(PendingAiAction).filter(
            PendingAiAction.user_id == user.id,
            PendingAiAction.status == "pending").update(
                {"status": "cancelled"}, synchronize_session=False)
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
    elif getattr(user, "is_deactivated", False):
        # Suspension lifted but the user paused the account themselves:
        # do not promise normal login — they must reactivate first.
        notify(db, user.id, "Suspension lifted",
               "Your suspension has been lifted. Your account is "
               "still deactivated, so log in and choose Reactivate "
               "to come back to ShiftHub.")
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
    email_deactivated = bool(getattr(user, "is_deactivated", False))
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
                to_name=email_name, essential=True,
            )
        else:
            send_email(
                to=email_to,
                subject=("Your ShiftHub suspension has been lifted"
                         if email_deactivated else
                         "Your ShiftHub account has been reactivated"),
                html=reactivation_email(email_name,
                                        deactivated=email_deactivated),
                to_name=email_name, essential=True,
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
    # Essential decision mail either way: losing the verified badge by
    # admin override must not be silent.
    if data.status == "verified":
        _queue_email(to=email_to, to_name=email_name,
                     subject="Verification approved ✓",
                     html=verification_decision_email(email_name, True), essential=True)
    else:
        _queue_email(
            to=email_to, to_name=email_name,
            subject="Your ShiftHub verification was removed",
            html=verification_decision_email(
                email_name, False, "",
                "An admin removed your verified status. You can "
                "submit verification again from your account."), essential=True)
    for provider, key, rtype in file_metas:  # storage cleanup after commit
        storage.delete_file(provider, key, rtype)
    return {"ok": True, "verification_status": user.verification_status}


@router.get("/jobs", response_model=List[AdminJobOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_jobs(q: Optional[str] = None,
              status: Optional[str] = None,
              limit: Optional[int] = Query(None, ge=1),
              offset: int = Query(0, ge=0),
              admin: User = Depends(require_role("admin")),
              db: Session = Depends(get_db)):
    query = db.query(Job).options(joinedload(Job.employer))
    if status == "approved":
        query = query.filter(or_(Job.moderation_status == "approved",
                                 Job.moderation_status.is_(None),
                                 Job.moderation_status == ""))
    elif status in ("pending", "rejected"):
        query = query.filter(Job.moderation_status == status)
    if q:
        like = _like(q.strip())
        query = (query.join(User, Job.employer_id == User.id)
                 .filter(or_(Job.title.ilike(like, escape="\\"),
                             Job.city.ilike(like, escape="\\"),
                             User.full_name.ilike(like, escape="\\"),
                             User.company_name.ilike(like, escape="\\"),
                             User.email.ilike(like, escape="\\"))))
    rows, has_more, total, effective = _page(
        query.order_by(Job.created_at.desc(), Job.id.desc()),
        limit, offset, default_limit=200, max_limit=200)
    # applicant_count uses THE shared definition (jobs.py
    # _applicant_count_query): non-withdrawn applications from
    # students neither suspended nor deactivated — batched for the
    # page instead of one query per row.
    counts = {}
    if rows:
        counts = {job_id: n for job_id, n in
                  db.query(Application.job_id,
                           func.count(Application.id))
                  .join(User, Application.student_id == User.id)
                  .filter(Application.job_id.in_([j.id for j in rows]),
                          Application.status != "withdrawn",
                          or_(User.is_suspended == False,  # noqa: E712
                              User.is_suspended.is_(None)),
                          or_(User.is_deactivated == False,  # noqa: E712
                              User.is_deactivated.is_(None)))
                  .group_by(Application.job_id).all()}
    _remember_seen(admin.id, rows)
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
        item.applicant_count = counts.get(j.id, 0)
        out.append(item)
    return _page_response(out, limit, offset, has_more, total, effective)


def _claim_moderation(job_id: int, new_status: str, reason: str,
                      db: Session, expected_version=None,
                      admin_id=None) -> Job:
    """Atomically move a job to approved/rejected (M1), mirroring the
    verification-review claim: the UPDATE only lands if the status is
    still the one we read, so concurrent approve+reject has exactly one
    winner and the loser gets a clean 409 (404 if deleted meanwhile)."""
    job = db.get(Job, job_id, populate_existing=True)
    if not job:
        raise HTTPException(404, "Job not found")
    if expected_version is None and admin_id is not None:
        expected_version = _seen_moderation.get((admin_id, job_id))
    if (expected_version is not None
            and (job.moderation_version or 0) != expected_version):
        # Employer edited the content after this admin reviewed it:
        # never publish/reject a version nobody reviewed.
        raise HTTPException(
            409, "This job was edited after you reviewed it. "
                 "Please reload the list and review the new version.")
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
    if expected_version is not None:
        from sqlalchemy import and_ as _and
        cond = _and(cond, func.coalesce(Job.moderation_version, 0)
                    == expected_version)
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
        if (expected_version is not None
                and (fresh.moderation_version or 0) != expected_version):
            raise HTTPException(
                409, "This job was edited after you reviewed it. "
                     "Please reload the list and review the new version.")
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
def approve_job(job_id: int,
                data: AdminJobApproveRequest = Body(default=None),
                admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    before = db.get(Job, job_id)
    if not before:
        raise HTTPException(404, "Job not found")
    job, claimed = _claim_moderation(
        job_id, "approved", "", db,
        expected_version=(data.expected_moderation_version
                          if data else None),
        admin_id=admin.id)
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
    job, claimed = _claim_moderation(
        job_id, "rejected", reason, db,
        expected_version=data.expected_moderation_version,
        admin_id=admin.id)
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
def list_applications(q: Optional[str] = None,
                      status: Optional[str] = None,
                      limit: Optional[int] = Query(None, ge=1),
                      offset: int = Query(0, ge=0),
                      admin: User = Depends(require_role("admin")),
                      db: Session = Depends(get_db)):
    """q searches student name/email, employer name/company/email and
    job title/city; status filters the application status exactly."""
    from sqlalchemy.orm import aliased
    query = db.query(Application)
    if status:
        query = query.filter(Application.status == status.strip())
    if q:
        like = _like(q.strip())
        student = aliased(User)
        employer = aliased(User)
        query = (query
                 .join(Job, Application.job_id == Job.id)
                 .join(student, Application.student_id == student.id)
                 .join(employer, Job.employer_id == employer.id)
                 .filter(or_(
                     student.full_name.ilike(like, escape="\\"),
                     student.email.ilike(like, escape="\\"),
                     employer.full_name.ilike(like, escape="\\"),
                     employer.company_name.ilike(like, escape="\\"),
                     employer.email.ilike(like, escape="\\"),
                     Job.title.ilike(like, escape="\\"),
                     Job.city.ilike(like, escape="\\"))))
    rows, has_more, total, effective = _page(
        query.order_by(Application.created_at.desc(), Application.id.desc()),
        limit, offset, default_limit=100, max_limit=200)
    # Batch job/student/employer lookups (was 3 queries per row).
    jobs = {j.id: j for j in db.query(Job).filter(
        Job.id.in_({a.job_id for a in rows})).all()} if rows else {}
    people_ids = ({a.student_id for a in rows}
                  | {j.employer_id for j in jobs.values()})
    people = {u.id: u for u in db.query(User).filter(
        User.id.in_(people_ids)).all()} if people_ids else {}
    out = []
    for a in rows:
        item = AdminApplicationOut.model_validate(a)
        job = jobs.get(a.job_id)
        student = people.get(a.student_id)
        item.job_title = job.title if job else None
        item.student_name = student.full_name if student else None
        if job:
            employer = people.get(job.employer_id)
            item.employer_name = employer.full_name if employer else None
        out.append(item)
    return _page_response(out, limit, offset, has_more, total, effective)


@router.get("/audit-logs", response_model=List[AuditLogOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def audit_logs(q: Optional[str] = None,
               action: Optional[str] = None,
               limit: Optional[int] = Query(None, ge=1),
               offset: int = Query(0, ge=0),
               admin: User = Depends(require_role("admin")),
               db: Session = Depends(get_db)):
    query = db.query(AdminAuditLog).options(joinedload(AdminAuditLog.admin))
    if action:
        query = query.filter(AdminAuditLog.action == action.strip())
    if q:
        like = _like(q.strip())
        query = (query.outerjoin(User, AdminAuditLog.admin_id == User.id)
                 .filter(or_(
                     AdminAuditLog.action.ilike(like, escape="\\"),
                     AdminAuditLog.target_type.ilike(like, escape="\\"),
                     AdminAuditLog.details.ilike(like, escape="\\"),
                     User.full_name.ilike(like, escape="\\"),
                     User.email.ilike(like, escape="\\"))))
    rows, has_more, total, effective = _page(
        query.order_by(AdminAuditLog.created_at.desc(),
                       AdminAuditLog.id.desc()),
        limit, offset, default_limit=100, max_limit=200)
    out = []
    for r in rows:
        item = AuditLogOut.model_validate(r)
        item.admin_name = r.admin.full_name if r.admin else None
        out.append(item)
    return _page_response(out, limit, offset, has_more, total, effective)


@router.get("/contact-messages", response_model=List[ContactMessageOut], dependencies=[Depends(rate_limit("admin-list", 600, per_user=True))])
def list_contact_messages(q: Optional[str] = None,
                          status: Optional[str] = None,
                          subject: Optional[str] = None,
                          filter: Optional[str] = None,
                          limit: Optional[int] = Query(None, ge=1),
                          offset: int = Query(0, ge=0),
                          admin: User = Depends(require_role("admin")),
                          db: Session = Depends(get_db)):
    """Filters: q (name/email/subject/message), status=unread|read,
    subject (exact, e.g. 'Report user' / 'Account suspension appeal').
    filter is an alias the frontend sends: 'unread'/'read' mean status,
    any other value is treated as an exact subject. Explicit
    status/subject win over filter."""
    if filter:
        f = filter.strip()
        if f in ("unread", "read"):
            status = status or f
        elif f and f != "all":
            subject = subject or f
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
    rows, has_more, total, effective = _page(
        query.order_by(ContactMessage.created_at.desc(),
                       ContactMessage.id.desc()),
        limit, offset, default_limit=200, max_limit=200)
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
    return _page_response(out, limit, offset, has_more, total, effective)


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
    # Claim on the reply snapshot we read: a parallel reply (or a
    # delete) landing first wins cleanly with a 409/404 instead of
    # two emails going out with only the last stored, or a stale-data
    # 500. Re-replying sequentially still overwrites as before.
    old_reply, old_replied_at = msg.reply_text, msg.replied_at
    claimed = db.execute(
        update(ContactMessage)
        .where(ContactMessage.id == message_id,
               func.coalesce(ContactMessage.reply_text, "")
               == (old_reply or ""),
               (ContactMessage.replied_at.is_(None)
                if old_replied_at is None
                else ContactMessage.replied_at == old_replied_at))
        .values(reply_text=reply_text, replied_at=datetime.utcnow(),
                replied_by=admin.id, is_read=True))
    if not claimed.rowcount:
        db.rollback()
        if not db.get(ContactMessage, message_id):
            raise HTTPException(404, "Contact message not found")
        raise HTTPException(
            409, "This message was just replied to. Please reload.")
    db.expire(msg)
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
                   html=contact_reply_email(to_name, reply_text, original), essential=True)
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


def _locked_out_help_target(user_id: int, admin: User, db: Session) -> User:
    """Locked-out help (reset / verification resend / unlock) is for
    student/employer accounts only. It must never be usable against
    another admin (that would let one admin reset another admin's
    password and take over the account) nor against yourself (use
    the normal forgot-password / account flows for your own)."""
    user = _target_user_or_404(user_id, db)
    if user.id == admin.id:
        raise HTTPException(
            403, "You cannot use locked-out help on your own account. "
                 "Use Forgot password or your account settings instead.")
    if user.role == "admin":
        raise HTTPException(
            403, "Locked-out help cannot be used on another admin "
                 "account.")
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
    user = _locked_out_help_target(user_id, admin, db)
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
                 html=reset_email(email_name, link), essential=True)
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
    user = _locked_out_help_target(user_id, admin, db)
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
                 html=verification_email(email_name, link), essential=True)
    return {"ok": True, "message": "Verification email sent."}


@router.post("/users/{user_id}/unlock",
             dependencies=[Depends(rate_limit("admin-account-help", 30,
                                              per_user=True))])
def unlock_user(user_id: int,
                admin: User = Depends(require_role("admin")),
                db: Session = Depends(get_db)):
    """Clear failed-login attempts/lockout so the user can log in
    again immediately (idempotent)."""
    user = _locked_out_help_target(user_id, admin, db)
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


@router.post("/users/{user_id}/demote",
             dependencies=[Depends(rate_limit("admin-demote", 10,
                                              per_user=True))])
def demote_admin(user_id: int,
                 admin: User = Depends(require_role("admin")),
                 db: Session = Depends(get_db)):
    """Remove admin access from a panel-created admin. ONLY the
    primary admin (the env-seeded account, is_primary_admin) may do
    this — other admins get 403. The primary admin can never be
    demoted (including by themselves). The account continues as a
    student: email stays verified, identity verification resets to
    unverified, and token_version bumps so every existing session is
    revoked immediately. There is deliberately no promote endpoint:
    admins are created only from the panel (email + password)."""
    if not getattr(admin, "is_primary_admin", False):
        raise HTTPException(
            403, "Only the primary admin can remove admin access.")
    user = _target_user_or_404(user_id, db)
    if user.id == admin.id:
        raise HTTPException(
            400, "You cannot demote your own account.")
    if getattr(user, "is_primary_admin", False):
        raise HTTPException(
            403, "The primary admin cannot be demoted.")
    if user.role != "admin":
        raise HTTPException(400, "This user is not an admin.")
    # Atomic claim on role='admin' (and not primary): a concurrent
    # demote/delete loses cleanly instead of double-notifying.
    claimed = db.execute(
        update(User)
        .where(User.id == user.id, User.role == "admin",
               func.coalesce(User.is_primary_admin, False) == False)  # noqa: E712
        .values(role="student", verification_status="unverified",
                is_primary_admin=False,
                token_version=func.coalesce(User.token_version, 0) + 1))
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, user_id)
        if fresh is None:
            raise HTTPException(404, "User not found")
        raise HTTPException(
            409, "This account changed meanwhile. Please reload.")
    db.query(PendingAiAction).filter(
        PendingAiAction.user_id == user.id,
        PendingAiAction.status == "pending").update(
            {"status": "cancelled"}, synchronize_session=False)
    notify(db, user.id, "Admin access removed",
           "The primary admin has removed your admin access. Your "
           "account now continues as a student account; please log "
           "in again.")
    audit(db, admin, "admin_demoted", "user", user.id,
          f"Primary admin demoted admin {user.id} to student")
    email_to, email_name = user.email, user.full_name
    db.commit()
    _queue_email(to=email_to, to_name=email_name,
                 subject="Your ShiftHub admin access was removed",
                 html=admin_demoted_email(email_name), essential=True)
    return {"ok": True, "user_id": user_id, "role": "student",
            "is_primary_admin": False,
            "message": "Admin access removed. The account is now a "
                       "student account and its sessions were revoked."}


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
    The announcements toggle is therefore real: off = no email.

    Target semantics (frontend label contract): "all" = Everyone =
    students + employers + other admins, excluding the sending admin
    (they wrote it). "students"/"employers" are that role only.
    Response counts are honest: emails_queued counts only mail that
    actually entered the send queue; emails_dropped counts intended
    mail the queue refused; emails_skipped counts recipients not
    emailed at all (unverified address or announcements pref off)."""
    target = (data.target or "all").strip().lower()
    if target not in ("all", "students", "employers"):
        raise HTTPException(
            422, "Target must be 'all', 'students' or 'employers'")
    title = clean_header_value(data.title, 120)
    message = data.message.strip()
    if not title or not message:
        raise HTTPException(422, "Title and message are required")
    roles = (("student", "employer", "admin") if target == "all"
             else (target[:-1],))  # students->student, employers->employer
    # Column-only rows streamed in batches + bulk notification
    # inserts: a broadcast to every user must not materialise full
    # User objects or one ORM insert per recipient.
    recipient_rows = (db.query(User.id, User.email, User.full_name,
                               User.is_verified, User.email_prefs)
                      .filter(User.role.in_(roles),
                              User.id != admin.id,  # sender excluded
                              func.coalesce(User.is_suspended, False) == False,  # noqa: E712
                              func.coalesce(User.is_deactivated, False) == False)  # noqa: E712
                      .yield_per(500))
    recipients = []
    email_list = []
    batch = []
    for user in recipient_rows:
        recipients.append(user)
        batch.append({"user_id": user.id, "type": "announcement",
                      "title": title, "content": message})
        if len(batch) >= 500:
            db.execute(insert(Notification), batch)
            batch = []
        if user.is_verified and email_pref(user, "announcements"):
            email_list.append((user.email, user.full_name))
    if batch:
        db.execute(insert(Notification), batch)
    audit(db, admin, "announcement_broadcast", "announcement", None,
          f"Broadcast to {target}: {title} "
          f"({len(recipients)} recipients, {len(email_list)} emails "
          f"intended)")
    db.commit()
    # Queue AFTER commit and count what the bounded queue actually
    # accepted — never report intended mail as queued.
    emails_queued = 0
    for email_to, email_name in email_list:
        if _queue_email(to=email_to, to_name=email_name, subject=title,
                        html=announcement_email(email_name, title, message)):
            emails_queued += 1
    emails_dropped = len(email_list) - emails_queued
    emails_skipped = len(recipients) - len(email_list)
    message_text = (
        f"Broadcast sent to {len(recipients)} "
        f"user{'s' if len(recipients) != 1 else ''} "
        f"({emails_queued} email{'s' if emails_queued != 1 else ''} queued"
        + (f", {emails_dropped} dropped — mail queue full"
           if emails_dropped else "")
        + ").")
    return {"ok": True, "target": target,
            "recipients": len(recipients),
            "notifications_created": len(recipients),
            "emails_queued": emails_queued,
            "emails_dropped": emails_dropped,
            "emails_skipped": emails_skipped,
            "message": message_text}


_COMMON_PASSWORDS = {
    "12345678", "123456789", "1234567890", "password", "password1",
    "password123", "qwerty", "qwerty123", "qwertyuiop", "letmein",
    "admin123", "administrator", "welcome", "welcome123", "iloveyou",
    "football", "monkey", "dragon", "sunshine", "princess", "abc12345",
    "11111111", "00000000", "87654321", "shifthub", "shifthub123",
}


def _weak_admin_password(password: str) -> bool:
    """Common/weak admin passwords: known-common list, all-same-char,
    simple ascending/descending sequences (12345678, abcdefgh, ...),
    and keyboard walks. The error message never echoes the password."""
    pw = password or ""
    low = pw.lower()
    if low in _COMMON_PASSWORDS:
        return True
    if len(set(pw)) == 1:
        return True
    if len(pw) >= 6:
        diffs = {ord(b) - ord(a) for a, b in zip(low, low[1:])}
        if diffs == {1} or diffs == {-1}:
            return True
    for walk in ("qwertyuiop", "asdfghjkl", "zxcvbnm", "0123456789"):
        if len(low) >= 6 and (low in walk or low in walk[::-1]):
            return True
    return False


class CreateAdminRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    email: EmailStr
    full_name: str = Field(min_length=1, max_length=120)
    password: str = Field(min_length=8, max_length=200)

    @field_validator("full_name")
    @classmethod
    def _name_not_blank(cls, v):
        v = " ".join(str(v or "").split())
        if not v:
            raise ValueError("Full name is required")
        return v

    @field_validator("password")
    @classmethod
    def _password_not_weak(cls, v):
        if _weak_admin_password(v):
            raise ValueError(
                "That password is too common or predictable for an "
                "admin account. Choose a stronger password.")
        return v


@router.post("/admins",
             dependencies=[Depends(rate_limit("admin-manage", 10,
                                              per_user=True))])
def create_admin_account(payload: dict = Body(...),
                         admin: User = Depends(require_role("admin")),
                         db: Session = Depends(get_db)):
    """Create a new admin account from the admin panel with the email
    and password the admin enters. The password is hashed directly;
    the new admin can log in immediately. A notification email (no
    password, no link) tells them the account exists.

    Body is validated manually so a 422 NEVER echoes the submitted
    password (pydantic/FastAPI validation errors include the raw
    input by default on this stack). Error detail carries only
    loc/msg/type per field."""
    try:
        data = CreateAdminRequest.model_validate(payload)
    except ValidationError as e:
        raise HTTPException(422, detail=[
            {"loc": ["body", *err["loc"]], "msg": err["msg"],
             "type": err["type"]}
            for err in e.errors()])
    email = str(data.email).strip().lower()
    # Only an UNEXPIRED pending email change blocks reuse — an expired
    # pending address is dead and must not block creating the admin.
    now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
    clash = db.query(User.id).filter(
        or_(func.lower(User.email) == email,
            (func.lower(func.coalesce(User.pending_email, "")) == email)
            & (User.email_change_expires.isnot(None))
            & (User.email_change_expires > now_naive))
    ).first()
    if clash:
        raise HTTPException(409, "That email is already in use")
    user = User(
        email=email,
        password_hash=hash_password(data.password),
        full_name=clean_header_value(data.full_name, 120),
        role="admin", city="", is_verified=True,
        verification_status="verified", is_suspended=False,
        is_deactivated=False, token_version=0,
        # Panel-created admins are never primary; only the env-seeded
        # account is (and only it may demote other admins).
        is_primary_admin=False,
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
    _queue_email(to=email, to_name=email_name,
                 subject="Your ShiftHub admin account",
                 html=admin_invite_email(email_name), essential=True)
    return {"ok": True, "user_id": new_id, "email": email,
            "role": "admin", "is_primary_admin": False,
            "message": "Admin account created. They can log in "
                       "immediately with the email and password you set."}
