import math
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import case, func, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..cities import validate_city
from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import User
from ..ratelimit import cooldown_ok, rate_limit
from ..schemas import (ConfirmEmailChange, ForgotPassword, ResetPassword,
                       Token, UserLogin, UserRegister)
from ..security import (
    create_token, hash_password, hash_token, new_token,
    password_needs_rehash, verify_password,
)
from ..serializers import user_out
from ..services.email_service import (email_changed_notice_email,
                                      reset_email, send_email,
                                      verification_email)

router = APIRouter(prefix="/api/auth", tags=["auth"])
settings = get_settings()

MAX_FAILED_ATTEMPTS = 5
_DUMMY_HASH = None


def _dummy_verify(password: str) -> None:
    """Burn the same bcrypt time for unknown emails as for real accounts,
    so response timing doesn't reveal whether an account exists."""
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        _DUMMY_HASH = hash_password("shifthub-timing-equalizer")
    verify_password(password, _DUMMY_HASH)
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


def _user_by_email(db: Session, email: str):
    """Case-insensitive lookup (M6): legacy mixed-case rows must match,
    and a differently-cased re-register must not create a duplicate."""
    return (db.query(User)
            .filter(func.lower(User.email) == (email or "").strip().lower())
            .order_by(User.id).first())


def _token_response(user: User) -> Token:
    return Token(
        access_token=create_token(user.id, getattr(user, "token_version", 0) or 0),
        user=user_out(user),
    )


@router.post("/register", response_model=Token,
             dependencies=[Depends(rate_limit("register", 10))])
def register(data: UserRegister, db: Session = Depends(get_db)):
    # Full AI-backed city check here (sync endpoint = threadpool), not in
    # the schema validator on the event loop. Release the DB session
    # first so no connection is held during the AI call (M4).
    db.close()
    try:
        data.city = validate_city(data.city)
    except ValueError as e:
        raise HTTPException(422, str(e))
    if _user_by_email(db, data.email):
        raise HTTPException(400, "Email already registered")
    # An address another user is mid-change to (unexpired pending) is
    # also taken, so their confirmation cannot collide with this signup.
    now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
    pending_taken = db.query(User.id).filter(
        func.lower(func.coalesce(User.pending_email, ""))
        == str(data.email).strip().lower(),
        User.email_change_expires.isnot(None),
        User.email_change_expires > now_naive,
    ).first()
    if pending_taken:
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


@router.post("/login", response_model=Token,
             dependencies=[Depends(rate_limit("login", 60))])
def login(data: UserLogin, db: Session = Depends(get_db)):
    u = _user_by_email(db, data.email)
    if not u:
        db.close()  # don't hold a connection during bcrypt (M4)
        _dummy_verify(data.password)
        raise HTTPException(401, "Invalid email or password")

    now = datetime.now(timezone.utc)
    # Claim an attempt slot ATOMICALLY before verifying the password.
    # Checking the lock first and incrementing after a failed verify let
    # many parallel guesses all pass the check before any increment
    # landed. Now at most MAX_FAILED_ATTEMPTS attempts are ever verified
    # per lockout window: the conditional increment only succeeds while
    # unlocked and under the cap. A successful login resets the counter,
    # so normal users never notice.
    # DB datetimes are naive UTC; compare in that frame inside SQL.
    now_naive = now.replace(tzinfo=None)
    claimed = db.execute(
        update(User)
        .where(
            User.id == u.id,
            # Unlocked and under the cap, OR lock expired (fresh window:
            # counter restarts at 1 for this attempt).
            ((User.lockout_until.is_(None))
             & (func.coalesce(User.failed_login_attempts, 0) < MAX_FAILED_ATTEMPTS))
            | (User.lockout_until <= now_naive),
        )
        .values(
            failed_login_attempts=case(
                (User.lockout_until <= now_naive, 1),
                else_=func.coalesce(User.failed_login_attempts, 0) + 1,
            ),
            lockout_until=None,
        )
    )
    db.commit()
    if claimed.rowcount == 0:
        db.refresh(u)
        lockout_until = _aware(u.lockout_until)
        if lockout_until and lockout_until > now:
            minutes_left = math.ceil((lockout_until - now).total_seconds() / 60)
            raise HTTPException(
                403,
                f"Account locked due to too many failed attempts. Try again in {minutes_left} minutes.",
            )
        # Cap reached by parallel attempts but lock not yet stamped.
        raise HTTPException(
            403,
            f"Too many failed attempts. Account locked for {LOCKOUT_MINUTES} minutes.",
        )
    db.refresh(u)
    attempts = u.failed_login_attempts or 0
    uid, pw_hash = u.id, u.password_hash
    db.close()  # release connection during bcrypt (M4)

    if not verify_password(data.password, pw_hash):
        if attempts >= MAX_FAILED_ATTEMPTS:
            db.execute(
                update(User).where(User.id == uid)
                .values(lockout_until=now + timedelta(minutes=LOCKOUT_MINUTES))
            )
            db.commit()
            raise HTTPException(
                403,
                f"Too many failed attempts. Account locked for {LOCKOUT_MINUTES} minutes.",
            )
        # Generic message: don't reveal that the account exists.
        raise HTTPException(401, "Invalid email or password")

    # H1: correct password always resets the counter/lockout, even for a
    # suspended account — otherwise repeated correct-password logins
    # while suspended permanently lock the account after reactivation.
    # Suspended users DO get a token (limited-access mode): the auth
    # dependency restricts it to /me, appeal, verification and contact.
    values = {"failed_login_attempts": 0, "lockout_until": None}
    if password_needs_rehash(data.password, pw_hash):
        values["password_hash"] = hash_password(data.password)
    db.execute(update(User).where(User.id == uid).values(**values))
    db.commit()
    u = db.get(User, uid)
    return _token_response(u)


