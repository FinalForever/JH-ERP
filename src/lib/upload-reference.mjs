const IMAGE_EXTENSIONS = new Set(['jpg', 'png', 'webp']);
const ATTACHMENT_EXTENSIONS = new Set(['jpg', 'png', 'webp', 'pdf']);
export const IMAGE_VARIANT_WIDTHS = Object.freeze([48, 72, 96, 128, 160, 240, 320, 480, 640, 960, 1280]);

/** Return the canonical, same-origin upload path (without a supported image variant query), or null. */
export function normalizeUploadReference(value, kind = 'attachment') {
  if (typeof value !== 'string') return null;
  const match = /^\/api\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|png|webp|pdf)(?:\?w=(\d+))?$/.exec(value);
  if (!match) return null;
  const [, uuid, extension, widthText] = match;
  if (kind === 'image' && !IMAGE_EXTENSIONS.has(extension)) return null;
  if (kind === 'attachment' && !ATTACHMENT_EXTENSIONS.has(extension)) return null;
  if (widthText !== undefined) {
    const width = Number(widthText);
    if (!IMAGE_EXTENSIONS.has(extension) || String(width) !== widthText || !IMAGE_VARIANT_WIDTHS.includes(width)) return null;
  }
  return `/api/uploads/${uuid}.${extension}`;
}

export function isValidImageUploadReference(value) {
  return normalizeUploadReference(value, 'image') !== null;
}

export function isValidAttachmentUploadReference(value) {
  return normalizeUploadReference(value, 'attachment') !== null;
}

/** All canonical URL forms for one uploaded image, for matching stored variant references. */
export function getImageUploadReferenceCandidates(value) {
  const canonical = normalizeUploadReference(value, 'image');
  if (!canonical) return [];
  return [canonical, ...IMAGE_VARIANT_WIDTHS.map((width) => `${canonical}?w=${width}`)];
}

/** All URL forms for the same uploaded file, suitable for exact database reference matching. */
export function getUploadReferenceCandidates(value, kind = 'attachment') {
  const canonical = normalizeUploadReference(value, kind);
  if (!canonical) return [];
  if (!IMAGE_EXTENSIONS.has(canonical.slice(canonical.lastIndexOf('.') + 1))) return [canonical];
  return getImageUploadReferenceCandidates(canonical);
}
