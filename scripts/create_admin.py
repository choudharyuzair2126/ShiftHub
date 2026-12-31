"""
Create (or promote) a ShiftHub admin account.

Admins cannot be created from the website registration form. Run this once
with your own details in environment variables:

    ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='your-strong-password' \
    ADMIN_NAME='Your Name' python scripts/create_admin.py

On Render: open the Shell tab for the backend service and run the same
command (DATABASE_URL is already set there).

If the email already exists, that account is promoted to admin and its
password is reset to ADMIN_PASSWORD.

Script-created admins are NOT primary admins (is_primary_admin stays
False); only the account seeded from the server environment at app
startup (backend/main.py _seed_admin_from_env) is primary.
"""
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from backend.database import Base, SessionLocal, engine  # noqa: E402
from backend import models  # noqa: F401,E402  (registers all models)

# Importing backend.main runs the env admin seed, which would mark
# this account PRIMARY (and reset its password/token_version) before
# main() below even runs. Hide the seed variables during the import
# so a script-created admin stays non-primary; restore them after.
_seed_env = {k: os.environ.pop(k, None)
             for k in ("ADMIN_EMAIL", "ADMIN_PASSWORD", "ADMIN_NAME")}
try:
    from backend.main import _ensure_schema_columns  # noqa: E402
finally:
    for _k, _v in _seed_env.items():
        if _v is not None:
            os.environ[_k] = _v
from sqlalchemy import func  # noqa: E402

from backend.models import User  # noqa: E402
from backend.routers.admin import _weak_admin_password  # noqa: E402
from backend.security import hash_password  # noqa: E402


def main() -> None:
    email = (os.environ.get("ADMIN_EMAIL") or "").strip().lower()
    password = os.environ.get("ADMIN_PASSWORD") or ""
    name = (os.environ.get("ADMIN_NAME") or "ShiftHub Admin").strip()
    if not email or len(password) < 8:
        print("Set ADMIN_EMAIL and ADMIN_PASSWORD (at least 8 characters), e.g.:")
        print("  ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='your-strong-password' "
              "ADMIN_NAME='Your Name' python scripts/create_admin.py")
        raise SystemExit(1)
    if "@" not in email or "." not in email.rsplit("@", 1)[-1]:
        print("ADMIN_EMAIL does not look like an email address.")
        raise SystemExit(1)
    if _weak_admin_password(password):
        # Same strength bar as panel-created admins; never echo it.
        print("ADMIN_PASSWORD is too common or predictable for an "
              "admin account. Choose a stronger password.")
        raise SystemExit(1)

    Base.metadata.create_all(bind=engine)
    _ensure_schema_columns()

    db = SessionLocal()
    try:
        user = (db.query(User)
                .filter(func.lower(User.email) == email)
                .order_by(User.id).first())
        if user:
            # is_primary_admin deliberately untouched: promoting via
            # this script never grants (or revokes) primary status.
            user.role = "admin"
            user.password_hash = hash_password(password)
            user.is_verified = True
            user.verification_status = "verified"
            user.is_suspended = False
            user.suspension_reason = ""
            user.suspended_at = None
            # Mirror the env seed: a deactivated account promoted
            # here must not stay in the deactivated limited gate,
            # and outstanding reset/verify/email-change links die.
            user.is_deactivated = False
            user.failed_login_attempts = 0
            user.lockout_until = None
            user.reset_token = None
            user.reset_expires = None
            user.verify_token = None
            user.verify_expires = None
            user.pending_email = ""
            user.email_change_token = ""
            user.email_change_expires = None
            user.token_version = (getattr(user, "token_version", 0) or 0) + 1
            action = "promoted to admin"
        else:
            user = User(
                email=email,
                password_hash=hash_password(password),
                full_name=name[:120],
                role="admin",
                is_verified=True,
                verification_status="verified",
                is_suspended=False,
                is_primary_admin=False,
                token_version=0,
            )
            db.add(user)
            action = "created"
        db.commit()
        db.refresh(user)
        print(f"✅ Admin account {action}: {user.email} (id={user.id})")
        print("   Log in on the website and open the Admin Panel from the top menu.")
    finally:
        db.close()


if __name__ == "__main__":
    main()
