"""Avatar compression + storage.

Compression is MANDATORY server-side, whatever the client sent (the
frontend also compresses, but a raw API client must not be able to store
a multi-MB phone photo): Pillow verifies the image, applies EXIF
orientation, resizes to max 512px on the longest side, converts to RGB,
re-encodes as JPEG with NO EXIF/GPS metadata, and steps quality (then
dimensions) down until the result is <= 100 KB.

Storage mirrors resumes/verification files: Cloudinary authenticated
(private) when configured, else local private_uploads/avatars/ (never
web-mounted). The DB value (users.avatar_path) is prefixed so the two
backends are unambiguous:

    cloudinary:shifthub/avatars/user_<id>_<uuid>
    local:user_<id>_<uuid>.jpg

The stored value is never exposed in API responses — avatars are
streamed through GET /api/users/{id}/avatar.
"""
import io
import os
import uuid

from . import cloudinary_service as _cloud

MAX_AVATAR_SIDE = 512
MAX_AVATAR_BYTES = 100 * 1024
_QUALITY_STEPS = (85, 75, 65, 55, 45, 35, 25, 18)
_SHRINK_SIDES = (384, 320, 256, 192, 160, 128)
_ALLOWED_FORMATS = ("JPEG", "PNG", "WEBP", "GIF", "BMP")

_PROJECT_ROOT = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", ".."))
LOCAL_AVATAR_DIR = os.path.join(_PROJECT_ROOT, "private_uploads", "avatars")


class InvalidAvatar(ValueError):
    """Raised when the uploaded bytes are not a usable image."""


def compress_avatar(data: bytes) -> bytes:
    """Verify + shrink an uploaded image to a <=100 KB JPEG, max 512px,
    EXIF/GPS stripped. Raises InvalidAvatar for non-images."""
    from PIL import Image, ImageOps

    if not data:
        raise InvalidAvatar("Avatar file is empty")
    Image.MAX_IMAGE_PIXELS = 40_000_000  # decompression-bomb guard
    # verify() checks integrity but leaves the image unusable — reopen.
    try:
        with Image.open(io.BytesIO(data)) as probe:
            fmt = probe.format
            probe.verify()
    except Exception:
        raise InvalidAvatar("This file does not look like a real image")
    if fmt not in _ALLOWED_FORMATS:
        raise InvalidAvatar("Only JPG, PNG, WebP, GIF or BMP images are allowed")

    try:
        img = Image.open(io.BytesIO(data))
        img.draft("RGB", (MAX_AVATAR_SIDE * 2, MAX_AVATAR_SIDE * 2))
        img.load()
    except Exception:
        raise InvalidAvatar("This file does not look like a real image")
    if getattr(img, "is_animated", False):
        img.seek(0)  # first frame only
    img = ImageOps.exif_transpose(img)  # respect phone rotation, then drop EXIF
    if img.mode != "RGB":
        if img.mode in ("RGBA", "LA", "P"):
            rgba = img.convert("RGBA")
            background = Image.new("RGB", rgba.size, (255, 255, 255))
            background.paste(rgba, mask=rgba.split()[-1])
            img = background
        else:
            img = img.convert("RGB")

    img.thumbnail((MAX_AVATAR_SIDE, MAX_AVATAR_SIDE), Image.LANCZOS)

    def encode(image, quality):
        out = io.BytesIO()
        # No exif= argument: the re-encode carries no EXIF/GPS at all.
        image.save(out, format="JPEG", quality=quality, optimize=True,
                   progressive=True)
        return out.getvalue()

    for quality in _QUALITY_STEPS:
        encoded = encode(img, quality)
        if len(encoded) <= MAX_AVATAR_BYTES:
            return encoded
    # Extremely noisy image: shrink dimensions as well as quality.
    for side in _SHRINK_SIDES:
        smaller = img.copy()
        smaller.thumbnail((side, side), Image.LANCZOS)
        for quality in (55, 40, 28, 18):
            encoded = encode(smaller, quality)
            if len(encoded) <= MAX_AVATAR_BYTES:
                return encoded
    # 128px q18 is a few KB for any real image; this is unreachable in
    # practice, but never store over the cap.
    raise InvalidAvatar("Could not compress this image enough — try another")


