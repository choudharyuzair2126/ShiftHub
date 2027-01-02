import math
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from sqlalchemy import case, func, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..cities import validate_city
from ..config import get_settings
from ..database import get_db
from ..deps import get_current_user
from ..models import User
from ..ratelimit import check_rate_limit, cooldown_ok, rate_limit
from ..schemas import (ConfirmEmailChange, ForgotPassword, ResetPassword,
                       Token, UserLogin, UserRegister)
from ..security import (
    create_token, hash_password, hash_token, new_token,
    password_needs_rehash, verify_password,
)
from ..serializers import user_out
from ..services.email_service import (clean_header_value,
                                      email_changed_notice_email,
                                      reset_email, send_email,
                                      verification_email)

router = APIRouter(prefix="/api/auth", tags=["auth"])
settings = get_settings()

MAX_FAILED_ATTEMPTS = 5
# Uniform password cap (register/reset/change-password). schemas.py caps
# change-password at 200; register/reset are capped here to match, so a
# password accepted at signup can always be re-entered as the current
# password later. Login is NOT capped: legacy >200 passwords still work.
MAX_PASSWORD_LENGTH = 200


def check_new_password(password: str) -> None:
    if len(password or "") > MAX_PASSWORD_LENGTH:
        raise HTTPException(
            422, f"Password must be at most {MAX_PASSWORD_LENGTH} characters")


def credential_clear_values() -> dict:
    """Values that invalidate every OTHER credential path (H1): any
    outstanding password-reset link, pending email change, and email
    verification link. Callers add token_version bump + their own
    change in the SAME atomic UPDATE, so no old link/session survives
    a credential change."""
    return {
        "reset_token": "", "reset_expires": None,
        "pending_email": "", "email_change_token": "",
        "email_change_expires": None,
        "verify_token": "", "verify_expires": None,
    }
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


