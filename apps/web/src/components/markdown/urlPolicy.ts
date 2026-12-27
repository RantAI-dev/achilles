const MAX_URL_BYTES = 2048;

const BLOB_IMAGE_RE = /^\/v1\/blobs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s;

/** Matches bare `host.tld:port` (optional path/query/hash) so `example.com:8080/a` is not misread as a URI scheme. */
const BARE_HOST_PORT_RE = /^[^\s/?#:\\@]+\.[^\s/?#:\\@.]{2,}:\d+(?:[/?#]|$)/;

const ALLOWED_LINK_SCHEMES = new Set(['http', 'https', 'mailto']);

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
] as const;

export const MAX_UPLOAD_FILES = 10;

const byteLength = (value: string): number => new TextEncoder().encode(value).length;

function trimAsciiEdges(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw[start] === ' ') start += 1;
  while (end > start && raw[end - 1] === ' ') end -= 1;
  return raw.slice(start, end);
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** True for safe same-app root-relative paths (`/tasks?item=1`) and fragments (`#part`). */
export function isInAppLinkUrl(raw: string): boolean {
  if (!raw || byteLength(raw) > MAX_URL_BYTES) return false;
  const trimmed = trimAsciiEdges(raw);
  if (!trimmed || hasControlOrSpace(trimmed)) return false;
  if (trimmed.startsWith('#')) return true;
  if (trimmed.startsWith('/')) {
    // Reject protocol-relative `//host` and backslash `/\host` (including remark's percent-encoded `/%5C`).
    if (trimmed[1] === '/' || trimmed[1] === '\\') return false;
    if (/^\/(?:%2f|%5c)/i.test(trimmed)) return false;
    return true;
  }
  return false;
}

/** True only for explicit http:, https: or mailto: URLs without control characters or spaces. */
export function isExternalLinkUrl(raw: string): boolean {
  if (!raw || byteLength(raw) > MAX_URL_BYTES) return false;
  const trimmed = trimAsciiEdges(raw);
  if (!trimmed || hasControlOrSpace(trimmed)) return false;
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
  return rest.length > 0;
}

/** True for allowed external URLs (`http:`, `https:`, `mailto:`) and safe in-app links (`/…`, `#…`). */
export function isAllowedLinkUrl(raw: string): boolean {
  return isInAppLinkUrl(raw) || isExternalLinkUrl(raw);
}

/** A bare domain (`example.com/path`, `example.com:8080/a`) or email address (`a@b.co`) without a scheme. */
export function isBareLinkAddress(raw: string): boolean {
  const value = trimAsciiEdges(raw);
  if (!value || hasControlOrSpace(value)) return false;
  if (BARE_HOST_PORT_RE.test(value)) return true;
  if (SCHEME_RE.test(value)) return false;
  return /^(?:[^\s/?#:\\@]+@)?[^\s/?#:\\@]+\.[^\s/?#:\\@.]{2,}(?:[/?#]|$)/.test(value);
}

/**
 * Normalizes a link address typed into the popover.
 * Accepts `http:`, `https:`, `mailto:`, safe in-app `/…` and `#…`, and bare domains/host:port/emails.
 * Refuses `javascript:`, `data:`, `vbscript:`, `tel:`, `ftp:`, `//…`, `/\…`, spaces and control chars.
 */
export function normalizeLinkInput(raw: string): string | null {
  const value = trimAsciiEdges(raw);
  if (!value || hasControlOrSpace(value)) return null;
  if (isAllowedLinkUrl(value)) return value;
  if (!isBareLinkAddress(value)) return null;
  const completed = /^[^/?#]*@/.test(value) ? `mailto:${value}` : `https://${value}`;
  return isExternalLinkUrl(completed) ? completed : null;
}

/** True only for first-party blob references matching ^/v1/blobs/<uuid>$. */
export function isBlobImageSrc(src: string): boolean {
  return BLOB_IMAGE_RE.test(src);
}

export function isAllowedImageFile(file: File): boolean {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(file.type);
}