@router.get("/verify", dependencies=[Depends(rate_limit("verify-email", 30))])
def verify(token: str, db: Session = Depends(get_db)):
    if not token or not token.strip():
        raise HTTPException(400, "Invalid or expired verification link")
    u = db.query(User).filter(User.verify_token == hash_token(token.strip())).first()
    if not u:
        raise HTTPException(400, "Invalid or expired verification link")
    expires = _aware(getattr(u, "verify_expires", None))
    if expires is None or expires < datetime.now(timezone.utc):  # legacy NULL = expired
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


@router.post("/confirm-email-change", response_model=Token,
             dependencies=[Depends(rate_limit("confirm-email-change", 10))])
def confirm_email_change(data: ConfirmEmailChange,
                         db: Session = Depends(get_db)):
    """Public: the token (sent to the NEW address) identifies the user.
    Swaps the email, marks it verified, revokes old sessions
    (token_version bump) and returns a fresh token + user. The old
    address is notified. Single-use: the claim only lands while this
    exact token hash is still stored."""
    token_hash = hash_token(data.token.strip())
    u = db.query(User).filter(User.email_change_token == token_hash).first()
    if not u or not (u.pending_email or "").strip():
        raise HTTPException(400, "Invalid or expired email-change link")
    expires = _aware(getattr(u, "email_change_expires", None))
    if expires is None or expires < datetime.now(timezone.utc):
        raise HTTPException(
            400, "Email-change link expired. Please request a new one.")
    new_email = u.pending_email.strip().lower()
    old_email, name = u.email, u.full_name
    # Someone may have taken the address since the request (registered,
    # or another pending change confirmed first): refuse, and clear the
    # now-useless pending state so the user can start over.
    now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
    clash = db.query(User.id).filter(
        User.id != u.id,
        (func.lower(User.email) == new_email)
        | ((func.lower(func.coalesce(User.pending_email, "")) == new_email)
           & (User.email_change_expires.isnot(None))
           & (User.email_change_expires > now_naive)),
    ).first()
    if clash:
        db.execute(update(User).where(
            User.id == u.id, User.email_change_token == token_hash)
            .values(pending_email="", email_change_token="",
                    email_change_expires=None))
        db.commit()
        raise HTTPException(
            409, "That email is already in use. "
                 "Please request a change to a different address.")
    claimed = db.execute(
        update(User)
        .where(User.id == u.id, User.email_change_token == token_hash)
        .values(
            email=new_email,
            is_verified=True,
            pending_email="",
            email_change_token="",
            email_change_expires=None,
            token_version=func.coalesce(User.token_version, 0) + 1,
        )
    )
    if claimed.rowcount == 0:  # replay / cancelled meanwhile
        db.rollback()
        raise HTTPException(400, "Invalid or expired email-change link")
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "That email is already in use")
    u = db.get(User, u.id)
    try:
        send_email(to=old_email, to_name=name,
                   subject="Your ShiftHub email was changed",
                   html=email_changed_notice_email(name, new_email))
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Email-changed notice queue failed: "
              f"{type(e).__name__}: {e}")
    return _token_response(u)


@router.post("/forgot-password",
             dependencies=[Depends(rate_limit("forgot-password", 5))])
def forgot(data: ForgotPassword, db: Session = Depends(get_db)):
    # Per-email cooldown: repeated requests must not invalidate the
    # victim's previous reset link or email-bomb them. Response stays
    # generic either way.
    if not cooldown_ok(f"forgot:{data.email.lower()}", 60):
        return {"ok": True, "message": "If the email exists, a reset link has been sent."}
    u = _user_by_email(db, data.email)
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


@router.post("/reset-password", dependencies=[Depends(rate_limit("reset-password", 10))])
def reset(data: ResetPassword, db: Session = Depends(get_db)):
    if not data.token or not data.token.strip():
        raise HTTPException(400, "Invalid or expired reset token")
    token_hash = hash_token(data.token.strip())
    u = db.query(User).filter(User.reset_token == token_hash).first()
    expires = _aware(u.reset_expires) if u else None
    if not u or not expires or expires < datetime.now(timezone.utc):
        raise HTTPException(400, "Invalid or expired reset token")
    # Single-use claim: only the request that still sees this exact token
    # wins; a parallel replay updates 0 rows. Also revokes prior JWTs.
    result = db.execute(
        update(User)
        .where(User.id == u.id, User.reset_token == token_hash)
        .values(
            password_hash=hash_password(data.new_password),
            reset_token=None,
            reset_expires=None,
            failed_login_attempts=0,
            lockout_until=None,
            token_version=func.coalesce(User.token_version, 0) + 1,
        )
    )
    if result.rowcount == 0:
        db.rollback()
        raise HTTPException(400, "Invalid or expired reset token")
    db.commit()
    return {"ok": True, "message": "Password reset successful"}
