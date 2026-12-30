import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import inspect, text

from .config import get_settings
from .database import Base, engine
from .routers import (
    admin, ai, applications, auth, contact, jobs, messages, notifications, users, verification,
)

settings = get_settings()
Base.metadata.create_all(bind=engine)


def _run(sql: str, warn: str = "") -> bool:
    """Run one migration statement in its own transaction; a failure (e.g.
    index already exists, legacy duplicate rows) never blocks startup or
    the remaining statements — important on Postgres, where one failed
    statement aborts the whole transaction. Returns success; `warn` is
    printed loudly on failure for statements whose absence weakens a
    guarantee (so it is not silently lost)."""
    try:
        with engine.begin() as conn:
            conn.execute(text(sql))
        return True
    except Exception as e:
        print(f"⚠️  Migration statement skipped ({sql[:70]}…): {type(e).__name__}")
        if warn:
            print(f"🚨 WARNING: {warn}")
        return False


def _ensure_schema_columns():
    """Add new columns/indexes to existing tables (lightweight migration)."""
    try:
        inspector = inspect(engine)
    except Exception as e:
        print(f"⚠️  Schema migration check warning: {e}")
        return

    def columns(table):
        if not inspector.has_table(table):
            return None
        return {c["name"] for c in inspector.get_columns(table)}

    user_cols = columns("users")
    if user_cols is not None:
        additions = {
            "resume_text": "ALTER TABLE users ADD COLUMN resume_text TEXT DEFAULT ''",
            "education": "ALTER TABLE users ADD COLUMN education VARCHAR(255) DEFAULT ''",
            "experience": "ALTER TABLE users ADD COLUMN experience VARCHAR(255) DEFAULT ''",
            "city": "ALTER TABLE users ADD COLUMN city VARCHAR(80) DEFAULT ''",
            "phone": "ALTER TABLE users ADD COLUMN phone VARCHAR(30) DEFAULT ''",
            "bio": "ALTER TABLE users ADD COLUMN bio TEXT DEFAULT ''",
            "skills": "ALTER TABLE users ADD COLUMN skills JSON DEFAULT '[]'",
            "company_name": "ALTER TABLE users ADD COLUMN company_name VARCHAR(120) DEFAULT ''",
            "resume_path": "ALTER TABLE users ADD COLUMN resume_path VARCHAR(500) DEFAULT ''",
            "role": "ALTER TABLE users ADD COLUMN role VARCHAR(20) DEFAULT 'student'",
            "is_verified": "ALTER TABLE users ADD COLUMN is_verified BOOLEAN DEFAULT FALSE",
            "experience_years": "ALTER TABLE users ADD COLUMN experience_years FLOAT DEFAULT 0",
            "verification_status": "ALTER TABLE users ADD COLUMN verification_status VARCHAR(20) DEFAULT 'unverified'",
            "is_suspended": "ALTER TABLE users ADD COLUMN is_suspended BOOLEAN DEFAULT FALSE",
            "suspension_reason": "ALTER TABLE users ADD COLUMN suspension_reason TEXT DEFAULT ''",
            "suspended_at": "ALTER TABLE users ADD COLUMN suspended_at TIMESTAMP",
            "failed_login_attempts": "ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER DEFAULT 0",
            "lockout_until": "ALTER TABLE users ADD COLUMN lockout_until TIMESTAMP",
            "verify_expires": "ALTER TABLE users ADD COLUMN verify_expires TIMESTAMP",
            "token_version": "ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0",
            "pending_email": "ALTER TABLE users ADD COLUMN pending_email VARCHAR(255) DEFAULT ''",
            "email_change_token": "ALTER TABLE users ADD COLUMN email_change_token VARCHAR(64) DEFAULT ''",
            "email_change_expires": "ALTER TABLE users ADD COLUMN email_change_expires TIMESTAMP",
            "avatar_path": "ALTER TABLE users ADD COLUMN avatar_path VARCHAR(500)",
            "email_prefs": "ALTER TABLE users ADD COLUMN email_prefs JSON",
        }
        for col, sql in additions.items():
            if col not in user_cols:
                _run(sql)
        # Coalesce legacy NULLs: Out schemas require strings/bools, so one
        # NULL profile field would 500 that user's dashboard forever.
        # (Schemas also coerce None defensively — belt and braces.)
        coalesce = {
            "verification_status": "'unverified'", "is_suspended": "FALSE",
            "is_verified": "FALSE", "failed_login_attempts": "0",
            "token_version": "0", "full_name": "''", "email": "''",
            "role": "'student'", "city": "''", "phone": "''", "bio": "''",
            "education": "''", "experience": "''", "company_name": "''",
            "resume_path": "''", "skills": "'[]'", "suspension_reason": "''",
            "pending_email": "''", "email_change_token": "''",
        }
        for col, default in coalesce.items():
            if col in user_cols or col in additions:
                _run(f"UPDATE users SET {col}={default} WHERE {col} IS NULL")

    job_cols = columns("jobs")
    if job_cols is not None:
        job_additions = {
            "client_request_id": "ALTER TABLE jobs ADD COLUMN client_request_id VARCHAR(64)",
            "category": "ALTER TABLE jobs ADD COLUMN category VARCHAR(60) DEFAULT 'General'",
            "address": "ALTER TABLE jobs ADD COLUMN address VARCHAR(200) DEFAULT ''",
            "pay": "ALTER TABLE jobs ADD COLUMN pay VARCHAR(60) DEFAULT ''",
            "job_type": "ALTER TABLE jobs ADD COLUMN job_type VARCHAR(40) DEFAULT 'Part-time'",
            "required_skills": "ALTER TABLE jobs ADD COLUMN required_skills JSON DEFAULT '[]'",
            "shift": "ALTER TABLE jobs ADD COLUMN shift VARCHAR(60) DEFAULT ''",
            "is_active": "ALTER TABLE jobs ADD COLUMN is_active BOOLEAN DEFAULT TRUE",
            "moderation_status": "ALTER TABLE jobs ADD COLUMN moderation_status VARCHAR(20) DEFAULT 'approved'",
            "rejection_reason": "ALTER TABLE jobs ADD COLUMN rejection_reason TEXT DEFAULT ''",
            "deadline": "ALTER TABLE jobs ADD COLUMN deadline DATE",
        }
        for col, sql in job_additions.items():
            if col not in job_cols:
                _run(sql)
        job_coalesce = {
            "title": "''", "description": "''", "category": "'General'",
            "city": "''", "address": "''", "pay": "''",
            "job_type": "'Part-time'", "shift": "''",
            "required_skills": "'[]'", "is_active": "TRUE",
            "moderation_status": "'approved'", "rejection_reason": "''",
        }
        for col, default in job_coalesce.items():
            if col in job_cols or col in job_additions:
                _run(f"UPDATE jobs SET {col}={default} WHERE {col} IS NULL")
    _run("CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_employer_client_request "
         "ON jobs (employer_id, client_request_id)",
         warn="uq_jobs_employer_client_request index could NOT be created "
              "(legacy duplicate employer_id/client_request_id rows?). "
              "Job-post idempotency is weakened until duplicates are removed.")

    app_cols = columns("applications")
    if app_cols is not None and "cv_analysis" not in app_cols:
        _run("ALTER TABLE applications ADD COLUMN cv_analysis TEXT DEFAULT ''")
    if app_cols is not None:
        app_additions = {
            "interview_at": "ALTER TABLE applications ADD COLUMN interview_at TIMESTAMP",
            "interview_note": "ALTER TABLE applications ADD COLUMN interview_note VARCHAR(500)",
        }
        for col, sql in app_additions.items():
            if col not in app_cols:
                _run(sql)
    # application_events is a new table: create_all above makes it on
    # existing DBs too. Backfill one 'applied' event per existing
    # application (timestamped at its created_at) exactly once — the
    # NOT EXISTS guard makes re-runs and later startups no-ops.
    if inspector.has_table("application_events") and inspector.has_table("applications"):
        _run("CREATE INDEX IF NOT EXISTS ix_application_events_application_id "
             "ON application_events (application_id)")
        _run(
            "INSERT INTO application_events "
            "(application_id, event, actor_id, note, created_at) "
            "SELECT id, 'applied', student_id, NULL, "
            "COALESCE(created_at, CURRENT_TIMESTAMP) FROM applications "
            "WHERE NOT EXISTS (SELECT 1 FROM application_events)"
        )
    # Remove legacy duplicate applications (keep the earliest) so the
    # unique index can be created on existing databases.
    _run(
        "DELETE FROM applications WHERE id NOT IN "
        "(SELECT MIN(id) FROM applications GROUP BY job_id, student_id)"
    )
    if app_cols is not None:
        for col, default in {"cover_note": "''", "status": "'pending'",
                             "match_score": "0"}.items():
            if col in app_cols:
                _run(f"UPDATE applications SET {col}={default} WHERE {col} IS NULL")
    _run("CREATE UNIQUE INDEX IF NOT EXISTS uq_applications_job_student "
         "ON applications (job_id, student_id)",
         warn="uq_applications_job_student index could NOT be created; "
              "duplicate-application protection is weakened.")

    # M6: lowercase legacy mixed-case emails when no collision exists.
    _run(
        "UPDATE users SET email=LOWER(email) WHERE email <> LOWER(email) "
        "AND NOT EXISTS (SELECT 1 FROM users u2 WHERE u2.id <> users.id "
        "AND LOWER(u2.email) = LOWER(users.email))"
    )
    # Legacy moderation '' means approved, consistently.
    if inspector.has_table("jobs"):
        _run("UPDATE jobs SET moderation_status='approved' "
             "WHERE moderation_status=''")
    # NULL created_at / is_read / type / file sizes in legacy rows.
    for table in ("users", "jobs", "applications", "messages",
                  "notifications", "verification_requests",
                  "verification_files", "city_checks", "admin_audit_logs",
                  "contact_messages", "saved_jobs", "application_events"):
        if inspector.has_table(table):
            cols = columns(table) or set()
            if "created_at" in cols:
                _run(f"UPDATE {table} SET created_at=CURRENT_TIMESTAMP "
                     f"WHERE created_at IS NULL")
    for table in ("messages", "notifications", "contact_messages"):
        if inspector.has_table(table) and "is_read" in (columns(table) or set()):
            _run(f"UPDATE {table} SET is_read=FALSE WHERE is_read IS NULL")
    if inspector.has_table("notifications"):
        _run("UPDATE notifications SET type='info' "
             "WHERE type IS NULL OR type=''")
    if inspector.has_table("verification_files"):
        for col in ("size_bytes", "original_size_bytes"):
            if col in (columns("verification_files") or set()):
                _run(f"UPDATE verification_files SET {col}=0 WHERE {col} IS NULL")

    # Contact-message admin replies (latest reply stored on the row).
    contact_cols = columns("contact_messages")
    if contact_cols is not None:
        contact_additions = {
            "reply_text": "ALTER TABLE contact_messages ADD COLUMN reply_text TEXT DEFAULT ''",
            "replied_at": "ALTER TABLE contact_messages ADD COLUMN replied_at TIMESTAMP",
            "replied_by": "ALTER TABLE contact_messages ADD COLUMN replied_by INTEGER REFERENCES users(id)",
        }
        for col, sql in contact_additions.items():
            if col not in contact_cols:
                _run(sql)
        _run("UPDATE contact_messages SET reply_text='' WHERE reply_text IS NULL")

    # Audit history must survive account deletion: the cascade sets
    # admin_id to NULL. Postgres needs the NOT NULL dropped (SQLite has
    # no ALTER COLUMN; there the cascade falls back to deleting just
    # the deleted user's own audit rows).
    if (engine.dialect.name == "postgresql"
            and inspector.has_table("admin_audit_logs")):
        _run("ALTER TABLE admin_audit_logs ALTER COLUMN admin_id DROP NOT NULL")

    if inspector.has_table("verification_requests"):
        # 'uploading' rows are in-flight submissions; any left at startup
        # belong to an interrupted upload — cancel them so the user is not
        # stuck and the unique index below can be created.
        _run("UPDATE verification_requests SET status='cancelled' WHERE status='uploading'")
        # Cancel legacy duplicate pending requests (keep the earliest).
        _run(
            "UPDATE verification_requests SET status='cancelled' WHERE status='pending' AND id NOT IN "
            "(SELECT MIN(id) FROM verification_requests WHERE status='pending' GROUP BY user_id)"
        )
        # The partial unique index must cover 'uploading' too, otherwise two
        # parallel submits could both create in-flight requests. Recreate
        # it if an older deployment created it with the pending-only
        # predicate (CREATE INDEX IF NOT EXISTS would keep the old one).
        predicate = ""
        try:
            for idx in inspector.get_indexes("verification_requests"):
                if idx.get("name") == "uq_verification_one_pending_per_user":
                    opts = idx.get("dialect_options") or {}
                    # NB: bool(TextClause) raises — pick by key presence.
                    where = opts["sqlite_where"] if "sqlite_where" in opts else opts.get("postgresql_where")
                    predicate = str(where) if where is not None else ""
        except Exception:
            predicate = ""
        if predicate and "uploading" not in predicate:
            _run("DROP INDEX IF EXISTS uq_verification_one_pending_per_user")
        _run(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_verification_one_pending_per_user "
            "ON verification_requests (user_id) WHERE status IN ('pending', 'uploading')"
        )


