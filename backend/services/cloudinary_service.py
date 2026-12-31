"""Resume storage on Cloudinary — private (authenticated) delivery.

Resumes are uploaded with type="authenticated" and an unguessable public_id;
only the public_id is stored in the DB. API responses expose a short-lived
signed URL generated on read, never a permanent public link.
"""
import io
import os
import re
import time
import urllib.parse
import urllib.request
import uuid

import cloudinary
import cloudinary.uploader
import cloudinary.utils

from ..config import get_settings

settings = get_settings()

cloudinary.config(
    cloud_name=settings.CLOUDINARY_CLOUD_NAME,
    api_key=settings.CLOUDINARY_API_KEY,
    api_secret=settings.CLOUDINARY_API_SECRET,
    secure=True,
)

FOLDER = "shifthub/resumes"


def _enabled() -> bool:
    return bool(
        settings.CLOUDINARY_CLOUD_NAME
        and settings.CLOUDINARY_API_KEY
        and settings.CLOUDINARY_API_SECRET
    )


def upload_resume(data: bytes, user_id: int, ext: str = ".pdf") -> str:
    """Upload resume bytes as a private raw asset. Returns the public_id
    to store in users.resume_path (NOT a URL)."""
    if not _enabled():
        raise RuntimeError(
            "Cloudinary is not configured. Please set CLOUDINARY_CLOUD_NAME, "
            "CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in your .env file."
        )
    public_id = f"user_{user_id}_{uuid.uuid4().hex}"
    result = cloudinary.uploader.upload(
        io.BytesIO(data),
        resource_type="raw",
        type="authenticated",
        folder=FOLDER,
        public_id=public_id,
        overwrite=False,
        invalidate=True,
    )
    stored = (result or {}).get("public_id", "")
    if not stored:
        raise RuntimeError("Resume upload failed (no public_id returned)")
    # Keep the extension so signed URLs download with the right type.
    return f"{stored}{ext}" if stored and not stored.endswith(ext) else stored


def resume_signed_url(stored: str, expires_in: int = 3600) -> str:
    """Turn a stored resume_path into a viewable URL.
    - Legacy full http(s) URLs pass through unchanged.
    - New public_ids become short-lived signed authenticated URLs."""
    if not stored:
        return ""
    if stored.startswith(("http://", "https://", "/")):
        return stored
    if not _enabled():
        return ""
    url, _ = cloudinary.utils.cloudinary_url(
        stored,
        resource_type="raw",
        type="authenticated",
        sign_url=True,
        expires_at=int(time.time()) + expires_in,
        secure=True,
    )
    return url


def _delete_legacy_local_resume(stored: str) -> bool:
    """Delete a legacy local resume file (uploads/resumes/<name>) by
    basename only. Returns True if a file was removed (or none existed
    at that exact legacy path)."""
    name = os.path.basename(urllib.parse.urlparse(stored).path)
    if not name or name in (".", ".."):
        return False
    path = os.path.join(_LEGACY_LOCAL_DIR, name)
    try:
        if os.path.isfile(path):
            os.remove(path)
        return True
    except OSError as e:
        print(f"🚨 Legacy local resume delete failed ({name}): {e}")
        return False


def _destroy_variants(pid: str, resource_type: str, delivery: str) -> bool:
    """Destroy a Cloudinary asset, trying the delivery-type and
    extension variants legacy uploads may exist under. True only when
    Cloudinary confirms 'ok' (or 'not found' — already gone)."""
    deliveries = [delivery] + [d for d in ("authenticated", "upload")
                               if d != delivery]
    pids = [pid]
    if "." in pid.rsplit("/", 1)[-1]:
        pids.append(pid.rsplit(".", 1)[0])
    elif resource_type == "raw":
        pids += [pid + ext for ext in (".pdf", ".docx")]
    last = None
    for d in deliveries:
        for candidate in pids:
            try:
                result = cloudinary.uploader.destroy(
                    candidate, resource_type=resource_type, type=d,
                    invalidate=True)
            except Exception as e:  # keep trying variants
                last = e
                continue
            outcome = (result or {}).get("result")
            if outcome == "ok":
                return True
            if outcome == "not found":
                last = None
                continue
            last = RuntimeError(f"destroy returned {outcome!r}")
    if last is not None:
        print(f"🚨 Cloudinary resume delete not confirmed for {pid}: {last}")
        return False
    return True  # every variant already gone


