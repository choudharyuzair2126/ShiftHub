import { API_BASE } from "../core/api.js";
import { initialsOfName } from "../core/format.js";

// Shared avatar rendering + upload compression.
//
// avatarHtml(user-ish, { size, version }) accepts any of:
//   session user / UserOut : { id, has_avatar, full_name, company_name }
//   employer profile       : { id, has_avatar, company_name, full_name }
//   job (JobOut)           : { employer_id, employer_has_avatar,
//                              company_name, employer_name }
//   minimal                : { id, has_avatar, name } / { ..., company }
// Renders the uploaded image over an initials disc; if there is no
// avatar (or the image 404s / fails to load) the initials show instead,
// so callers never need a fallback branch of their own.
//
// compressAvatar(file) shrinks an image in the browser BEFORE upload:
// max 512px on the longest side, JPEG, stepping quality/size down until
// it is <= 100 KB (same canvas pattern as core/image-compress.js).
// Returns a new File (image/jpeg) ready for FormData.
// Throws for HEIC / non-image files so the caller can toast the reason.

export function avatarUrl(userId, hasAvatar, version) {
  if (!userId || !hasAvatar) return "";
  const base = `${API_BASE}/api/users/${encodeURIComponent(userId)}/avatar`;
  return version ? `${base}?v=${encodeURIComponent(version)}` : base;
}

function escape(s) {
  return String(s ?? "").replace(/[&<>\"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// Editorial disc palette: deep, flat tones that keep white initials legible
// in both themes (the disc itself does not flip with the theme).
const AVATAR_COLORS=["#2050c8","#0f766e","#b45309","#be123c","#0369a1","#3f4a56","#7c2d12","#365314"];
function displayName(u) {
  return String(
    u.company_name || u.company || u.full_name || u.name || u.employer_name || ""
  ).trim();
}

function initialsOf(name) { return initialsOfName(name); }

export function avatarHtml(user, { size = 40, version } = {}) {
  const u = user || {};
  const px = Math.min(200, Math.max(16, Math.round(Number(size) || 40)));
  const name = displayName(u);
  // Employer fields win: a JobOut's own `id` is the job, not the employer.
  const id = u.employer_id ?? u.id;
  const hasAvatar = u.employer_has_avatar ?? u.has_avatar;
  const url = avatarUrl(id, hasAvatar, version ?? u.avatar_version);
  const fontSize = Math.max(10, Math.round(px * 0.38));
  const img = url
    ? `<img class="sh-avatar__img" src="${escape(url)}" alt="${escape(name || "Avatar")}" loading="lazy"
         onerror="this.remove()" />`
    : "";
  return `<span class="avatar sh-avatar" data-avatar-user="${escape(id ?? "")}" role="img" aria-label="${escape(name || "Avatar")}"
    title="${escape(name)}"
    style="position:relative;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:${px}px;height:${px}px;border-radius:50%;background:${AVATAR_COLORS[[...name].reduce((a,c)=>a+c.charCodeAt(0),0)%AVATAR_COLORS.length]};color:#ffffff;font-weight:700;font-size:${fontSize}px;overflow:hidden;vertical-align:middle">${escape(initialsOf(name))}${img}</span>`;
}

const AVATAR_TARGET_BYTES = 100 * 1024;

// Own loop rather than compressImageFile(): that helper returns the
// original file untouched when the re-encode is not smaller, which can
// leave a small-but-huge-dimension photo over the 512px cap. Same
// pattern though: bitmap -> white-backed canvas -> JPEG blob.
export async function compressAvatar(file) {
  if (!file) throw new Error("Please choose an image file.");
  if (/\.(heic|heif)$/i.test(file.name || "") || /image\/hei[cf]/i.test(file.type || "")) {
    throw new Error("HEIC photos are not supported \u2014 please use JPG or PNG");
  }
  if (!String(file.type || "").startsWith("image/")) {
    throw new Error("Please choose an image file (JPG or PNG).");
  }
  const bitmap = await loadBitmap(file);
  try {
    // 512px first, then quality, then size, until under 100 KB.
    const attempts = [
      { maxSide: 512, quality: 0.82 },
      { maxSide: 512, quality: 0.65 },
      { maxSide: 512, quality: 0.5 },
      { maxSide: 448, quality: 0.5 },
      { maxSide: 384, quality: 0.45 },
      { maxSide: 320, quality: 0.4 },
      { maxSide: 256, quality: 0.35 },
      { maxSide: 192, quality: 0.3 },
      { maxSide: 128, quality: 0.25 },
    ];
    let best = null;
    for (const a of attempts) {
      const blob = await drawToBlob(bitmap, a.maxSide, a.quality);
      if (!blob) continue;
      if (!best || blob.size < best.size) best = blob;
      if (blob.size <= AVATAR_TARGET_BYTES) break;
    }
    if (!best) throw new Error("Could not process that image \u2014 please try another.");
    if (best.size > AVATAR_TARGET_BYTES) {
      throw new Error("That photo could not be compressed under 100 KB — please choose a simpler/smaller image.");
    }
    const name = (file.name || "avatar").replace(/\.[^.]+$/, "") + ".jpg";
    return new File([best], name, { type: "image/jpeg", lastModified: Date.now() });
  } finally {
    if (bitmap.close) bitmap.close();
  }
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

// Refresh every avatar disc for this user already in the DOM (nav,
// dashboard cards, modal preview) after upload/delete, cache-busting
// the image URL so a replaced photo shows immediately everywhere.
export function refreshAvatarsForUser(user) {
  if (!user || user.id == null) return;
  document.querySelectorAll(`[data-avatar-user="${CSS.escape(String(user.id))}"]`)
    .forEach(el => {
      const px = parseInt(el.style.width, 10) || 40;
      const fresh = avatarHtml(user, { size: px, version: Date.now() });
      const tmp = document.createElement("span");
      tmp.innerHTML = fresh;
      if (tmp.firstElementChild) el.replaceWith(tmp.firstElementChild);
    });
}