_ensure_schema_columns()

def _seed_admin_from_env():
    """Create/promote the admin account from ADMIN_EMAIL / ADMIN_PASSWORD /
    ADMIN_NAME environment variables, so no shell access is needed (Render
    free plan has no shell). Set the variables in the Render dashboard,
    deploy/restart once, log in, then REMOVE ADMIN_PASSWORD from the
    environment — while it is set, every restart resets the admin password
    to that value."""
    email = (os.environ.get("ADMIN_EMAIL") or "").strip().lower()
    password = os.environ.get("ADMIN_PASSWORD") or ""
    if not email or not password:
        return
    if len(password) < 8:
        print("⚠️  ADMIN_PASSWORD is shorter than 8 characters; admin not seeded.")
        return
    try:
        from .database import SessionLocal
        from .models import User
        from .security import hash_password

        db = SessionLocal()
        try:
            from sqlalchemy import func as _func
            user = (db.query(User)
                    .filter(_func.lower(User.email) == email)
                    .order_by(User.id).first())
            if user:
                # Normalize stored casing if it cannot collide.
                clash = (db.query(User)
                         .filter(_func.lower(User.email) == email,
                                 User.id != user.id).first())
                if not clash:
                    user.email = email
                user.role = "admin"
                user.password_hash = hash_password(password)
                user.is_verified = True
                user.verification_status = "verified"
                user.is_suspended = False
                user.suspension_reason = ""
                user.suspended_at = None
                user.failed_login_attempts = 0
                user.lockout_until = None
                # Revoke sessions/links issued before promotion: an old JWT
                # must not silently become an admin token, and an
                # outstanding reset/verify link must not work on the admin.
                user.token_version = (getattr(user, "token_version", 0) or 0) + 1
                user.reset_token = None
                user.reset_expires = None
                user.verify_token = None
                user.verify_expires = None
                action = "promoted to admin"
            else:
                user = User(
                    email=email,
                    password_hash=hash_password(password),
                    full_name=(os.environ.get("ADMIN_NAME") or "ShiftHub Admin").strip(),
                    role="admin",
                    is_verified=True,
                    verification_status="verified",
                    is_suspended=False,
                )
                db.add(user)
                action = "created"
            db.commit()
            print(f"✅ Admin account {action}: {email} "
                  "(remove ADMIN_PASSWORD from the environment now)")
        finally:
            db.close()
    except Exception as e:
        print(f"⚠️  Admin seeding failed: {type(e).__name__}: {e}")


