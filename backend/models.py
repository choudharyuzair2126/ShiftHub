from datetime import date, datetime
from zoneinfo import ZoneInfo

from sqlalchemy import Column, Date, Integer, String, Text, DateTime, ForeignKey, Float, Boolean, JSON, Index, UniqueConstraint, text
from sqlalchemy.orm import relationship
from .database import Base

PKT = ZoneInfo("Asia/Karachi")


def pkt_today() -> date:
    """Today in Asia/Karachi — the timezone job deadlines live in."""
    return datetime.now(PKT).date()


def deadline_is_expired(deadline) -> bool:
    """A deadline expires at END of that day Asia/Karachi, so the job
    is still live throughout the deadline date itself. Legacy NULL
    deadlines never expire. Accepts a date, datetime, or ISO string
    (legacy rows) and treats anything unparseable as no deadline."""
    if deadline is None or deadline == "":
        return False
    if isinstance(deadline, datetime):
        deadline = deadline.date()
    elif isinstance(deadline, str):
        try:
            deadline = date.fromisoformat(deadline.strip()[:10])
        except ValueError:
            return False
    return pkt_today() > deadline


class User(Base):
    __tablename__ = "users"
    id = Column(Integer, primary_key=True)
    email = Column(String(255), unique=True, index=True, nullable=False)
    password_hash = Column(String(255), nullable=False)
    full_name = Column(String(120), nullable=False)
    role = Column(String(20), default="student")
    city = Column(String(80), default="")
    phone = Column(String(30), default="")
    bio = Column(Text, default="")
    skills = Column(JSON, default=list)
    education = Column(String(255), default="")
    experience = Column(String(255), default="")
    resume_path = Column(String(500), default="")
    company_name = Column(String(120), default="")
    # Profile picture storage key/URL; NULL/'' = no avatar. Never sent
    # to the browser raw — payloads carry only has_avatar.
    avatar_path = Column(String(500), nullable=True)
    # Email notification preferences as JSON (same pattern as skills);
    # NULL = all defaults on. Normalized in schemas.normalize_email_prefs.
    email_prefs = Column(JSON, nullable=True)
    is_verified = Column(Boolean, default=False)
    verify_token = Column(String(64), default="")
    reset_token = Column(String(64), default="")
    reset_expires = Column(DateTime, nullable=True)
    verify_expires = Column(DateTime, nullable=True)
    # Email change: the new address is only swapped in after the link
    # sent to it is confirmed. Only the token hash is stored.
    pending_email = Column(String(255), default="")
    email_change_token = Column(String(64), default="")
    email_change_expires = Column(DateTime, nullable=True)
    token_version = Column(Integer, default=0)
    failed_login_attempts = Column(Integer, default=0)
    lockout_until = Column(DateTime, nullable=True)
    # Identity/business verification (separate from email is_verified):
    # unverified -> pending -> verified / rejected
    verification_status = Column(String(20), default="unverified")
    is_suspended = Column(Boolean, default=False)
    suspension_reason = Column(Text, default="")
    suspended_at = Column(DateTime, nullable=True)
    # Self-chosen pause (distinct from admin suspension): jobs/profile
    # hidden, applications paused, login returns is_deactivated=true
    # with a limited token until POST /api/auth/reactivate.
    is_deactivated = Column(Boolean, default=False)
    # Primary admin = the account seeded from the Render env vars.
    # Only the primary admin may demote panel-created admins.
    # Panel-created admins always have this False. (Column added to
    # existing DBs by the startup migration in main.py.)
    is_primary_admin = Column(Boolean, default=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    jobs = relationship("Job", back_populates="employer", cascade="all,delete")
    applications = relationship("Application", back_populates="student", cascade="all,delete")
    sent_messages = relationship("Message", back_populates="sender", cascade="all,delete")
    notifications = relationship("Notification", back_populates="user", cascade="all,delete")
    verification_requests = relationship("VerificationRequest", back_populates="user", foreign_keys="VerificationRequest.user_id", cascade="all,delete")
    saved_jobs = relationship("SavedJob", back_populates="user", cascade="all,delete")

    @property
    def has_avatar(self) -> bool:
        return bool((self.avatar_path or "").strip())


class Job(Base):
    __tablename__ = "jobs"
    __table_args__ = (
        UniqueConstraint("employer_id", "client_request_id", name="uq_jobs_employer_client_request"),
    )
    id = Column(Integer, primary_key=True)
    employer_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    title = Column(String(150), nullable=False)
    description = Column(Text, nullable=False)
    category = Column(String(60), default="General")
    city = Column(String(80), nullable=False)
    address = Column(String(200), default="")
    pay = Column(String(60), default="")
    job_type = Column(String(40), default="Part-time")
    required_skills = Column(JSON, default=list)
    shift = Column(String(60), default="")
    is_active = Column(Boolean, default=True)
    # pending -> approved (published) / rejected, decided by an admin.
    # Existing jobs predate moderation and are migrated as approved.
    moderation_status = Column(String(20), default="pending")
    rejection_reason = Column(Text, default="")
    # Bumped on every employer content edit/resubmit. Admin moderation
    # claims condition on the version the admin actually reviewed, so
    # an edit landing between the admin's list fetch and the approve
    # click cannot publish unreviewed content (409, reload instead).
    moderation_version = Column(Integer, default=0)
    # Application deadline (date, Asia/Karachi end-of-day). NULL =
    # no deadline (legacy jobs never expire).
    deadline = Column(Date, nullable=True)
    # Detail-page views by non-owner/non-admin viewers.
    views_count = Column(Integer, default=0)
    client_request_id = Column(String(64), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    employer = relationship("User", back_populates="jobs")
    applications = relationship("Application", back_populates="job", cascade="all,delete")
    saved_jobs = relationship("SavedJob", back_populates="job", cascade="all,delete")

    @property
    def is_expired(self) -> bool:
        return deadline_is_expired(self.deadline)

    @property
    def employer_has_avatar(self) -> bool:
        try:
            return bool(self.employer and self.employer.has_avatar)
        except Exception:  # detached/expired session — never 500 a list
            return False


class Application(Base):
    __tablename__ = "applications"
    __table_args__ = (
        UniqueConstraint("job_id", "student_id", name="uq_applications_job_student"),
    )
    id = Column(Integer, primary_key=True)
    job_id = Column(Integer, ForeignKey("jobs.id"), nullable=False)
    student_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    cover_note = Column(Text, default="")
    status = Column(String(30), default="pending")
    match_score = Column(Float, default=0.0)
    # Interview scheduling (set by the employer; NULL = none scheduled).
    interview_at = Column(DateTime, nullable=True)
    interview_note = Column(String(500), nullable=True)
    interview_location = Column(String(500), default="")
    # accepted / declined / reschedule_requested; NULL = no answer yet.
    # Mirrors the latest interview_* timeline event.
    interview_response = Column(String(30), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    job = relationship("Job", back_populates="applications")
    student = relationship("User", back_populates="applications")
    messages = relationship("Message", back_populates="application", cascade="all,delete")
    # ADDED: Cascade delete for notifications so deleting an application deletes its notifications
    notifications = relationship("Notification", back_populates="application", cascade="all,delete")
    events = relationship("ApplicationEvent", back_populates="application",
                          cascade="all,delete", order_by="ApplicationEvent.created_at, ApplicationEvent.id")

    @property
    def timeline(self):
        """ApplicationOut.timeline source: [{event, created_at, note}]
        oldest first. Empty (never an error) if events can't load."""
        try:
            return [{"event": e.event, "created_at": e.created_at,
                     "note": e.note} for e in self.events]
        except Exception:
            return []


class ApplicationEvent(Base):
    """One entry in an application's timeline (applied / shortlisted /
    interview_scheduled / hired / rejected / withdrawn / ...).
    actor_id is nullable so history survives the actor's account
    deletion (the cascade NULLs it)."""
    __tablename__ = "application_events"
    __table_args__ = (
        Index("ix_application_events_application_id", "application_id"),
    )
    id = Column(Integer, primary_key=True)
    application_id = Column(Integer, ForeignKey("applications.id"), nullable=False)
    event = Column(String(60), nullable=False)
    actor_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    note = Column(Text, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    application = relationship("Application", back_populates="events")
    actor = relationship("User", foreign_keys=[actor_id])


class Message(Base):
    __tablename__ = "messages"
    id = Column(Integer, primary_key=True)
    application_id = Column(Integer, ForeignKey("applications.id"), nullable=False)
    sender_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    content = Column(Text, nullable=False)
    is_read = Column(Boolean, default=False)
    # Soft-delete flag (content also becomes "Message deleted").
    is_deleted = Column(Boolean, default=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    application = relationship("Application", back_populates="messages")
    sender = relationship("User", back_populates="sent_messages")


class Notification(Base):
    __tablename__ = "notifications"
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    application_id = Column(Integer, ForeignKey("applications.id"), nullable=True)
    type = Column(String(50), default="info")
    title = Column(String(150), nullable=False)
    content = Column(Text, nullable=False)
    is_read = Column(Boolean, default=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    user = relationship("User", back_populates="notifications")
    # ADDED: Back-reference to Application
    application = relationship("Application", back_populates="notifications")


class VerificationRequest(Base):
    """One identity/business verification attempt, reviewed by an admin.

    Students prove enrollment (student ID / enrollment proof, no CNIC needed).
    Employers prove the business exists (business photos required;
    registration number and extra document optional, no CNIC needed).
    """
    __tablename__ = "verification_requests"
    __table_args__ = (
        Index(
            "uq_verification_one_pending_per_user", "user_id", unique=True,
            sqlite_where=text("status IN ('pending', 'uploading')"),
            postgresql_where=text("status IN ('pending', 'uploading')"),
        ),
    )
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    role = Column(String(20), nullable=False)  # student / employer snapshot
    organization = Column(String(200), default="")       # university or business name
    business_type = Column(String(60), default="")       # employer only
    address = Column(String(300), default="")            # employer only
    registration_number = Column(String(120), default="")  # OPTIONAL (roll no / business reg)
    document_type = Column(String(60), default="")
    note = Column(Text, default="")
    status = Column(String(20), default="pending")  # pending/approved/rejected/cancelled
    rejection_reason = Column(Text, default="")
    reviewed_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    user = relationship("User", back_populates="verification_requests", foreign_keys=[user_id])
    reviewer = relationship("User", foreign_keys=[reviewed_by])
    files = relationship("VerificationFile", back_populates="request", cascade="all,delete")


class VerificationFile(Base):
    """A private verification document or business photo.

    Only the storage key is kept in the DB. Files are never exposed in
    public API responses; the owner and admins fetch them through an
    authenticated endpoint (Cloudinary signed URL or local private file).
    """
    __tablename__ = "verification_files"
    id = Column(Integer, primary_key=True)
    request_id = Column(Integer, ForeignKey("verification_requests.id"), nullable=False)
    kind = Column(String(30), nullable=False)  # document / business_photo
    provider = Column(String(20), default="local")  # cloudinary / local
    storage_key = Column(String(500), nullable=False)
    resource_type = Column(String(20), default="image")  # image / raw (Cloudinary)
    original_name = Column(String(255), default="")
    content_type = Column(String(100), default="")
    size_bytes = Column(Integer, default=0)          # stored (compressed) size
    original_size_bytes = Column(Integer, default=0)  # size before compression
    created_at = Column(DateTime, default=datetime.utcnow)

    request = relationship("VerificationRequest", back_populates="files")


class CityCheck(Base):
    """Cache of AI city-verification results so each unknown city is
    checked by AI only once."""
    __tablename__ = "city_checks"
    id = Column(Integer, primary_key=True)
    name_lower = Column(String(80), unique=True, nullable=False)
    is_real = Column(Boolean, default=False)
    canonical = Column(String(80), default="")
    created_at = Column(DateTime, default=datetime.utcnow)


class SavedJob(Base):
    """A student's bookmarked job. One row per (student, job)."""
    __tablename__ = "saved_jobs"
    __table_args__ = (
        UniqueConstraint("user_id", "job_id", name="uq_saved_jobs_user_job"),
        Index("ix_saved_jobs_user_id", "user_id"),
        Index("ix_saved_jobs_job_id", "job_id"),
    )
    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    job_id = Column(Integer, ForeignKey("jobs.id"), nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    user = relationship("User", back_populates="saved_jobs")
    job = relationship("Job", back_populates="saved_jobs")


class AdminAuditLog(Base):
    """Every admin action, so moderation decisions are traceable.
    admin_id is nullable so audit history survives deletion of the
    account that authored a row (e.g. an employer's job-deleted entry);
    the account-deletion cascade sets it to NULL instead of deleting
    the log row."""
    __tablename__ = "admin_audit_logs"
    id = Column(Integer, primary_key=True)
    admin_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    action = Column(String(60), nullable=False)
    target_type = Column(String(40), default="")
    target_id = Column(Integer, nullable=True)
    details = Column(Text, default="")
    created_at = Column(DateTime, default=datetime.utcnow)

    admin = relationship("User", foreign_keys=[admin_id])


class ContactMessage(Base):
    """A message sent through the public Contact Us form, read by admins
    in the admin panel (Contact Messages tab)."""
    __tablename__ = "contact_messages"
    id = Column(Integer, primary_key=True)
    name = Column(String(120), nullable=False)
    email = Column(String(255), nullable=False)
    subject = Column(String(60), nullable=False)
    message = Column(Text, nullable=False)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    is_read = Column(Boolean, default=False)
    # Impersonation flag SNAPSHOT at submission time (claimed email did
    # not belong to the sender then). NULL = legacy row predating the
    # snapshot; admin list falls back to computing it live only then.
    # Never recomputed for snapshot rows: a later legitimate email
    # change must not retroactively flag an honest message.
    email_mismatch = Column(Boolean, nullable=True)
    # Latest admin reply (emailed to `email`); re-replying overwrites.
    reply_text = Column(Text, default="")
    replied_at = Column(DateTime, nullable=True)
    replied_by = Column(Integer, ForeignKey("users.id"), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    user = relationship("User", foreign_keys=[user_id])
    replier = relationship("User", foreign_keys=[replied_by])


class BlockedUser(Base):
    """One user blocking another. Enforcement (messages/applications)
    lives in those routers via is_blocked()/blocked_pair_exists()."""
    __tablename__ = "blocked_users"
    __table_args__ = (
        UniqueConstraint("blocker_id", "blocked_id",
                         name="uq_blocked_users_pair"),
        Index("ix_blocked_users_blocker_id", "blocker_id"),
        Index("ix_blocked_users_blocked_id", "blocked_id"),
    )
    id = Column(Integer, primary_key=True)
    blocker_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    blocked_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)

    blocker = relationship("User", foreign_keys=[blocker_id])
    blocked = relationship("User", foreign_keys=[blocked_id])


class JobView(Base):
    """One counted detail-page view per viewer identity per job per
    day (viewer_key = "user:<id>" when signed in, else "ip:<addr>").
    The unique constraint is the dedupe; Job.views_count is only
    incremented when a row is actually inserted. Owner/admin views
    never create a row. New table: create_all() creates it; the
    migration slice should also add it to main.py's table inventory.
    FKs cascade so job/account deletion is never blocked by views."""
    __tablename__ = "job_views"
    __table_args__ = (
        UniqueConstraint("job_id", "viewer_key", "view_date",
                         name="uq_job_views_job_viewer_day"),
        Index("ix_job_views_job_id", "job_id"),
        Index("ix_job_views_view_date", "view_date"),
    )
    id = Column(Integer, primary_key=True)
    job_id = Column(Integer, ForeignKey("jobs.id", ondelete="CASCADE"),
                    nullable=False)
    viewer_key = Column(String(80), nullable=False)
    view_date = Column(Date, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)


class PendingAiAction(Base):
    """One AI-assistant action proposal awaiting the user's explicit
    confirmation (apply to a job / post a job). Server-side only: the
    payload is what confirm will execute, bound to the proposing user,
    single-use (status pending -> consumed/cancelled via a conditional
    UPDATE) and short-lived (expires_at, 10 minutes). The id is an
    unguessable uuid string, also reused as the job-create
    client_request_id for idempotency. New table: create_all() creates
    it on startup; no column migration needed."""
    __tablename__ = "pending_ai_actions"
    __table_args__ = (
        Index("ix_pending_ai_actions_user_status", "user_id", "status"),
        # At most ONE live proposal per user, enforced by the DB: two
        # parallel chat turns cannot both leave a confirmable proposal
        # behind (the older card must be superseded, never still live).
        Index("uq_pending_ai_action_one_pending_per_user", "user_id",
              unique=True,
              sqlite_where=text("status = 'pending'"),
              postgresql_where=text("status = 'pending'")),
    )
    id = Column(String(36), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"),
                     nullable=False)
    type = Column(String(20), nullable=False)  # apply_job / post_job
    payload = Column(JSON, default=dict)
    summary = Column(Text, default="")
    details = Column(JSON, default=dict)
    status = Column(String(20), default="pending")  # pending/consumed/cancelled
    expires_at = Column(DateTime, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)


def block_state(db, viewer_id, other_id):
    """(blocked_by_me, blocked_by_them) for viewer vs other, one query."""
    if not viewer_id or not other_id or viewer_id == other_id:
        return (False, False)
    rows = db.query(BlockedUser.blocker_id).filter(
        ((BlockedUser.blocker_id == viewer_id)
         & (BlockedUser.blocked_id == other_id))
        | ((BlockedUser.blocker_id == other_id)
           & (BlockedUser.blocked_id == viewer_id))).all()
    blockers = {r[0] for r in rows}
    return (viewer_id in blockers, other_id in blockers)


def is_blocked(db, blocker_id, blocked_id) -> bool:
    """True if blocker_id has blocked blocked_id (one direction)."""
    if not blocker_id or not blocked_id or blocker_id == blocked_id:
        return False
    return db.query(BlockedUser.id).filter(
        BlockedUser.blocker_id == blocker_id,
        BlockedUser.blocked_id == blocked_id).first() is not None


def blocked_pair_exists(db, user_a_id, user_b_id) -> bool:
    """True if either user has blocked the other — the check message /
    application creation should use before letting them interact."""
    if not user_a_id or not user_b_id or user_a_id == user_b_id:
        return False
    return db.query(BlockedUser.id).filter(
        ((BlockedUser.blocker_id == user_a_id)
         & (BlockedUser.blocked_id == user_b_id))
        | ((BlockedUser.blocker_id == user_b_id)
           & (BlockedUser.blocked_id == user_a_id))).first() is not None


def not_deactivated_condition():
    """SQLAlchemy condition for publicly-visible employers/users:
    jobs and public profiles must exclude deactivated accounts
    (legacy NULL counts as active). Usage in other routers:
        .filter(not_deactivated_condition())  # on a User join
    """
    from sqlalchemy import or_
    return or_(User.is_deactivated == False,  # noqa: E712
               User.is_deactivated.is_(None))