def delete_resume(public_id: str) -> bool:
    """Delete a resume asset, including legacy public URLs (parse the
    public_id/resource_type/delivery type out of the URL) so an old public
    link actually dies when the student re-uploads, and legacy local
    files even when Cloudinary is disabled. Returns True when the file
    is confirmed gone; logs loudly when it cannot be (e.g. a Cloudinary
    asset while Cloudinary credentials are missing)."""
    if not public_id:
        return True
    stored = public_id.strip()
    if stored.startswith("cloudinary:"):
        stored = stored[len("cloudinary:"):]
    if stored.startswith("local:"):
        return _delete_legacy_local_resume(stored[len("local:"):])
    # Legacy local paths delete without Cloudinary credentials.
    if stored.startswith(("/uploads/", "uploads/")) or (
            stored.startswith("/") and "/resumes/" in stored):
        return _delete_legacy_local_resume(stored)
    if not _enabled():
        # A bare filename may still be a legacy local file.
        if "/" not in stored and "://" not in stored:
            if _delete_legacy_local_resume(stored):
                return True
        print("🚨 Cannot delete stored resume: Cloudinary is not "
              "configured, so the remote file may still exist. "
              "Configure Cloudinary and delete it manually.")
        return False
    try:
        if stored.startswith(("http://", "https://")):
            parsed = _parse_cloudinary_url(stored)
            if not parsed:
                # Non-Cloudinary URL: nothing we can delete remotely;
                # a local-looking path still gets the local attempt.
                if "/resumes/" in stored:
                    return _delete_legacy_local_resume(stored)
                print(f"🚨 Cannot parse legacy resume URL for deletion: "
                      f"{stored[:120]}")
                return False
            pid, resource_type, delivery = parsed
            return _destroy_variants(pid, resource_type, delivery)
        return _destroy_variants(stored, "raw", "authenticated")
    except Exception as e:
        print(f"🚨 Resume delete failed: {type(e).__name__}: {e}")
        return False


def _parse_cloudinary_url(url: str):
    """https://res.cloudinary.com/<cloud>/<resource_type>/<delivery>/v123/<public_id>.<ext>
    -> (public_id, resource_type, delivery) or None."""
    try:
        parts = [seg for seg in urllib.parse.urlparse(url).path.split("/") if seg]
        if len(parts) < 4:
            return None
        resource_type, delivery = parts[1], parts[2]
        rest = parts[3:]
        if rest and re.fullmatch(r"v\d+", rest[0]):
            rest = rest[1:]
        if not rest:
            return None
        pid = urllib.parse.unquote("/".join(rest))
        if resource_type != "raw" and "." in pid.rsplit("/", 1)[-1]:
            pid = pid.rsplit(".", 1)[0]
        return pid, resource_type, delivery
    except Exception:
        return None


_ALLOWED_RESUME_HOST = "res.cloudinary.com"
_LEGACY_LOCAL_DIR = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "..", "uploads", "resumes")
)


