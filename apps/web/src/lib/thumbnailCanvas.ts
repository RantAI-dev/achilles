// The canvas half of making a thumbnail, shared by room media and Drive files: draw a bitmap
// onto a canvas at a caller's chosen size and encode it WebP-else-JPEG. The sizer and the byte
// cap stay with each caller.

/** The server's limit for a thumbnail (MAX_THUMBNAIL_BYTES), in bytes. */
export const MAX_THUMBNAIL_BYTES = 262_144;
const ENCODE_QUALITY = 0.8;

export type ThumbnailCanvas = OffscreenCanvas | HTMLCanvasElement;

export function createThumbnailCanvas(width: number, height: number): ThumbnailCanvas | null {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function canvasToBlob(canvas: ThumbnailCanvas, type: string): Promise<Blob | null> {
  if ('convertToBlob' in canvas) return canvas.convertToBlob({ type, quality: ENCODE_QUALITY });
  return new Promise((resolve) => canvas.toBlob(resolve, type, ENCODE_QUALITY));
}

/** WebP where the browser can encode it; Safari answers with PNG, so JPEG is the fallback. */
export async function encodeThumbnailCanvas(canvas: ThumbnailCanvas): Promise<Blob | null> {
  const webp = await canvasToBlob(canvas, 'image/webp');
  if (webp && webp.type === 'image/webp') return webp;
  return canvasToBlob(canvas, 'image/jpeg');
}
