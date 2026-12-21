import base64
import hashlib
import secrets
from datetime import datetime, timedelta
from typing import Optional

import bcrypt
from jose import JWTError, jwt

from .config import get_settings

settings = get_settings()


def _prehash(password: str) -> bytes:
    """SHA-256 + base64 pre-hash so bcrypt's 72-byte limit can't make two
    different long passwords equivalent (and never splits a UTF-8 char)."""
    digest = hashlib.sha256(password.encode("utf-8")).digest()
    return base64.b64encode(digest)  # 44 bytes, safely under 72


def _legacy_bytes(password: str) -> bytes:
    return password.encode("utf-8")[:72]


def hash_password(password: str) -> str:
    return bcrypt.hashpw(_prehash(password), bcrypt.gensalt(rounds=12)).decode("utf-8")


def verify_password(password: str, password_hash: str) -> bool:
    """Verify against new pre-hashed hashes, falling back to legacy
    truncated-bcrypt hashes so existing accounts keep working."""
    try:
        if bcrypt.checkpw(_prehash(password), password_hash.encode("utf-8")):
            return True
    except (ValueError, TypeError):
        return False
    try:
        return bcrypt.checkpw(_legacy_bytes(password), password_hash.encode("utf-8"))
    except (ValueError, TypeError):
        return False


def password_needs_rehash(password: str, password_hash: str) -> bool:
    """True if this password only matches via the legacy scheme."""
    try:
        if bcrypt.checkpw(_prehash(password), password_hash.encode("utf-8")):
            return False
        return bcrypt.checkpw(_legacy_bytes(password), password_hash.encode("utf-8"))
    except (ValueError, TypeError):
        return False


def create_token(user_id: int, token_version: int = 0) -> str:
    exp = datetime.utcnow() + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    return jwt.encode(
        {"sub": str(user_id), "tv": int(token_version or 0), "exp": exp},
        settings.SECRET_KEY, algorithm="HS256",
    )


def decode_token_payload(token: str) -> Optional[dict]:
    try:
        return jwt.decode(token, settings.SECRET_KEY, algorithms=["HS256"])
    except (JWTError, TypeError, ValueError):
        return None


def decode_token(token: str) -> Optional[int]:
    payload = decode_token_payload(token)
    if not payload:
        return None
    try:
        return int(payload.get("sub"))
    except (TypeError, ValueError):
        return None


def new_token() -> str:
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    """SHA-256 of a verify/reset token — only the hash is stored in the DB."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()