def _send_verification(user: User) -> bool:
    token = new_token()
    user.verify_token = hash_token(token)  # only the hash is stored
    user.verify_expires = datetime.now(timezone.utc) + timedelta(hours=VERIFY_TOKEN_HOURS)
    link = f"{settings.APP_BASE_URL}/#/verify?token={token}"
    return send_email(
        to=user.email,
        to_name=user.full_name,
        subject="Verify your ShiftHub account",
        html=verification_email(user.full_name, link), essential=True,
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


def token_json_response(user: User) -> JSONResponse:
    """Token payload as JSON with is_deactivated at top level AND
    inside user (frontend needs it on login to show the reactivate
    screen). Shape is otherwise exactly Token + is_deactivated."""
    payload = _token_response(user).model_dump()
    deactivated = bool(getattr(user, "is_deactivated", False))
    payload["is_deactivated"] = deactivated
    payload["user"]["is_deactivated"] = deactivated
    return JSONResponse(content=jsonable_encoder(payload))


@router.post("/register", response_model=Token,
             # Campus NAT: many students share one IP, so the IP cap is
             # generous; abuse is bounded by the per-email cooldown below
             # and email verification. NOTE (accepted trade-off):
             # "Email already registered" allows account enumeration —
             # kept deliberately for signup usability.
             dependencies=[Depends(rate_limit("register", 60))])
def register(data: UserRegister, db: Session = Depends(get_db)):
    check_new_password(data.password)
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
    # Per-email cooldown: repeated signups for the same address are
    # throttled even from rotating IPs (verification-email bombing).
    if not cooldown_ok(f"register:{str(data.email).strip().lower()}", 60):
        raise HTTPException(
            429, "Too many signup attempts for this email. "
                 "Please wait a minute and try again.")

    u = User(
        email=data.email.lower(),
        password_hash=hash_password(data.password),
        # CRLF/control chars stripped: names land in email headers.
        full_name=clean_header_value(data.full_name, 120),
        role=data.role if data.role in ("student", "employer") else "student",
        city=(data.city or "").strip(),
        company_name=clean_header_value(data.company_name or "", 120),
        verify_token="",
        failed_login_attempts=0,
        token_version=0,
        is_primary_admin=False,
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
    return token_json_response(u)


def _verify_login_credentials(data: UserLogin, db: Session) -> User:
    """Shared login/reactivate credential check with atomic lockout
    claim. Returns the user on correct password (suspended and
    deactivated users included — callers decide what token/state they
    get); raises 401/403 otherwise."""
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
            # Stamp the lock ONLY if the counter is still at the cap:
            # a parallel correct login may already have reset it to 0,
            # and this stale failure must not lock a just-proven
            # account (failed=0 + future lockout_until).
            stamped = db.execute(
                update(User)
                .where(User.id == uid,
                       func.coalesce(User.failed_login_attempts, 0)
                       >= MAX_FAILED_ATTEMPTS,
                       User.lockout_until.is_(None))
                .values(lockout_until=now + timedelta(minutes=LOCKOUT_MINUTES))
            )
            db.commit()
            if stamped.rowcount:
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
    # The reset/rehash is conditioned on the password hash we verified:
    # a password change/reset landing during bcrypt must not be
    # overwritten by a rehash of the OLD password (resurrecting it).
    # If the hash moved, re-verify once against the fresh hash (a
    # parallel legacy rehash of the same password still logs in; a
    # real password change rejects the old password).
    for _ in range(2):
        values = {"failed_login_attempts": 0, "lockout_until": None}
        if password_needs_rehash(data.password, pw_hash):
            values["password_hash"] = hash_password(data.password)
        claimed = db.execute(
            update(User)
            .where(User.id == uid, User.password_hash == pw_hash)
            .values(**values))
        db.commit()
        if claimed.rowcount:
            return db.get(User, uid)
        fresh = db.get(User, uid)
        if fresh is None:
            break
        pw_hash = fresh.password_hash
        db.close()  # bcrypt again: don't hold the connection
        if not verify_password(data.password, pw_hash):
            break
    raise HTTPException(401, "Invalid email or password")


@router.post("/login", response_model=Token,
             # Campus NAT: 300/hr per IP; per-account lockout (5 fails)
             # is the real credential-stuffing guard.
             dependencies=[Depends(rate_limit("login", 300))])
def login(data: UserLogin, db: Session = Depends(get_db)):
    # Suspended users get a limited-access token; deactivated users get
    # a token + is_deactivated=true (deps gate restricts both).
    return token_json_response(_verify_login_credentials(data, db))


@router.post("/reactivate", response_model=Token,
             dependencies=[Depends(rate_limit("reactivate", 60))])
def reactivate(data: UserLogin, db: Session = Depends(get_db)):
    """Reactivate a deactivated account with email + password (the
    canonical contract; POST /api/users/me/reactivate {password} with
    the limited token does the same). Same lockout rules as login.
    Reactivation revokes the limited token (token_version bump) and
    returns a fresh full token. Already-active accounts simply get a
    normal login token (idempotent)."""
    u = _verify_login_credentials(data, db)
    if not getattr(u, "is_deactivated", False):
        return token_json_response(u)
    values = credential_clear_values()
    values.update({
        "is_deactivated": False,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        update(User)
        .where(User.id == u.id,
               # Password verified moments ago must still be current:
               # a concurrent password change revokes this reactivation.
               User.password_hash == u.password_hash,
               func.coalesce(User.is_deactivated, False) == True)  # noqa: E712
        .values(**values))
    if claimed.rowcount == 0:
        db.rollback()
        fresh = db.get(User, u.id)
        # Parallel reactivation with the same password already won:
        # idempotent success. Anything else (password changed) = 401.
        if (fresh is not None
                and not getattr(fresh, "is_deactivated", False)
                and fresh.password_hash == u.password_hash):
            return token_json_response(fresh)
        raise HTTPException(401, "Invalid email or password")
    db.commit()
    u = db.get(User, u.id)
    return token_json_response(u)


@router.get("/verify", dependencies=[Depends(rate_limit("verify-email", 600))])
def verify(token: str, db: Session = Depends(get_db)):
    if not token or not token.strip():
        raise HTTPException(400, "Invalid or expired verification link")
    token_hash = hash_token(token.strip())
    u = db.query(User).filter(User.verify_token == token_hash).first()
    if not u:
        raise HTTPException(400, "Invalid or expired verification link")
    expires = _aware(getattr(u, "verify_expires", None))
    if expires is None or expires < datetime.now(timezone.utc):  # legacy NULL = expired
        raise HTTPException(400, "Verification link expired. Please request a new one.")
    # Single-use claim (same pattern as reset/email-change): only the
    # request that still sees this exact token hash wins, so parallel
    # replays cannot both succeed or resurrect a replaced link.
    claimed = db.execute(
        update(User)
        .where(User.id == u.id, User.verify_token == token_hash,
               User.verify_expires.isnot(None),
               User.verify_expires
               > datetime.now(timezone.utc).replace(tzinfo=None))
        .values(is_verified=True, verify_token="", verify_expires=None))
    if claimed.rowcount == 0:
        db.rollback()
        raise HTTPException(400, "Invalid or expired verification link")
    db.commit()
    return {"ok": True, "message": "Email verified successfully"}


@router.post("/resend-verification",
             # Authenticated: limit per user, not per campus-NAT IP.
             dependencies=[Depends(rate_limit("resend-verification", 10,
                                              per_user=True))])
def resend_verification(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if user.is_verified:
        return {"ok": True, "message": "Email already verified"}
    if not _send_verification(user):
        # Mail could not even queue: do NOT commit the rotated token,
        # or the previous (possibly delivered) link dies for nothing.
        db.rollback()
        raise HTTPException(
            503, "Email could not be sent right now. "
                 "Please try again in a few minutes.")
    db.commit()
    return {"ok": True, "message": "Verification email sent"}


@router.post("/confirm-email-change", response_model=Token,
             dependencies=[Depends(rate_limit("confirm-email-change", 300))])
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
    # Suspended/deactivated: confirmation is blocked, but the token is
    # NOT consumed — after reactivation/reactivation of access the same
    # link works until it expires (or the user cancels it, which the
    # limited-login allowlist permits).
    if getattr(u, "is_suspended", False):
        raise HTTPException(
            403, "Your account is suspended, so the email change cannot "
                 "be confirmed right now. The link stays valid until it "
                 "expires; you can also cancel the pending change from "
                 "your account-status page.")
    if getattr(u, "is_deactivated", False):
        raise HTTPException(
            403, "Your account is deactivated, so the email change "
                 "cannot be confirmed right now. Reactivate your "
                 "account first; the link stays valid until it expires.")
    new_email = u.pending_email.strip().lower()
    old_email, name = u.email, u.full_name
    # Someone may have taken the address since the request (registered,
    # or another pending change confirmed first): refuse with a clear
    # error but do NOT clear the pending state — the clash may be a
    # temporary pending change by someone else, and silently clearing
    # would strand this user with a dead link and no explanation. They
    # can cancel and request a different address.
    now_naive = datetime.now(timezone.utc).replace(tzinfo=None)
    clash = db.query(User.id).filter(
        User.id != u.id,
        (func.lower(User.email) == new_email)
        | ((func.lower(func.coalesce(User.pending_email, "")) == new_email)
           & (User.email_change_expires.isnot(None))
           & (User.email_change_expires > now_naive)),
    ).first()
    if clash:
        raise HTTPException(
            409, "That email is already in use. "
                 "Please cancel this change and request a different address.")
    # H1: confirming an email change also kills any outstanding
    # password-reset and email-verification links, and revokes sessions.
    values = credential_clear_values()
    values.update({
        "email": new_email,
        "is_verified": True,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    claimed = db.execute(
        update(User)
        .where(User.id == u.id, User.email_change_token == token_hash,
               # Re-check state in the claim itself: a suspension /
               # deactivation / expiry landing after the reads above
               # must not be bypassed by this confirmation.
               User.email_change_expires.isnot(None),
               User.email_change_expires > now_naive,
               func.coalesce(User.is_suspended, False) == False,  # noqa: E712
               func.coalesce(User.is_deactivated, False) == False)  # noqa: E712
        .values(**values)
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
                   html=email_changed_notice_email(name, new_email), essential=True)
    except Exception as e:  # send_email queues; guard anyway
        print(f"⚠️  Email-changed notice queue failed: "
              f"{type(e).__name__}: {e}")
    return token_json_response(u)


@router.post("/forgot-password",
             # Campus NAT: many students share one IP, so the IP cap
             # is generous (120/hr); the per-email limits below are
             # the real anti-bombing guard.
             dependencies=[Depends(rate_limit("forgot-password", 120))])
def forgot(data: ForgotPassword, db: Session = Depends(get_db)):
    # Per-email cooldown (60s) + hourly cap (5/hr): repeated requests
    # must not invalidate the victim's previous reset link or
    # email-bomb them, even from rotating IPs. Response stays generic
    # either way (keyed by the submitted address, so no existence
    # oracle).
    email_key = data.email.strip().lower()
    try:
        check_rate_limit(f"forgot-email:{email_key}", 5)
    except HTTPException:
        return {"ok": True, "message": "If the email exists, a reset link has been sent."}
    if not cooldown_ok(f"forgot:{email_key}", 60):
        return {"ok": True, "message": "If the email exists, a reset link has been sent."}
    u = _user_by_email(db, data.email)
    if u:
        old_token, old_expires = u.reset_token, u.reset_expires
        token = new_token()
        u.reset_token = hash_token(token)
        u.reset_expires = datetime.now(timezone.utc) + timedelta(minutes=30)
        db.commit()
        link = f"{settings.APP_BASE_URL}/#/reset?token={token}"
        if not send_email(
            to=u.email,
            to_name=u.full_name,
            subject="Reset your ShiftHub password",
            html=reset_email(u.full_name, link), essential=True,
        ):
            # Queue full: restore the previous link instead of leaving
            # the account with a rotated token nobody received.
            db.execute(
                update(User)
                .where(User.id == u.id,
                       User.reset_token == hash_token(token))
                .values(reset_token=old_token, reset_expires=old_expires))
            db.commit()
    return {"ok": True, "message": "If the email exists, a reset link has been sent."}


@router.post("/reset-password", dependencies=[Depends(rate_limit("reset-password", 300))])
def reset(data: ResetPassword, db: Session = Depends(get_db)):
    check_new_password(data.new_password)
    if not data.token or not data.token.strip():
        raise HTTPException(400, "Invalid or expired reset token")
    token_hash = hash_token(data.token.strip())
    u = db.query(User).filter(User.reset_token == token_hash).first()
    expires = _aware(u.reset_expires) if u else None
    if not u or not expires or expires < datetime.now(timezone.utc):
        raise HTTPException(400, "Invalid or expired reset token")
    # Single-use claim: only the request that still sees this exact token
    # wins; a parallel replay updates 0 rows. Also revokes prior JWTs.
    # H1: reset also kills pending email-change + verification links
    # and revokes sessions. Using the reset link proves control of the
    # mailbox, so the email counts as verified. Suspension/deactivation
    # are NOT lifted by a reset.
    values = credential_clear_values()
    values.update({
        "password_hash": hash_password(data.new_password),
        "is_verified": True,
        "failed_login_attempts": 0,
        "lockout_until": None,
        "token_version": func.coalesce(User.token_version, 0) + 1,
    })
    result = db.execute(
        update(User)
        .where(User.id == u.id, User.reset_token == token_hash,
               User.reset_expires.isnot(None),
               User.reset_expires
               > datetime.now(timezone.utc).replace(tzinfo=None))
        .values(**values)
    )
    if result.rowcount == 0:
        db.rollback()
        raise HTTPException(400, "Invalid or expired reset token")
    db.commit()
    return {"ok": True, "message": "Password reset successful"}
