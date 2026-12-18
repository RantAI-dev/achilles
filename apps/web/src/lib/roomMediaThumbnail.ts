// The small copy of a room photo that the browser makes before it uploads the photo (W3-25). The
// canvas does the resize; the server only checks the bytes like any other blob. Nothing here is
// needed for the upload to succeed: a null result means the photo is attached without a thumbnail.

import {
  createThumbnailCanvas,
  encodeThumbnailCanvas,
  MAX_THUMBNAIL_BYTES,
} from './thumbnailCanvas';

export { MAX_THUMBNAIL_BYTES };

/** The shorter side of a thumbnail, in pixels. */
export const THUMBNAIL_SHORT_SIDE = 160;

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
      const canvas = createThumbnailCanvas(size.width, size.height);
      const context = canvas?.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null | undefined;
      if (!canvas || !context) return null;
      context.drawImage(bitmap, 0, 0, size.width, size.height);
      const blob = await encodeThumbnailCanvas(canvas);
      if (!blob || blob.size > MAX_THUMBNAIL_BYTES) return null;
      return blob;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}
