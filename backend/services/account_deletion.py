"""Shared account-deletion cascade (self-delete + admin delete).

One transaction, explicit FK-safe delete order — Postgres enforces FKs
even where SQLite tests do not, so nothing here relies on ORM cascade
alone:

    counterparty notifications (application_id NULL, so they survive)
    -> messages -> notifications tied to affected applications (and the
       user's own) -> saved_jobs -> applications -> jobs
    -> verification files -> verification requests
    -> contact_messages.user_id / replied_by = NULL
    -> verification_requests.reviewed_by = NULL
    -> admin_audit_logs.admin_id = NULL (history is kept)
    -> user row

Storage files (verification documents/photos, resume) are collected
before the commit and deleted best-effort AFTER it, and the
confirmation email is sent after the commit — neither can fail or roll
back the deletion.
"""
from sqlalchemy import or_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..models import (
    AdminAuditLog, Application, ApplicationEvent, BlockedUser,
    ContactMessage, Job, JobView, Message, Notification,
    PendingAiAction, SavedJob, User, VerificationFile,
    VerificationRequest,
)
from . import avatar_storage, verification_storage
from .cloudinary_service import delete_resume
from .email_service import account_deleted_email, send_email

# Applications still "live" for the other side: the counterparty gets a
# heads-up. Rejected/withdrawn ones are already closed for them.
ACTIVE_APPLICATION_STATUSES = ("pending", "shortlisted", "hired")


class UserAlreadyGone(Exception):
    """The account was deleted by a concurrent request (second delete)."""


def _counterparty_notifications(db: Session, user: User):
    """Notify the other side of every active application involving this
    user. application_id stays NULL so these rows survive the cascade
    that deletes the applications themselves."""
    display = (user.company_name or "").strip() or user.full_name
    # This user applied: tell each employer.
    own_apps = (
        db.query(Application, Job)
        .join(Job, Application.job_id == Job.id)
        .filter(Application.student_id == user.id,
                Application.status.in_(ACTIVE_APPLICATION_STATUSES))
        .all()
    )
    for _app, job in own_apps:
        if job.employer_id == user.id:
            continue
        db.add(Notification(
            user_id=job.employer_id, application_id=None,
            type="account_deleted",
            title="Applicant account deleted",
            content=(f"{user.full_name} deleted their ShiftHub account, "
                     f"so their application for '{job.title}' has been "
                     f"removed.")))
    # Others applied to this user's jobs: tell each applicant.
    incoming = (
        db.query(Application, Job)
        .join(Job, Application.job_id == Job.id)
        .filter(Job.employer_id == user.id,
                Application.status.in_(ACTIVE_APPLICATION_STATUSES))
        .all()
    )
    notified_pairs = set()
    for app, job in incoming:
        if app.student_id == user.id:
            continue
        notified_pairs.add((app.student_id, job.id))
        db.add(Notification(
            user_id=app.student_id, application_id=None,
            type="account_deleted",
            title="Employer account deleted",
            content=(f"{display} deleted their ShiftHub account, so the "
                     f"job '{job.title}' and your application for it "
                     f"have been removed.")))
    # Students who saved this user's jobs: their bookmark is about to
    # disappear with the job. Skip anyone already told above about
    # that same job as an active applicant.
    saved_rows = (
        db.query(SavedJob, Job)
        .join(Job, SavedJob.job_id == Job.id)
        .filter(Job.employer_id == user.id)
        .all()
    )
    for saved, job in saved_rows:
        if saved.user_id == user.id:
            continue
        if (saved.user_id, job.id) in notified_pairs:
            continue
        db.add(Notification(
            user_id=saved.user_id, application_id=None,
            type="job_removed",
            title="Saved job removed",
            content=(f"Your saved job '{job.title}' was removed "
                     f"because the employer's account was deleted.")))


