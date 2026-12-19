import { describe, expect, it } from 'bun:test';
import {
  DRIVE_THUMBNAIL_MAX_PX,
  driveThumbnailSize,
  isRasterImage,
  makeDriveThumbnail,
  MAX_THUMBNAIL_BYTES,
} from '../driveThumbnail';

describe('driveThumbnailSize', () => {
  it('fits 4000x1000 inside 400x400 keeping the aspect ratio', () => {
    expect(driveThumbnailSize(4000, 1000)).toEqual({ width: 400, height: 100 });
  });

  it('fits a portrait image by its long side', () => {
    expect(driveThumbnailSize(1000, 4000)).toEqual({ width: 100, height: 400 });
  });

  it('keeps a small image at its native size, never enlarged (300x200 and the 400x400 cap)', () => {
    expect(driveThumbnailSize(300, 200)).toEqual({ width: 300, height: 200 });
    expect(driveThumbnailSize(400, 400)).toEqual({ width: 400, height: 400 });
    expect(driveThumbnailSize(1, 1)).toEqual({ width: 1, height: 1 });
  });

  it('shrinks an image one pixel over the cap to fit', () => {
    expect(driveThumbnailSize(401, 400)).toEqual({ width: 400, height: 399 });
  });

  it('never exceeds the cap on either side', () => {
    for (const [w, h] of [[4000, 3000], [801, 799], [10000, 10], [10, 10000]] as const) {
      const size = driveThumbnailSize(w, h);
      expect(size).not.toBeNull();
      expect(size!.width).toBeLessThanOrEqual(DRIVE_THUMBNAIL_MAX_PX);
      expect(size!.height).toBeLessThanOrEqual(DRIVE_THUMBNAIL_MAX_PX);
      expect(size!.width).toBeGreaterThanOrEqual(1);
      expect(size!.height).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('isRasterImage', () => {
  it('names JPEG, PNG, WebP and GIF from the bytes, not the file name', () => {
    expect(isRasterImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(isRasterImage(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(isRasterImage(new TextEncoder().encode('RIFFxxxxWEBP'))).toBe(true);
    expect(isRasterImage(new TextEncoder().encode('GIF89a'))).toBe(true);
    expect(isRasterImage(new TextEncoder().encode('GIF87a'))).toBe(true);
  });

  it('refuses a PDF, text and empty bytes', () => {
    expect(isRasterImage(new TextEncoder().encode('%PDF-1.7\n'))).toBe(false);
    expect(isRasterImage(new TextEncoder().encode('hello'))).toBe(false);
    expect(isRasterImage(new Uint8Array(0))).toBe(false);
  });
});

describe('makeDriveThumbnail', () => {
  it('returns null rather than throwing where the browser cannot decode (no canvas here)', async () => {
    const blob = new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])], { type: 'image/jpeg' });
    expect(await makeDriveThumbnail(blob)).toBeNull();
    expect(MAX_THUMBNAIL_BYTES).toBe(262_144);
  });
});
