"""
Private storage for verification documents and employer business photos.

Privacy rules:
- Files are NEVER public. Cloudinary uploads use type="authenticated", so
  the plain URL does not open the file; the admin/owner endpoint generates
  a short-lived signed URL. Local fallback files live in private_uploads/
  (NOT the public /uploads static mount) and are streamed only through
  the authenticated endpoint.
- Each user gets their own folder:
    shifthub/verification/employer_<id>/business-photos/
    shifthub/verification/employer_<id>/documents/
    shifthub/verification/student_<id>/documents/

Space rules:
- Images are compressed before storage: max 1280px on the longest side,
  JPEG quality 75 (the frontend also compresses before upload, so the
  original phone photo never even travels at full size).
"""
import io
import os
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

MAX_IMAGE_SIDE = 1280
JPEG_QUALITY = 75

_PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PRIVATE_DIR = os.path.join(_PROJECT_ROOT, "private_uploads", "verification")


def cloudinary_enabled() -> bool:
    return bool(
        settings.CLOUDINARY_CLOUD_NAME
        and settings.CLOUDINARY_API_KEY
        and settings.CLOUDINARY_API_SECRET
    )


def compress_image(data: bytes) -> bytes:
    """Resize to max 1280px and re-encode as JPEG q75. Returns JPEG bytes."""
    from PIL import Image, ImageOps

    Image.MAX_IMAGE_PIXELS = 40_000_000  # decompression-bomb guard
    img = Image.open(io.BytesIO(data))
    # JPEG draft decode: shrink during decode, not after a full
    # 40MP bitmap is already in memory.
    img.draft("RGB", (MAX_IMAGE_SIDE * 2, MAX_IMAGE_SIDE * 2))
    img = ImageOps.exif_transpose(img)  # respect phone photo rotation
    if img.mode not in ("RGB", "L"):
        background = Image.new("RGB", img.size, (255, 255, 255))
        if img.mode in ("RGBA", "LA", "P"):
            img = img.convert("RGBA")
            background.paste(img, mask=img.split()[-1])
            img = background
        else:
            img = img.convert("RGB")
    img.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=JPEG_QUALITY, optimize=True, progressive=True)
    # Always return the re-encoded JPEG: returning the original would keep
    # EXIF/GPS metadata and could store e.g. PNG bytes labelled image/jpeg.
    return out.getvalue()


def _folder(user_id: int, role: str, kind: str) -> str:
    sub = "business-photos" if kind == "business_photo" else "documents"
    return f"{role}_{user_id}/{sub}"


def store_file(data: bytes, original_name: str, content_type: str,
               user_id: int, role: str, kind: str) -> dict:
    """Store one private verification file. Returns DB-ready metadata."""
    ext = os.path.splitext(original_name or "")[1].lower()
    is_image = content_type.startswith("image/") or ext in (".jpg", ".jpeg", ".png", ".webp")
    resource_type = "image" if is_image else "raw"
    stored_name = f"{uuid.uuid4().hex}{'.jpg' if is_image else ext}"
    folder = _folder(user_id, role, kind)

    if cloudinary_enabled():
        result = cloudinary.uploader.upload(
            io.BytesIO(data),
            resource_type=resource_type,
            type="authenticated",  # private: plain URL will not open it
            folder=f"shifthub/verification/{folder}",
            public_id=os.path.splitext(stored_name)[0],
            overwrite=False,
            invalidate=True,
        )
        public_id = (result or {}).get("public_id", "")
        if not public_id:
            raise RuntimeError("Verification file storage failed (no public_id returned)")
        return {
            "provider": "cloudinary",
            "storage_key": public_id,
            "resource_type": resource_type,
            "content_type": "image/jpeg" if is_image else content_type,
            "size_bytes": len(data),
        }

    # Local fallback: private_uploads/ is not mounted as static files.
    rel = os.path.join(folder, stored_name)
    path = os.path.join(PRIVATE_DIR, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    return {
        "provider": "local",
        "storage_key": rel.replace(os.sep, "/"),
        "resource_type": resource_type,
        "content_type": "image/jpeg" if is_image else content_type,
        "size_bytes": len(data),
    }


def signed_url(storage_key: str, resource_type: str, expires_in: int = 600) -> str:
    """Short-lived signed Cloudinary URL for an authenticated asset."""
    url, _ = cloudinary.utils.cloudinary_url(
        storage_key,
        resource_type=resource_type or "image",
        type="authenticated",
        sign_url=True,
        expires_at=int(time.time()) + expires_in,
        secure=True,
    )
    return url


def local_path(storage_key: str) -> str:
    """Absolute path for a local private file, guarded against traversal."""
    base = os.path.abspath(PRIVATE_DIR)
    path = os.path.abspath(os.path.join(base, storage_key))
    # is_relative_to, not startswith: ".../verification_evil" must not pass.
    if path != base and not path.startswith(base + os.sep):
        raise ValueError("Invalid storage key")
    return path


def delete_file(provider: str, storage_key: str, resource_type: str = "image") -> None:
    """Best-effort removal of a stored verification file (cancel/reject cleanup)."""
    try:
        if provider == "cloudinary":
            if cloudinary_enabled() and storage_key:
                cloudinary.uploader.destroy(
                    storage_key, resource_type=resource_type or "image",
                    type="authenticated", invalidate=True,
                )
            elif storage_key:
                print("🚨 Cannot delete Cloudinary verification file: "
                      "Cloudinary is not configured, so the remote file "
                      "may still exist.")
        else:
            path = local_path(storage_key)
            if os.path.exists(path):
                os.remove(path)
    except Exception as e:
        print(f"⚠️  Verification file delete failed: "
              f"{type(e).__name__}: {e}")
