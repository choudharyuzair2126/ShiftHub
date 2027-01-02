// Compress an image in the browser BEFORE upload, so a 4-8 MB phone photo
// travels and is stored as roughly 150-350 KB instead.
// Max 1280px on the longest side, JPEG quality 0.75, stepping down if needed.
export async function compressImageFile(file, { maxSide = 1280, quality = 0.75, targetBytes = 350 * 1024 } = {}) {
  if (!file) return file;
  if (/\.(heic|heif)$/i.test(file.name || "") || /image\/hei[cf]/i.test(file.type || "")) {
    throw new Error("HEIC photos are not supported — please use JPG or PNG");
  }
  if (!String(file.type || "").startsWith("image/")) return file; // e.g. PDF document: untouched by design

  const bitmap = await loadBitmap(file);
  let blob;
  try {
    let side = maxSide;
    let q = quality;
    blob = await drawToBlob(bitmap, side, q);

    // Step quality down, then size down, until under the target (or limits hit).
    while (blob && blob.size > targetBytes && q > 0.45) {
      q -= 0.1;
      blob = await drawToBlob(bitmap, side, q);
    }
    while (blob && blob.size > targetBytes && side > 800) {
      side = Math.round(side * 0.8);
      blob = await drawToBlob(bitmap, side, q);
    }
  } finally {
    if (bitmap.close) bitmap.close(); // also on draw failure, not just success
  }
  if (!blob) {
    // Never fall back to the original image: it may carry EXIF/GPS.
    throw new Error("Could not process that image — please try another photo.");
  }
  // Always return the re-encoded JPEG (EXIF stripped), even when the
  // original was already small.

  const name = (file.name || "photo").replace(/\.[^.]+$/, "") + ".jpg";
  return new File([blob], name, { type: "image/jpeg", lastModified: Date.now() });
}

async function loadBitmap(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file); } catch { /* fall through */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    return img;
  } finally {
    // Keep the URL alive until drawToBlob has run; revoke after a tick.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

function drawToBlob(bitmap, maxSide, quality) {
  const w = bitmap.width, h = bitmap.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
}

export function formatBytes(bytes) {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
