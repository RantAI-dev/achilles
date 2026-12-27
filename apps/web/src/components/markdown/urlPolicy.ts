const MAX_URL_BYTES = 2048;

const BLOB_IMAGE_RE = /^\/v1\/blobs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s;

const ALLOWED_LINK_SCHEMES = new Set(['http', 'https', 'mailto']);

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;

export const MAX_UPLOAD_FILES = 10;

const byteLength = (value: string): number => new TextEncoder().encode(value).length;

function trimAsciiControlEdges(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end -= 1;
  return raw.slice(start, end);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** True only for explicit http:, https: or mailto: URLs without control characters. */
export function isAllowedLinkUrl(raw: string): boolean {
  if (!raw || byteLength(raw) > MAX_URL_BYTES) return false;
  const trimmed = trimAsciiControlEdges(raw);
  if (!trimmed || hasControlChar(trimmed)) return false;
  const match = SCHEME_RE.exec(trimmed);
  if (!match) return false;
  const scheme = match[1].toLowerCase();
  const rest = match[2];
  if (!ALLOWED_LINK_SCHEMES.has(scheme) || !rest) return false;
  if (scheme === 'http' || scheme === 'https') {
    if (!/^\/\/[^/\\\s]/.test(rest)) return false;
    try {
      const parsed = new URL(trimmed);
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }
  // mailto: requires a non-empty recipient without whitespace.
  return !/\s/.test(rest) && rest.length > 0;
}

/** A bare domain (example.com/path) or email address (a@b.co) without a scheme. */
export function isBareLinkAddress(raw: string): boolean {
  const value = trimAsciiControlEdges(raw);
  if (!value || hasControlChar(value) || /\s/.test(value)) return false;
  // Anything with an explicit scheme like javascript: or ftp: is never a bare address.
  if (SCHEME_RE.test(value)) return false;
  return /^(?:[^\s/?#:\\@]+@)?[^\s/?#:\\@]+\.[^\s/?#:\\@.]{2,}(?::\d+)?(?:[/?#]|$)/.test(value);
}

/**
 * Normalizes a link address typed into the popover.
 * Accepts http:, https:, mailto:, and bare domains/emails (upgraded to https: or mailto:).
 * Refuses javascript:, data:, vbscript:, tel:, ftp:, relative paths and malformed addresses.
 */
export function normalizeLinkInput(raw: string): string | null {
  const value = trimAsciiControlEdges(raw);
  if (!value || hasControlChar(value)) return null;
  if (isAllowedLinkUrl(value)) return value;
  if (!isBareLinkAddress(value)) return null;
  const completed = /^[^/?#]*@/.test(value) ? `mailto:${value}` : `https://${value}`;
  return isAllowedLinkUrl(completed) ? completed : null;
}

/** True only for first-party blob references matching ^/v1/blobs/<uuid>$. */
export function isBlobImageSrc(src: string): boolean {
  return BLOB_IMAGE_RE.test(src);
}

export function isAllowedImageFile(file: File): boolean {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(file.type);
}
