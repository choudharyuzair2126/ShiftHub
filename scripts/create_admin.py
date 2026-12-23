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
"""
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from backend.database import Base, SessionLocal, engine  # noqa: E402
from backend import models  # noqa: F401,E402  (registers all models)
from backend.main import _ensure_schema_columns  # noqa: E402
from backend.models import User  # noqa: E402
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

    Base.metadata.create_all(bind=engine)
    _ensure_schema_columns()

    db = SessionLocal()
    try:
        user = db.query(User).filter(User.email == email).first()
        if user:
            user.role = "admin"
            user.password_hash = hash_password(password)
            user.is_verified = True
            user.verification_status = "verified"
            user.is_suspended = False
            user.suspension_reason = ""
            user.suspended_at = None
            user.token_version = (getattr(user, "token_version", 0) or 0) + 1
            action = "promoted to admin"
        else:
            user = User(
                email=email,
                password_hash=hash_password(password),
                full_name=name,
                role="admin",
                is_verified=True,
                verification_status="verified",
                is_suspended=False,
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