class AvatarStorageError(RuntimeError):
    """Configured storage failed; caller must surface an upload error
    instead of silently keeping an ephemeral local copy."""


def store_avatar(jpeg_bytes: bytes, user_id: int) -> str:
    """Store compressed avatar bytes; returns the prefixed DB value.

    Cloudinary private when configured; local private dir ONLY when
    Cloudinary is not configured at all (local dev). If Cloudinary IS
    configured but the upload fails, raise: silently writing to local
    disk in production (Render's filesystem is ephemeral) would show
    the user a success, then lose the avatar on the next redeploy and
    serve 404s from a DB row pointing at a vanished file."""
    if _cloud.cloudinary_enabled():
        try:
            public_id = _cloud.upload_avatar(jpeg_bytes, user_id)
            return f"cloudinary:{public_id}"
        except Exception as e:
            print(f"🚨 Avatar Cloudinary upload failed for user {user_id}: "
                  f"{type(e).__name__}: {e}")
            raise AvatarStorageError(
                "Avatar upload failed — please try again") from e
    name = f"user_{user_id}_{uuid.uuid4().hex}.jpg"
    os.makedirs(LOCAL_AVATAR_DIR, exist_ok=True)
    path = os.path.join(LOCAL_AVATAR_DIR, name)
    with open(path, "wb") as f:
        f.write(jpeg_bytes)
    return f"local:{name}"


def _local_path(name: str) -> str:
    """Absolute path for a local avatar, guarded against traversal
    (basename only — stored names are generated by us)."""
    safe = os.path.basename(name or "")
    if not safe or safe in (".", ".."):
        raise ValueError("Invalid avatar key")
    return os.path.join(os.path.abspath(LOCAL_AVATAR_DIR), safe)


def fetch_avatar(stored: str):
    """Return avatar JPEG bytes for a stored DB value, or None.
    Tolerates an unprefixed legacy value by treating a bare filename
    as local and anything containing '/' as a Cloudinary public_id."""
    if not stored:
        return None
    stored = stored.strip()
    if stored.startswith("cloudinary:"):
        return _cloud.fetch_avatar_bytes(stored[len("cloudinary:"):])
    if stored.startswith("local:"):
        path = _local_path(stored[len("local:"):])
    elif "/" in stored:
        return _cloud.fetch_avatar_bytes(stored)
    else:
        path = _local_path(stored)
    if not os.path.isfile(path):
        return None
    # Never serve a truncated prefix with a 200: an oversized/corrupt
    # local file is an error the caller turns into 502, not a broken
    # half-JPEG. Stored avatars are <=100 KB; 1 MB matches the
    # Cloudinary fetch cap for legacy files.
    max_bytes = 1024 * 1024
    if os.path.getsize(path) > max_bytes:
        raise ValueError("Avatar file is too large")
    with open(path, "rb") as f:
        data = f.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Avatar file is too large")
    return data


def delete_avatar(stored: str) -> None:
    """Best-effort removal from whichever backend holds it."""
    if not stored:
        return
    stored = stored.strip()
    try:
        if stored.startswith("cloudinary:"):
            _cloud.delete_avatar(stored[len("cloudinary:"):])
        elif stored.startswith("local:"):
            path = _local_path(stored[len("local:"):])
            if os.path.exists(path):
                os.remove(path)
        elif "/" in stored:
            _cloud.delete_avatar(stored)
        else:
            path = _local_path(stored)
            if os.path.exists(path):
                os.remove(path)
    except Exception as e:
        print(f"⚠️  Avatar storage delete failed: {type(e).__name__}: {e}")
