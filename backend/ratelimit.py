"""Tiny in-memory rate limiter (per process; good enough for single-instance deploys)."""
import ipaddress
import threading
import time
from collections import defaultdict, deque

from fastapi import HTTPException, Request


def client_ip(request: Request) -> str:
    """Real client IP for rate-limit keying.

    Behind Render (the sole ingress), the proxy APPENDS the real client IP
    to X-Forwarded-For. The rightmost entry is therefore the one Render
    added and cannot be spoofed by the client, whereas the leftmost entry
    is whatever the client sent — trusting it (uvicorn
    --forwarded-allow-ips='*') lets an attacker rotate fake IPs and bypass
    every IP limit. So: parse the header ourselves and take the rightmost
    valid IP; fall back to the socket peer when there is no header (local
    dev / direct connections). NOTE: this assumes deployment behind a
    trusted proxy that appends XFF (Render does); do not expose the app
    directly to the internet without such a proxy.
    """
    xff = request.headers.get("x-forwarded-for", "")
    if xff:
        for part in reversed(xff.split(",")):
            part = part.strip()
            try:
                return str(ipaddress.ip_address(part))
            except ValueError:
                continue
    return request.client.host if request.client else "unknown"

_lock = threading.Lock()
_hits = defaultdict(deque)


def check_rate_limit(key: str, max_requests: int, window_seconds: int = 3600) -> None:
    """Record one hit against `key` or raise 429. Shared by the
    dependency below and in-handler checks that must share a bucket
    with a dependency (e.g. suspension appeals via the contact form
    count against the same per-user appeal limit)."""
    now = time.time()
    with _lock:
        _prune(now)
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


def rate_limit(key_prefix: str, max_requests: int, window_seconds: int = 3600, per_user: bool = False):
    """FastAPI dependency factory. Keyed by client IP, or by user id if per_user
    (falls back to IP when unauthenticated — resolved lazily from the JWT sub
    without a DB hit)."""
    def _dep(request: Request):
        ident = client_ip(request)
        if per_user:
            auth = request.headers.get("authorization", "")
            if auth.lower().startswith("bearer "):
                from .security import decode_token_payload
                payload = decode_token_payload(auth[7:])
                if payload and payload.get("sub"):
                    ident = f"user:{payload['sub']}"
        check_rate_limit(f"{key_prefix}:{ident}", max_requests, window_seconds)
    return _dep


def _prune(now: float) -> None:
    """Bound _hits memory: drop buckets idle for over an hour (the longest
    window in use) once the table grows large. Caller holds _lock."""
    if len(_hits) <= 5000:
        return
    # Longest window in use is 86400 (appeals); only drop buckets idle
    # longer than that so pruning can never reset a daily limit.
    stale = [k for k, b in _hits.items() if not b or b[-1] <= now - 90000]
    for k in stale:
        del _hits[k]
    # Hard cap: per-email buckets (forgot/register/contact) let a
    # distributed flood mint unbounded distinct keys inside one window.
    # Past 50k keys, evict the least-recently-active buckets down to
    # 40k. Evicting a bucket resets that one key's limit — the lesser
    # evil vs unbounded memory on a small instance, and only reachable
    # under a flood that has already minted 50k distinct keys.
    if len(_hits) > 50000:
        by_last = sorted(_hits.items(),
                         key=lambda kv: kv[1][-1] if kv[1] else 0)
        for k, _b in by_last[:len(_hits) - 40000]:
            del _hits[k]


def cooldown_ok(key: str, seconds: int) -> bool:
    """True (and records the hit) if `key` was not used within `seconds`.
    Used e.g. for the per-email forgot-password cooldown."""
    now = time.time()
    with _lock:
        _prune(now)
        bucket = _hits[f"cooldown:{key}"]
        while bucket and bucket[0] <= now - seconds:
            bucket.popleft()
        if bucket:
            return False
        bucket.append(now)
        return True
