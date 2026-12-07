import math
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from ..database import get_db
from ..models import User
from ..schemas import UserRegister, UserLogin, Token, UserOut, ForgotPassword, ResetPassword
from ..security import hash_password, verify_password, create_token, new_token
from ..config import get_settings
from ..deps import get_current_user
from ..services.email_service import send_email, verification_email, reset_email

router = APIRouter(prefix="/api/auth", tags=["auth"])
settings = get_settings()

MAX_FAILED_ATTEMPTS = 5
LOCKOUT_MINUTES = 15

def _send_verification(user: User) -> None:
    user.verify_token = new_token()
    link = f"{settings.APP_BASE_URL}/#/verify?token={user.verify_token}"
    send_email(
        to=user.email,
        to_name=user.full_name,
        subject="Verify your ShiftHub account",
        html=verification_email(user.full_name, link),
    )

@router.post("/register", response_model=Token)
def register(data: UserRegister, db: Session = Depends(get_db)):
    if db.query(User).filter(User.email == data.email.lower()).first():
        raise HTTPException(400, "Email already registered")

    u = User(
        email=data.email.lower(),
        password_hash=hash_password(data.password),
        full_name=data.full_name,
        role=data.role if data.role in ("student", "employer") else "student",
        city=data.city or "",
        verify_token="",
    )
    db.add(u)
    db.commit()
    db.refresh(u)

    _send_verification(u)
    db.commit()
    db.refresh(u)

    return Token(access_token=create_token(u.id), user=UserOut.model_validate(u))

@router.post("/login", response_model=Token)
def login(data: UserLogin, db: Session = Depends(get_db)):
    u = db.query(User).filter(User.email == data.email.lower()).first()
    
    # 1. Check if user exists
    if not u:
        raise HTTPException(401, "Invalid email or password")

    # 2. Check if the account is currently locked out (with Timezone safety)
    now = datetime.now(timezone.utc)
    if u.lockout_until:
        lockout_until = u.lockout_until
        # Ensure the DB datetime has timezone info attached
        if lockout_until.tzinfo is None:
            lockout_until = lockout_until.replace(tzinfo=timezone.utc)
            
        if lockout_until > now:
            seconds_left = (lockout_until - now).total_seconds()
            minutes_left = math.ceil(seconds_left / 60)
            raise HTTPException(403, f"Account locked due to too many failed attempts. Try again in {minutes_left} minutes.")
        else:
            # Lockout expired, reset the counters automatically
            u.lockout_until = None
            u.failed_login_attempts = 0
            db.commit()

    # 3. Verify password
    if not verify_password(data.password, u.password_hash):
        u.failed_login_attempts += 1
        
        # Lock the account if threshold is reached
        if u.failed_login_attempts >= MAX_FAILED_ATTEMPTS:
            u.lockout_until = now + timedelta(minutes=LOCKOUT_MINUTES)
            db.commit()
            raise HTTPException(403, f"Too many failed attempts. Account locked for {LOCKOUT_MINUTES} minutes.")
        
        db.commit()
        attempts_left = MAX_FAILED_ATTEMPTS - u.failed_login_attempts
        raise HTTPException(401, f"Invalid email or password. {attempts_left} attempts remaining.")

    # 4. Successful login: Reset attempts and lockout
    u.failed_login_attempts = 0
    u.lockout_until = None
    db.commit()

    return Token(access_token=create_token(u.id), user=UserOut.model_validate(u))


@router.get("/verify")
def verify(token: str, db: Session = Depends(get_db)):
    u = db.query(User).filter(User.verify_token == token).first()
    if not u:
        raise HTTPException(400, "Invalid or expired verification link")
    u.is_verified = True
    u.verify_token = ""
    db.commit()
    return {"ok": True, "message": "Email verified successfully"}

@router.post("/resend-verification")
def resend_verification(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.is_verified:
        return {"ok": True, "message": "Email already verified"}
    _send_verification(user)
    db.commit()
    return {"ok": True, "message": "Verification email sent"}

@router.post("/forgot-password")
def forgot(data: ForgotPassword, db: Session = Depends(get_db)):
    u = db.query(User).filter(User.email == data.email.lower()).first()
    if u:
        u.reset_token = new_token()
        u.reset_expires = datetime.now(timezone.utc) + timedelta(minutes=30)
        db.commit()
        link = f"{settings.APP_BASE_URL}/#/reset?token={u.reset_token}"
        send_email(
            to=u.email,
            to_name=u.full_name,
            subject="Reset your ShiftHub password",
            html=reset_email(u.full_name, link),
        )
    return {"ok": True, "message": "If the email exists, a reset link has been sent."}

@router.post("/reset-password")
def reset(data: ResetPassword, db: Session = Depends(get_db)):
    u = db.query(User).filter(User.reset_token == data.token).first()
    if not u or not u.reset_expires or u.reset_expires < datetime.now(timezone.utc):
        raise HTTPException(400, "Invalid or expired reset token")
    u.password_hash = hash_password(data.new_password)
    u.reset_token = ""
    u.reset_expires = None
    db.commit()
    return {"ok": True, "message": "Password reset successful"}
