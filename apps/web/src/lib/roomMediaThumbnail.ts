// The small copy of a room photo that the browser makes before it uploads the photo (W3-25). The
// canvas does the resize; the server only checks the bytes like any other blob. Nothing here is
// needed for the upload to succeed: a null result means the photo is attached without a thumbnail.

/** The shorter side of a thumbnail, in pixels. */
export const THUMBNAIL_SHORT_SIDE = 160;
/** The server's limit for a thumbnail blob (MAX_THUMBNAIL_BYTES), in bytes. */
export const MAX_THUMBNAIL_BYTES = 262_144;
const ENCODE_QUALITY = 0.8;

export interface ThumbnailSize {
  width: number;
  height: number;
}

/**
 * The size that makes the shorter side 160 px and keeps the aspect ratio, or null when the shorter
 * side is already 160 px or less (no thumbnail is needed).
 */
export function thumbnailSize(width: number, height: number): ThumbnailSize | null {
  const shorter = Math.min(width, height);
  if (shorter <= THUMBNAIL_SHORT_SIDE) return null;
  const scale = THUMBNAIL_SHORT_SIDE / shorter;
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

function makeCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasToBlob(canvas: OffscreenCanvas | HTMLCanvasElement, type: string): Promise<Blob | null> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality: ENCODE_QUALITY });
  return new Promise((resolve) => canvas.toBlob(resolve, type, ENCODE_QUALITY));
}

/** WebP where the browser can encode it; Safari answers with PNG, so JPEG is the fallback. */
async function encodeThumbnail(canvas: OffscreenCanvas | HTMLCanvasElement): Promise<Blob | null> {
  const webp = await canvasToBlob(canvas, 'image/webp');
  if (webp && webp.type === 'image/webp') return webp;
  return canvasToBlob(canvas, 'image/jpeg');
}

/**
 * A thumbnail of a photo, or null when none is needed or possible: the browser cannot decode the
 * file, a canvas or encoder is missing, anything throws, or the result is over MAX_THUMBNAIL_BYTES.
 */
export async function makeRoomThumbnail(file: Blob): Promise<Blob | null> {
  try {
    if (typeof createImageBitmap !== 'function') return null;
    const bitmap = await createImageBitmap(file);
    try {
      const size = thumbnailSize(bitmap.width, bitmap.height);
      if (size === null) return null;
      const canvas = makeCanvas(size.width, size.height);
      const context = canvas?.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
      if (!canvas || !context) return null;
      context.drawImage(bitmap, 0, 0, size.width, size.height);
      const blob = await encodeThumbnail(canvas);
      if (!blob || blob.size > MAX_THUMBNAIL_BYTES) return null;
      return blob;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}
