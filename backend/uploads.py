"""Shared upload helpers: chunked capped reads + content sniffing.

Never trust the client-supplied content_type or filename extension alone.
"""
import io

from fastapi import HTTPException, UploadFile

CHUNK = 64 * 1024


async def read_capped(file: UploadFile, max_bytes: int, label: str) -> bytes:
    """Read an upload in chunks, aborting as soon as the cap is exceeded
    (so a huge file never fully lands in RAM)."""
    parts = []
    total = 0
    while True:
        chunk = await file.read(CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(400, f"{label}: file is larger than {max_bytes // (1024 * 1024)} MB")
        parts.append(chunk)
    data = b"".join(parts)
    if not data:
        raise HTTPException(400, f"{label}: file is empty")
    return data


def sniff_kind(data: bytes) -> str:
    """Return 'pdf', 'image', 'docx' or '' based on actual bytes."""
    if data.startswith(b"%PDF"):
        return "pdf"
    if data.startswith(b"PK\x03\x04"):
        # ZIP container: DOCX (also xlsx/jar/...). Caller checks extension too.
        return "docx"
    try:
        from PIL import Image
        Image.MAX_IMAGE_PIXELS = 40_000_000
        with Image.open(io.BytesIO(data)) as img:
            img.verify()
            if img.format in ("JPEG", "PNG", "WEBP", "GIF", "BMP"):
                return "image"
    except Exception:
        return ""
    return ""


SNIFFED_CONTENT_TYPES = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "image": "image/jpeg",  # images are re-encoded to JPEG before storage
}
