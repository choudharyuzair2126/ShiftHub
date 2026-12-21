"""Resume storage on Cloudinary — private (authenticated) delivery.

Resumes are uploaded with type="authenticated" and an unguessable public_id;
only the public_id is stored in the DB. API responses expose a short-lived
signed URL generated on read, never a permanent public link.
"""
import io
import time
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
    stored = result.get("public_id", "")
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


def delete_resume(public_id: str) -> None:
    if not _enabled() or not public_id or public_id.startswith("http"):
        return
    try:
        cloudinary.uploader.destroy(
            public_id, resource_type="raw", type="authenticated", invalidate=True
        )
    except Exception:
        pass
