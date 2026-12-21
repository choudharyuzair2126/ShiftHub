"""Tiny in-memory rate limiter (per process; good enough for single-instance deploys)."""
import threading
import time
from collections import defaultdict, deque

from fastapi import HTTPException, Request

_lock = threading.Lock()
_hits = defaultdict(deque)


def rate_limit(key_prefix: str, max_requests: int, window_seconds: int = 3600, per_user: bool = False):
    """FastAPI dependency factory. Keyed by client IP, or by user id if per_user
    (falls back to IP when unauthenticated — resolved lazily from the JWT sub
    without a DB hit)."""
    def _dep(request: Request):
        ident = request.client.host if request.client else "unknown"
        if per_user:
            auth = request.headers.get("authorization", "")
            if auth.lower().startswith("bearer "):
                from .security import decode_token_payload
                payload = decode_token_payload(auth[7:])
                if payload and payload.get("sub"):
                    ident = f"user:{payload['sub']}"
        key = f"{key_prefix}:{ident}"
        now = time.time()
        with _lock:
            bucket = _hits[key]
            while bucket and bucket[0] <= now - window_seconds:
                bucket.popleft()
            if len(bucket) >= max_requests:
                retry = int(bucket[0] + window_seconds - now) + 1
                raise HTTPException(
                    429,
                    f"Too many requests. Please try again in {max(retry // 60, 1)} minutes.",
                    headers={"Retry-After": str(retry)},
                )
            bucket.append(now)
    return _dep