def delete_user_account(db: Session, user_id: int, *,
                        actor_admin: User = None,
                        reason: str = "",
                        expected_password_hash: str = None) -> dict:
    """Delete a non-admin account completely. Commits, then cleans up
    storage and emails the deleted user (both best-effort).

    actor_admin set  -> admin delete: an audit row (name/email/role +
                        reason) is written in the same transaction and
                        the email carries the reason.
    actor_admin None -> self-delete.

    Raises UserAlreadyGone if the row vanished (concurrent delete),
    ValueError if the target is an admin (defence in depth — endpoints
    guard this too).
    """
    # Lock the row (Postgres) so a concurrent delete serialises: the
    # loser re-reads after the winner commits and finds nothing.
    user = (db.query(User).filter(User.id == user_id)
            .with_for_update().first())
    if user is None:
        db.rollback()
        raise UserAlreadyGone(user_id)
    if user.role == "admin":
        db.rollback()
        raise ValueError("Admin accounts cannot be deleted")
    if (expected_password_hash is not None
            and user.password_hash != expected_password_hash):
        # Self-delete verified the password moments ago; a concurrent
        # password change must revoke that authorisation.
        db.rollback()
        raise ValueError("Password is incorrect")

    name, email, role = user.full_name, user.email, user.role
    resume_path = user.resume_path or ""
    avatar_path = getattr(user, "avatar_path", None) or ""

    own_job_ids = [r[0] for r in db.query(Job.id)
                   .filter(Job.employer_id == user_id).all()]
    own_app_ids = [r[0] for r in db.query(Application.id)
                   .filter(Application.student_id == user_id).all()]
    incoming_app_ids = []
    if own_job_ids:
        incoming_app_ids = [r[0] for r in db.query(Application.id)
                            .filter(Application.job_id.in_(own_job_ids)).all()]
    affected_app_ids = sorted(set(own_app_ids) | set(incoming_app_ids))

    request_ids = [r[0] for r in db.query(VerificationRequest.id)
                   .filter(VerificationRequest.user_id == user_id).all()]
    file_metas = []
    if request_ids:
        file_metas = [(f.provider, f.storage_key, f.resource_type)
                      for f in db.query(VerificationFile)
                      .filter(VerificationFile.request_id.in_(request_ids))
                      .all()]

    # 1. Counterparty heads-up first (application_id NULL = survives).
    _counterparty_notifications(db, user)
    db.flush()

    # 2. Explicit deletes in FK order (bulk, no ORM cascade reliance).
    if affected_app_ids:
        db.query(Message).filter(
            or_(Message.application_id.in_(affected_app_ids),
                Message.sender_id == user_id)
        ).delete(synchronize_session=False)
        db.query(Notification).filter(
            or_(Notification.user_id == user_id,
                Notification.application_id.in_(affected_app_ids))
        ).delete(synchronize_session=False)
    else:
        db.query(Message).filter(
            Message.sender_id == user_id).delete(synchronize_session=False)
        db.query(Notification).filter(
            Notification.user_id == user_id).delete(synchronize_session=False)

    saved = db.query(SavedJob).filter(SavedJob.user_id == user_id)
    if own_job_ids:
        saved = db.query(SavedJob).filter(
            or_(SavedJob.user_id == user_id,
                SavedJob.job_id.in_(own_job_ids)))
    saved.delete(synchronize_session=False)

    # AI-action proposals + job views go explicitly (never rely on
    # FK cascade: a legacy table may predate it, and SQLite tests do
    # not enforce FKs at all).
    db.query(PendingAiAction).filter(
        PendingAiAction.user_id == user_id).delete(
            synchronize_session=False)
    views = db.query(JobView).filter(
        JobView.viewer_key == f"user:{user_id}")
    if own_job_ids:
        views = db.query(JobView).filter(or_(
            JobView.viewer_key == f"user:{user_id}",
            JobView.job_id.in_(own_job_ids)))
    views.delete(synchronize_session=False)

    # Block rows in both directions go with the account.
    db.query(BlockedUser).filter(
        or_(BlockedUser.blocker_id == user_id,
            BlockedUser.blocked_id == user_id)
    ).delete(synchronize_session=False)

    # Timeline rows for affected applications go with them; events
    # this user authored on OTHER applications keep their history
    # with the actor detached.
    if affected_app_ids:
        db.query(ApplicationEvent).filter(
            ApplicationEvent.application_id.in_(affected_app_ids)
        ).delete(synchronize_session=False)
    db.execute(update(ApplicationEvent)
               .where(ApplicationEvent.actor_id == user_id)
               .values(actor_id=None))
    if affected_app_ids:
        db.query(Application).filter(
            Application.id.in_(affected_app_ids)
        ).delete(synchronize_session=False)
    if own_job_ids:
        db.query(Job).filter(
            Job.id.in_(own_job_ids)).delete(synchronize_session=False)

    if request_ids:
        db.query(VerificationFile).filter(
            VerificationFile.request_id.in_(request_ids)
        ).delete(synchronize_session=False)
        db.query(VerificationRequest).filter(
            VerificationRequest.id.in_(request_ids)
        ).delete(synchronize_session=False)

    # 3. Rows that must survive, detached from the deleted user.
    db.execute(update(ContactMessage)
               .where(ContactMessage.user_id == user_id)
               .values(user_id=None))
    db.execute(update(ContactMessage)
               .where(ContactMessage.replied_by == user_id)
               .values(replied_by=None))
    db.execute(update(VerificationRequest)
               .where(VerificationRequest.reviewed_by == user_id)
               .values(reviewed_by=None))
    # Audit history is kept: detach the author. On a legacy SQLite DB
    # whose admin_id is still NOT NULL (no ALTER COLUMN there) that
    # update fails — fall back to deleting just those rows rather than
    # blocking the account deletion. Postgres gets the nullable column
    # from the startup migration, so history survives there.
    try:
        with db.begin_nested():
            db.execute(update(AdminAuditLog)
                       .where(AdminAuditLog.admin_id == user_id)
                       .values(admin_id=None))
            db.flush()
    except IntegrityError:
        db.query(AdminAuditLog).filter(
            AdminAuditLog.admin_id == user_id
        ).delete(synchronize_session=False)

    if actor_admin is not None:
        details = (f"Deleted user {user_id} ({name}, {email}, "
                   f"role={role})")
        if (reason or "").strip():
            details += f". Reason: {reason.strip()}"
        db.add(AdminAuditLog(
            admin_id=actor_admin.id, action="user_deleted",
            target_type="user", target_id=user_id, details=details))

    # Bulk deletes bypassed the identity map; drop stale state so the
    # final ORM delete does not try to cascade into already-gone rows.
    db.expire_all()
    fresh = db.get(User, user_id)
    if fresh is None:  # deleted under us despite the lock attempt
        db.rollback()
        raise UserAlreadyGone(user_id)
    db.delete(fresh)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        if db.get(User, user_id) is None:
            raise UserAlreadyGone(user_id)
        raise

    # 4. After commit only: storage cleanup + confirmation email.
    for provider, key, rtype in file_metas:
        try:
            verification_storage.delete_file(provider, key, rtype)
        except Exception:
            pass
    if resume_path:
        try:
            delete_resume(resume_path)
        except Exception:
            pass
    if avatar_path:
        try:
            avatar_storage.delete_avatar(avatar_path)
        except Exception:
            pass
    try:
        send_email(
            to=email,
            subject="Your ShiftHub account has been deleted",
            html=account_deleted_email(
                name, by_admin=actor_admin is not None, reason=reason),
            to_name=name, essential=True,
        )
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Account-deleted email queue failed for {email}: "
              f"{type(e).__name__}: {e}")
    return {"id": user_id, "email": email, "full_name": name, "role": role}