_seed_admin_from_env()


_is_dev = settings.APP_ENV.lower() == "development"
app = FastAPI(
    title=settings.APP_NAME,
    # No interactive API docs outside development.
    docs_url="/docs" if _is_dev else None,
    redoc_url="/redoc" if _is_dev else None,
    openapi_url="/openapi.json" if _is_dev else None,
)

MAX_BODY_BYTES = 12 * 1024 * 1024  # ~12MB


class BodySizeLimitMiddleware:
    """Reject oversized request bodies before FastAPI parses/spools them.

    Checks Content-Length only: a chunked body without that header can
    still stream past this (the per-file read_capped limits and schema
    caps remain the backstop there), but every normal browser/API client
    sends Content-Length, so the cheap memory/disk DoS is closed.
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") == "http":
            for name, value in scope.get("headers", []):
                if name.lower() == b"content-length":
                    try:
                        too_big = int(value) > MAX_BODY_BYTES
                    except (TypeError, ValueError):
                        too_big = False
                    if too_big:
                        response = JSONResponse(
                            status_code=413,
                            content={"detail": "Request body too large"},
                        )
                        await response(scope, receive, send)
                        return
                    break
        await self.app(scope, receive, send)


app.add_middleware(BodySizeLimitMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
    max_age=3600,
)

# NOTE: no public /uploads static mount. Resumes and verification files are
# served only through authenticated endpoints (legacy local resumes under
# uploads/resumes/ are read server-side by fetch_resume_bytes).

app.include_router(auth.router)
# Saved-jobs list (paginated) + public employer profile live in
# routers/jobs.py; the saved-jobs router must register BEFORE
# users.router so it, not the older unpaginated handler, serves
# GET /api/users/me/saved-jobs.
app.include_router(jobs.saved_jobs_router)
app.include_router(jobs.employers_router)
app.include_router(users.router)
app.include_router(jobs.router)
app.include_router(applications.router)
app.include_router(ai.router)
app.include_router(messages.router)
app.include_router(notifications.router)
app.include_router(verification.router)
app.include_router(admin.router)
app.include_router(contact.router)


@app.get("/")
def root():
    return {"app": settings.APP_NAME, "status": "ok"}


@app.get("/health")
def health():
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception:
        return JSONResponse(status_code=503, content={"status": "unhealthy", "database": "down"})
    return {"status": "healthy", "database": "ok"}
