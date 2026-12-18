import { detectMediaType } from './mediaSniff';
import {
  createThumbnailCanvas,
  encodeThumbnailCanvas,
  MAX_THUMBNAIL_BYTES,
} from './thumbnailCanvas';

export { MAX_THUMBNAIL_BYTES };

/** The longest side of a Drive thumbnail, in pixels. */
export const DRIVE_THUMBNAIL_MAX_PX = 400;

export interface DriveThumbnailSize {
  width: number;
  height: number;
}

/**
 * The size that fits inside 400x400 keeping the aspect ratio, or null when the image already
 * fits (a 300x200 image gets no thumbnail: never enlarged, and nothing would be gained).
 */
export function driveThumbnailSize(width: number, height: number): DriveThumbnailSize | null {
  if (width <= DRIVE_THUMBNAIL_MAX_PX && height <= DRIVE_THUMBNAIL_MAX_PX) return null;
  const scale = Math.min(DRIVE_THUMBNAIL_MAX_PX / width, DRIVE_THUMBNAIL_MAX_PX / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Whether the first bytes are a raster image (JPEG, PNG, WebP or GIF) the browser can thumbnail. */
export function isRasterImage(bytes: Uint8Array): boolean {
  const detected = detectMediaType(bytes);
  if (detected === 'image/jpeg' || detected === 'image/png' || detected === 'image/webp') return true;
  // `detectMediaType` names no GIF; its magic is the same check the server's sniff makes.
  return (
    bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  );
}

/**
 * A thumbnail of a Drive image fitting 400x400 (WebP else JPEG, at most MAX_THUMBNAIL_BYTES),
 * or null when none is needed or possible. Never throws: a null thumbnail never fails an upload.
 */
export async function makeDriveThumbnail(file: Blob): Promise<Blob | null> {
  try {
    if (typeof createImageBitmap !== 'function') return null;
    const bitmap = await createImageBitmap(file);
    try {
      const size = driveThumbnailSize(bitmap.width, bitmap.height);
      if (size === null) return null;
      const canvas = createThumbnailCanvas(size.width, size.height);
      const context = canvas?.getContext('2d') as
        | CanvasRenderingContext2D
        | OffscreenCanvasRenderingContext2D
        | null
        | undefined;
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
