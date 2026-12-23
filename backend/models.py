from datetime import datetime
from sqlalchemy import Column, Integer, String, Text, DateTime, ForeignKey, Float, Boolean, JSON, Index, UniqueConstraint, text
from sqlalchemy.orm import relationship
from .database import Base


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
    is_verified = Column(Boolean, default=False)
    verify_token = Column(String(64), default="")
    reset_token = Column(String(64), default="")
    reset_expires = Column(DateTime, nullable=True)
    verify_expires = Column(DateTime, nullable=True)
    token_version = Column(Integer, default=0)
    failed_login_attempts = Column(Integer, default=0)
    lockout_until = Column(DateTime, nullable=True)
    # Identity/business verification (separate from email is_verified):
    # unverified -> pending -> verified / rejected
    verification_status = Column(String(20), default="unverified")
    is_suspended = Column(Boolean, default=False)
    suspension_reason = Column(Text, default="")
    suspended_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    jobs = relationship("Job", back_populates="employer", cascade="all,delete")
    applications = relationship("Application", back_populates="student", cascade="all,delete")
    sent_messages = relationship("Message", back_populates="sender", cascade="all,delete")
    notifications = relationship("Notification", back_populates="user", cascade="all,delete")
    verification_requests = relationship("VerificationRequest", back_populates="user", foreign_keys="VerificationRequest.user_id", cascade="all,delete")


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
    client_request_id = Column(String(64), nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)

    employer = relationship("User", back_populates="jobs")
    applications = relationship("Application", back_populates="job", cascade="all,delete")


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
    created_at = Column(DateTime, default=datetime.utcnow)

    job = relationship("Job", back_populates="applications")
    student = relationship("User", back_populates="applications")
    messages = relationship("Message", back_populates="application", cascade="all,delete")
    # ADDED: Cascade delete for notifications so deleting an application deletes its notifications
    notifications = relationship("Notification", back_populates="application", cascade="all,delete")


class Message(Base):
    __tablename__ = "messages"
    id = Column(Integer, primary_key=True)
    application_id = Column(Integer, ForeignKey("applications.id"), nullable=False)
    sender_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    content = Column(Text, nullable=False)
    is_read = Column(Boolean, default=False)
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


class AdminAuditLog(Base):
    """Every admin action, so moderation decisions are traceable."""
    __tablename__ = "admin_audit_logs"
    id = Column(Integer, primary_key=True)
    admin_id = Column(Integer, ForeignKey("users.id"), nullable=False)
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
    created_at = Column(DateTime, default=datetime.utcnow)

    user = relationship("User", foreign_keys=[user_id])