class _AllowlistRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse redirects to any host other than Cloudinary's CDN."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        host = urllib.parse.urlparse(newurl).hostname or ""
        if host != _ALLOWED_RESUME_HOST:
            raise ValueError(f"Resume redirect to disallowed host: {host}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _legacy_local_bytes(stored: str, max_bytes: int):
    """Serve a legacy local resume (uploads/resumes/<file>) server-side.
    Basename only — no traversal — and the dir is no longer web-mounted."""
    name = os.path.basename(urllib.parse.urlparse(stored).path)
    if not name or name in (".", ".."):
        return None, ".pdf"
    path = os.path.join(_LEGACY_LOCAL_DIR, name)
    if not os.path.isfile(path):
        return None, ".pdf"
    if os.path.getsize(path) > max_bytes:
        raise ValueError("Resume file is too large")
    with open(path, "rb") as f:
        data = f.read(max_bytes + 1)
    return data, _sniff_resume_ext(data)


def _sniff_resume_ext(data: bytes) -> str:
    """Real type from magic bytes. Serving a DOCX as application/pdf (or a
    Cloudinary error page as a resume) makes the browser PDF viewer fail."""
    # ZIP/DOCX first: a DOCX whose stored entry names contain "%PDF-"
    # must not be misread as a PDF.
    if data[:4] == b"PK\x03\x04":
        # Any ZIP (xlsx/jar) starts PK — a real DOCX contains this entry.
        try:
            import io
            import zipfile
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                if "word/document.xml" in zf.namelist():
                    return ".docx"
        except Exception:
            pass
        raise ValueError("Stored resume file is not a valid PDF/DOCX")
    # Spec-legal PDFs may carry leading bytes before the header.
    if b"%PDF-" in data[:1024]:
        return ".pdf"
    raise ValueError("Stored resume file is not a valid PDF/DOCX")


def fetch_resume_bytes(stored: str, max_bytes: int = 15 * 1024 * 1024):
    """Download a resume server-side and return (bytes, extension).

    The browser never receives the Cloudinary URL (signed or legacy public),
    so there is no link to copy or tamper with (e.g. changing a user number).
    Legacy http(s) values are fetched ONLY from res.cloudinary.com over
    https (SSRF allowlist, redirects checked); legacy local paths are read
    from uploads/resumes/ by basename. Callers MUST check the requester is
    allowed to see this resume first.
    """
    if not stored:
        return None, ".pdf"
    ext = ".docx" if stored.lower().endswith(".docx") else ".pdf"
    # Legacy local file: "/uploads/resumes/user_1.pdf" / "uploads/resumes/…"
    if stored.startswith(("/uploads/", "uploads/")) or (
        stored.startswith("/") and "/resumes/" in stored
    ):
        return _legacy_local_bytes(stored, max_bytes)
    url = resume_signed_url(stored, expires_in=300)
    if not url:
        return None, ".pdf"
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != _ALLOWED_RESUME_HOST:
        return None, ".pdf"
    req = urllib.request.Request(url, headers={"User-Agent": "ShiftHub"})
    opener = urllib.request.build_opener(_AllowlistRedirectHandler)
    with opener.open(req, timeout=30) as resp:
        final_host = urllib.parse.urlparse(resp.geturl()).hostname or ""
        if final_host != _ALLOWED_RESUME_HOST:
            raise ValueError("Resume fetch redirected to a disallowed host")
        data = resp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Resume file is too large")
    return data, _sniff_resume_ext(data)


# ---------------------------------------------------------------------------
# Avatars — private (authenticated) like resumes. The stored value is
# "cloudinary:<public_id>" (see services/avatar_storage.py for the local
# fallback and the prefix scheme); it is never sent to the browser, the
# public GET /api/users/{id}/avatar endpoint streams the bytes.
# ---------------------------------------------------------------------------

AVATAR_FOLDER = "shifthub/avatars"


def cloudinary_enabled() -> bool:
    return _enabled()


def upload_avatar(data: bytes, user_id: int) -> str:
    """Upload already-compressed JPEG avatar bytes as an authenticated
    image asset. Returns the public_id (no prefix). Raises RuntimeError
    when Cloudinary is not configured — caller falls back to local."""
    if not _enabled():
        raise RuntimeError("Cloudinary is not configured")
    public_id = f"user_{user_id}_{uuid.uuid4().hex}"
    result = cloudinary.uploader.upload(
        io.BytesIO(data),
        resource_type="image",
        type="authenticated",
        folder=AVATAR_FOLDER,
        public_id=public_id,
        format="jpg",
        overwrite=False,
        invalidate=True,
    )
    stored = (result or {}).get("public_id", "")
    if not stored:
        raise RuntimeError("Avatar upload failed (no public_id returned)")
    return stored


def fetch_avatar_bytes(public_id: str, max_bytes: int = 1024 * 1024):
    """Download an authenticated avatar server-side via a short-lived
    signed URL (host allowlist + redirect check, same as resumes).
    Returns bytes or None."""
    if not public_id or not _enabled():
        return None
    url, _ = cloudinary.utils.cloudinary_url(
        public_id,
        resource_type="image",
        type="authenticated",
        sign_url=True,
        expires_at=int(time.time()) + 300,
        secure=True,
    )
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != _ALLOWED_RESUME_HOST:
        return None
    req = urllib.request.Request(url, headers={"User-Agent": "ShiftHub"})
    opener = urllib.request.build_opener(_AllowlistRedirectHandler)
    with opener.open(req, timeout=30) as resp:
        final_host = urllib.parse.urlparse(resp.geturl()).hostname or ""
        if final_host != _ALLOWED_RESUME_HOST:
            raise ValueError("Avatar fetch redirected to a disallowed host")
        data = resp.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Avatar file is too large")
    return data


def delete_avatar(public_id: str) -> None:
    """Best-effort removal of an authenticated avatar asset."""
    if not public_id:
        return
    if not _enabled():
        print("🚨 Cannot delete Cloudinary avatar: Cloudinary is not "
              "configured, so the remote file may still exist.")
        return
    try:
        cloudinary.uploader.destroy(
            public_id, resource_type="image", type="authenticated",
            invalidate=True,
        )
    except Exception:
        pass
