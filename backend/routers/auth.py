import math
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import func, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import User
from ..ratelimit import rate_limit
from ..schemas import ForgotPassword, ResetPassword, Token, UserLogin, UserRegister
from ..security import (
    create_token, hash_password, hash_token, new_token,
    password_needs_rehash, verify_password,
)
from ..serializers import user_out
from ..services.email_service import reset_email, send_email, verification_email

router = APIRouter(prefix="/api/auth", tags=["auth"])
settings = get_settings()

MAX_FAILED_ATTEMPTS = 5
LOCKOUT_MINUTES = 15
VERIFY_TOKEN_HOURS = 24


def _aware(dt):
    """DB datetimes come back naive; treat them as UTC for comparisons."""
    if dt is not None and dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _send_verification(user: User) -> None:
    token = new_token()
    user.verify_token = hash_token(token)  # only the hash is stored
    user.verify_expires = datetime.now(timezone.utc) + timedelta(hours=VERIFY_TOKEN_HOURS)
    link = f"{settings.APP_BASE_URL}/#/verify?token={token}"
    send_email(
        to=user.email,
        to_name=user.full_name,
        subject="Verify your ShiftHub account",
        html=verification_email(user.full_name, link),
    )


def _token_response(user: User) -> Token:
    return Token(
        access_token=create_token(user.id, getattr(user, "token_version", 0) or 0),
        user=user_out(user),
    )


@router.post("/register", response_model=Token,
             dependencies=[Depends(rate_limit("register", 10))])
def register(data: UserRegister, db: Session = Depends(get_db)):
    if db.query(User).filter(User.email == data.email.lower()).first():
        raise HTTPException(400, "Email already registered")

    u = User(
        email=data.email.lower(),
        password_hash=hash_password(data.password),
        full_name=data.full_name.strip(),
        role=data.role if data.role in ("student", "employer") else "student",
        city=(data.city or "").strip(),
        company_name=(data.company_name or "").strip(),
        verify_token="",
        failed_login_attempts=0,
        token_version=0,
    )
    db.add(u)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(400, "Email already registered")
    _send_verification(u)
    db.commit()
    db.refresh(u)
    return _token_response(u)


@router.post("/login", response_model=Token)
def login(data: UserLogin, db: Session = Depends(get_db)):
    u = db.query(User).filter(User.email == data.email.lower()).first()
    if not u:
        raise HTTPException(401, "Invalid email or password")

    now = datetime.now(timezone.utc)
    lockout_until = _aware(u.lockout_until)
    if lockout_until:
        if lockout_until > now:
            minutes_left = math.ceil((lockout_until - now).total_seconds() / 60)
            raise HTTPException(
                403,
                f"Account locked due to too many failed attempts. Try again in {minutes_left} minutes.",
            )
        u.lockout_until = None
        u.failed_login_attempts = 0
        db.commit()

    if not verify_password(data.password, u.password_hash):
        # Atomic increment so parallel guesses can't slip past the limit,
        # and NULL legacy values don't crash.
        db.execute(
            update(User)
            .where(User.id == u.id)
            .values(failed_login_attempts=func.coalesce(User.failed_login_attempts, 0) + 1)
        )
        db.commit()
        db.refresh(u)
        if (u.failed_login_attempts or 0) >= MAX_FAILED_ATTEMPTS:
            u.lockout_until = now + timedelta(minutes=LOCKOUT_MINUTES)
            db.commit()
            raise HTTPException(
                403,
                f"Too many failed attempts. Account locked for {LOCKOUT_MINUTES} minutes.",
            )
        # Generic message: don't reveal that the account exists.
        raise HTTPException(401, "Invalid email or password")

    if getattr(u, "is_suspended", False):
        raise HTTPException(403, "Your account has been suspended. Please contact ShiftHub support.")

    if password_needs_rehash(data.password, u.password_hash):
        u.password_hash = hash_password(data.password)
    u.failed_login_attempts = 0
    u.lockout_until = None
    db.commit()
    db.refresh(u)
    return _token_response(u)


@router.get("/verify")
def verify(token: str, db: Session = Depends(get_db)):
    if not token or not token.strip():
        raise HTTPException(400, "Invalid or expired verification link")
    u = db.query(User).filter(User.verify_token == hash_token(token.strip())).first()
    if not u:
        raise HTTPException(400, "Invalid or expired verification link")
    expires = _aware(getattr(u, "verify_expires", None))
    if expires is not None and expires < datetime.now(timezone.utc):
        raise HTTPException(400, "Verification link expired. Please request a new one.")
    u.is_verified = True
    u.verify_token = ""
    u.verify_expires = None
    db.commit()
    return {"ok": True, "message": "Email verified successfully"}


@router.post("/resend-verification",
             dependencies=[Depends(rate_limit("resend-verification", 5))])
def resend_verification(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.is_verified:
        return {"ok": True, "message": "Email already verified"}
    _send_verification(user)
    db.commit()
    return {"ok": True, "message": "Verification email sent"}


@router.post("/forgot-password",
             dependencies=[Depends(rate_limit("forgot-password", 5))])
def forgot(data: ForgotPassword, db: Session = Depends(get_db)):
    u = db.query(User).filter(User.email == data.email.lower()).first()
    if u:
        token = new_token()
        u.reset_token = hash_token(token)
        u.reset_expires = datetime.now(timezone.utc) + timedelta(minutes=30)
        db.commit()
        link = f"{settings.APP_BASE_URL}/#/reset?token={token}"
        send_email(
            to=u.email,
            to_name=u.full_name,
            subject="Reset your ShiftHub password",
            html=reset_email(u.full_name, link),
        )
    return {"ok": True, "message": "If the email exists, a reset link has been sent."}


@router.post("/reset-password")
def reset(data: ResetPassword, db: Session = Depends(get_db)):
    if not data.token or not data.token.strip():
        raise HTTPException(400, "Invalid or expired reset token")
    u = db.query(User).filter(User.reset_token == hash_token(data.token.strip())).first()
    expires = _aware(u.reset_expires) if u else None
    if not u or not expires or expires < datetime.now(timezone.utc):
        raise HTTPException(400, "Invalid or expired reset token")
    u.password_hash = hash_password(data.new_password)
    u.reset_token = ""
    u.reset_expires = None
    u.failed_login_attempts = 0
    u.lockout_until = None
    # Revoke every JWT issued before the reset.
    u.token_version = (getattr(u, "token_version", 0) or 0) + 1
    db.commit()
    return {"ok": True, "message": "Password reset successful"}
