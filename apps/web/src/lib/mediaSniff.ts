// Media type from an object's first bytes. Mirrors `achilles_blobs::sniff::detect` on the server, over the
// shared fixture apps/web/src/lib/__tests__/fixtures/media-sniff-cases.json. Change both or neither.

/** Only the first 64 bytes decide the type. */
export const SNIFF_PREFIX_BYTES = 64;

const MP4_BRANDS = new Set(['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ']);
// Box size, "ftyp" and the major brand: the bytes the rule reads, the same as the Rust copy.
const MP4_MIN_BYTES = 12;
const WEBM_DOCTYPE = 'webm';

function startsWith(bytes: Uint8Array, at: number, signature: readonly number[]): boolean {
  if (bytes.length < at + signature.length) return false;
  return signature.every((b, i) => bytes[at + i] === b);
}

function asciiAt(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

function containsAscii(bytes: Uint8Array, text: string): boolean {
  const needle = Array.from(text, (ch) => ch.charCodeAt(0));
  for (let i = 0; i + needle.length <= bytes.length; i++) {
    if (needle.every((b, j) => bytes[i + j] === b)) return true;
  }
  return false;
}

export function detectMediaType(bytes: Uint8Array): string | null {
  const prefix = bytes.subarray(0, SNIFF_PREFIX_BYTES);

  if (startsWith(prefix, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(prefix, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (prefix.length >= 12 && asciiAt(prefix, 0, 4) === 'RIFF' && asciiAt(prefix, 8, 4) === 'WEBP') {
    return 'image/webp';
  }
  if (prefix.length >= 8 && asciiAt(prefix, 4, 4) === 'ftyp') {
    return prefix.length >= MP4_MIN_BYTES && MP4_BRANDS.has(asciiAt(prefix, 8, 4)) ? 'video/mp4' : null;
  }
  if (startsWith(prefix, 0, [0x1a, 0x45, 0xdf, 0xa3]) && containsAscii(prefix, WEBM_DOCTYPE)) {
    return 'video/webm';
  }
  return null;
}

/**
 * Whether the bytes start with the GIF87a or GIF89a magic. `detectMediaType` names no GIF (the
 * shared fixture expects null for one); this is the `detect_file` GIF rule beside it. Kept in
 * `lib/` so lib callers never import from `api/`.
 */
export function isGifBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  );
}
