// Raster dimensions from the file header only, ported from
// crates/achilles-blobs/src/image_dims.rs: PNG IHDR, JPEG start-of-frame, WebP
// VP8/VP8L/VP8X and the GIF logical screen descriptor. No pixel data is decoded.

export const THUMBNAIL_MAX_PX = 400;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function slice(bytes: Uint8Array, start: number, end: number): Uint8Array | null {
  return end <= bytes.length ? bytes.subarray(start, end) : null;
}

function be16(bytes: Uint8Array | null): number | null {
  return bytes !== null && bytes.length >= 2 ? (bytes[0] << 8) | bytes[1] : null;
}

function le16(bytes: Uint8Array | null): number | null {
  return bytes !== null && bytes.length >= 2 ? bytes[0] | (bytes[1] << 8) : null;
}

function be32(bytes: Uint8Array | null): number | null {
  return bytes !== null && bytes.length >= 4
    ? bytes[0] * 0x1000000 + ((bytes[1] << 16) | (bytes[2] << 8) | bytes[3])
    : null;
}

function le24(bytes: Uint8Array | null): number | null {
  return bytes !== null && bytes.length >= 3 ? bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) : null;
}

function le32(bytes: Uint8Array | null): number | null {
  return bytes !== null && bytes.length >= 4
    ? (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16)) + bytes[3] * 0x1000000
    : null;
}

function asciiAt(bytes: Uint8Array, at: number, text: string): boolean {
  if (bytes.length < at + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[at + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function isSof(marker: number): boolean {
  return [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker);
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (!asciiAt(bytes, 12, 'IHDR')) return null;
  const width = be32(slice(bytes, 16, 20));
  const height = be32(slice(bytes, 20, 24));
  return width !== null && height !== null ? { width, height } : null;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let pos = 2;
  for (;;) {
    if (bytes[pos] !== 0xff) return null;
    let markerAt = pos + 1;
    while (bytes[markerAt] === 0xff) markerAt += 1;
    const marker = bytes[markerAt];
    if (marker === undefined || marker === 0xda || marker === 0xd9 || marker === 0x00) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos = markerAt + 1;
      continue;
    }
    const segLen = be16(slice(bytes, markerAt + 1, markerAt + 3));
    if (segLen === null || segLen < 2) return null;
    if (isSof(marker)) {
      if (segLen < 7) return null;
      const height = be16(slice(bytes, markerAt + 4, markerAt + 6));
      const width = be16(slice(bytes, markerAt + 6, markerAt + 8));
      return width !== null && height !== null ? { width, height } : null;
    }
    pos = markerAt + 1 + segLen;
  }
}

function webpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (asciiAt(bytes, 12, 'VP8X')) {
    const w = le24(slice(bytes, 24, 27));
    const h = le24(slice(bytes, 27, 30));
    return w !== null && h !== null ? { width: w + 1, height: h + 1 } : null;
  }
  if (asciiAt(bytes, 12, 'VP8L')) {
    if (bytes[20] !== 0x2f) return null;
    const packed = le32(slice(bytes, 21, 25));
    if (packed === null) return null;
    return { width: (packed & 0x3fff) + 1, height: (Math.floor(packed / 0x4000) & 0x3fff) + 1 };
  }
  if (asciiAt(bytes, 12, 'VP8 ')) {
    if (!(bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)) return null;
    const width = le16(slice(bytes, 26, 28));
    const height = le16(slice(bytes, 28, 30));
    return width !== null && height !== null ? { width: width & 0x3fff, height: height & 0x3fff } : null;
  }
  return null;
}

/** `(width, height)` from an image header, or null when missing, truncated or malformed. */
export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (PNG_SIGNATURE.every((b, i) => bytes[i] === b)) return pngDimensions(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpegDimensions(bytes);
  if (asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) return webpDimensions(bytes);
  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) {
    const width = le16(slice(bytes, 6, 8));
    const height = le16(slice(bytes, 8, 10));
    return width !== null && height !== null ? { width, height } : null;
  }
  return null;
}

/** True only when the header parses and both sides are within `1..=400`. */
export function withinThumbnailCap(bytes: Uint8Array): boolean {
  const dims = imageDimensions(bytes);
  return (
    dims !== null &&
    dims.width >= 1 && dims.width <= THUMBNAIL_MAX_PX &&
    dims.height >= 1 && dims.height <= THUMBNAIL_MAX_PX
  );
}
