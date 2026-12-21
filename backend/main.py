import os

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import inspect, text

from .config import get_settings
from .database import Base, engine
from .routers import (
    admin, ai, applications, auth, jobs, messages, notifications, users, verification,
)

settings = get_settings()
Base.metadata.create_all(bind=engine)


def _run(sql: str) -> None:
    """Run one migration statement in its own transaction; a failure (e.g.
    index already exists, legacy duplicate rows) never blocks startup or
    the remaining statements — important on Postgres, where one failed
    statement aborts the whole transaction."""
    try:
        with engine.begin() as conn:
            conn.execute(text(sql))
    except Exception as e:
        print(f"⚠️  Migration statement skipped ({sql[:70]}…): {type(e).__name__}")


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
            "education": "ALTER TABLE users ADD COLUMN education VARCHAR(200) DEFAULT ''",
            "experience_years": "ALTER TABLE users ADD COLUMN experience_years FLOAT DEFAULT 0",
            "verification_status": "ALTER TABLE users ADD COLUMN verification_status VARCHAR(20) DEFAULT 'unverified'",
            "is_suspended": "ALTER TABLE users ADD COLUMN is_suspended BOOLEAN DEFAULT FALSE",
            "failed_login_attempts": "ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER DEFAULT 0",
            "lockout_until": "ALTER TABLE users ADD COLUMN lockout_until TIMESTAMP",
            "verify_expires": "ALTER TABLE users ADD COLUMN verify_expires TIMESTAMP",
            "token_version": "ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0",
        }
        for col, sql in additions.items():
            if col not in user_cols:
                _run(sql)
        _run("UPDATE users SET verification_status='unverified' WHERE verification_status IS NULL")
        _run("UPDATE users SET is_suspended=FALSE WHERE is_suspended IS NULL")
        _run("UPDATE users SET failed_login_attempts=0 WHERE failed_login_attempts IS NULL")
        _run("UPDATE users SET token_version=0 WHERE token_version IS NULL")

    job_cols = columns("jobs")
    if job_cols is not None and "client_request_id" not in job_cols:
        _run("ALTER TABLE jobs ADD COLUMN client_request_id VARCHAR(64)")
    _run("CREATE UNIQUE INDEX IF NOT EXISTS uq_jobs_employer_client_request "
         "ON jobs (employer_id, client_request_id)")

    app_cols = columns("applications")
    if app_cols is not None and "cv_analysis" not in app_cols:
        _run("ALTER TABLE applications ADD COLUMN cv_analysis TEXT DEFAULT ''")
    # Remove legacy duplicate applications (keep the earliest) so the
    # unique index can be created on existing databases.
    _run(
        "DELETE FROM applications WHERE id NOT IN "
        "(SELECT MIN(id) FROM applications GROUP BY job_id, student_id)"
    )
    _run("CREATE UNIQUE INDEX IF NOT EXISTS uq_applications_job_student "
         "ON applications (job_id, student_id)")

    if inspector.has_table("verification_requests"):
        # Cancel legacy duplicate pending requests (keep the earliest).
        _run(
            "UPDATE verification_requests SET status='cancelled' WHERE status='pending' AND id NOT IN "
            "(SELECT MIN(id) FROM verification_requests WHERE status='pending' GROUP BY user_id)"
        )
        _run(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_verification_one_pending_per_user "
            "ON verification_requests (user_id) WHERE status = 'pending'"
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
            user = db.query(User).filter(User.email == email).first()
            if user:
                user.role = "admin"
                user.password_hash = hash_password(password)
                user.is_verified = True
                user.verification_status = "verified"
                user.is_suspended = False
                user.failed_login_attempts = 0
                user.lockout_until = None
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


app = FastAPI(title=settings.APP_NAME)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins_list,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
    max_age=3600,
)

uploads_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "uploads"))
os.makedirs(os.path.join(uploads_dir, "resumes"), exist_ok=True)
app.mount("/uploads", StaticFiles(directory=uploads_dir), name="uploads")

app.include_router(auth.router)
app.include_router(users.router)
app.include_router(jobs.router)
app.include_router(applications.router)
app.include_router(ai.router)
app.include_router(messages.router)
app.include_router(notifications.router)
app.include_router(verification.router)
app.include_router(admin.router)


@app.get("/")
def root():
    return {
        "app": settings.APP_NAME,
        "status": "ok",
        "environment": settings.APP_ENV,
    }


@app.get("/health")
def health():
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
    except Exception:
        return JSONResponse(status_code=503, content={"status": "unhealthy", "database": "down"})
    return {"status": "healthy", "database": "ok"}
