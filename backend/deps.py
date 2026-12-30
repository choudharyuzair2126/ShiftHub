import re

from fastapi import Depends, HTTPException, Request
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy.orm import Session

from .database import get_db
from .models import User
from .security import decode_token_payload

oauth2 = OAuth2PasswordBearer(tokenUrl="/api/auth/login", auto_error=False)

# LIMITED LOGIN: a suspended user can sign in, but their token may ONLY
# use these endpoints (see their reason, appeal, resubmit verification,
# contact form, resend email-verification). This allowlist in the auth
# dependency is the real gate — every other authenticated endpoint
# returns 403 for a suspended token, including ones added later.
_SUSPENDED_ALLOWED = {
    ("GET", "/api/users/me"),
    ("POST", "/api/users/me/appeal"),
    # A suspended user may still delete their own account.
    ("POST", "/api/users/me/delete"),
    ("DELETE", "/api/users/me/delete"),
    ("GET", "/api/verification/me"),
    ("POST", "/api/verification/submit"),
    ("POST", "/api/verification/cancel"),
    ("POST", "/api/contact"),
    ("POST", "/api/auth/resend-verification"),
}
_SUSPENDED_ALLOWED_RE = re.compile(r"^/api/verification/files/\d+$")


def _suspended_allowed(request) -> bool:
    if request is None:
        return False
    path = request.url.path.rstrip("/") or "/"
    if (request.method.upper(), path) in _SUSPENDED_ALLOWED:
        return True
    return (request.method.upper() == "GET"
            and bool(_SUSPENDED_ALLOWED_RE.match(path)))


def _suspended_detail(user: User) -> str:
    reason = (getattr(user, "suspension_reason", "") or "").strip()
    detail = "Your account is suspended (limited access)."
    if reason:
        detail += f" Reason: {reason}"
    detail += (" You can open your account-status page to appeal or "
               "resubmit verification.")
    return detail


def get_current_user(request: Request, token: str = Depends(oauth2),
                     db: Session = Depends(get_db)) -> User:
    if not token:
        raise HTTPException(status_code=401, detail="Not authenticated")
    payload = decode_token_payload(token)
    if not payload:
        raise HTTPException(status_code=401, detail="Invalid token")
    try:
        uid = int(payload.get("sub"))
    except (TypeError, ValueError):
        raise HTTPException(status_code=401, detail="Invalid token")
    user = db.get(User, uid)
    if not user:
        raise HTTPException(status_code=401, detail="User not found")
    # Password reset bumps token_version, revoking all older JWTs.
    if int(payload.get("tv") or 0) != int(getattr(user, "token_version", 0) or 0):
        raise HTTPException(status_code=401, detail="Session expired. Please log in again.")
    if getattr(user, "is_suspended", False) and not _suspended_allowed(request):
        raise HTTPException(status_code=403, detail=_suspended_detail(user))
    return user


def optional_current_user(request: Request, token: str = Depends(oauth2),
                          db: Session = Depends(get_db)):
    """Like get_current_user but returns None instead of raising (public
    pages that behave differently for the owner/admin). A suspended
    token is the exception: outside the limited-access allowlist it
    still gets 403 rather than silently becoming a guest."""
    if not token:
        return None
    try:
        return get_current_user(request=request, token=token, db=db)
    except HTTPException as e:
        if e.status_code == 403 and "suspended" in str(e.detail).lower():
            raise
        return None


def require_role(role: str):
    def _dep(user: User = Depends(get_current_user)) -> User:
        if user.role != role:
            raise HTTPException(status_code=403, detail=f"Requires {role} role")
        return user
    return _dep
