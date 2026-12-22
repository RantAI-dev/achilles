import { describe, expect, test } from 'bun:test';

import { imageDimensions } from '../handlers/workspaceImageDims';

// The cases of crates/achilles-blobs/src/image_dims.rs, so both readers answer the same sizes.

const ascii = (text: string) => Array.from(text, (ch) => ch.charCodeAt(0));
const be = (value: number, length: number) => Array.from({ length }, (_, i) => (value >>> (8 * (length - 1 - i))) & 0xff);
const le = (value: number, length: number) => be(value, length).reverse();
const sizeOf = (...parts: number[][]) => imageDimensions(new Uint8Array(parts.flat()));

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const webp = (chunk: string) => [ascii('RIFF'), le(0, 4), ascii('WEBP'), ascii(chunk), le(10, 4)];
const frame = (marker: number, width: number, height: number) => [0xff, marker, 0x00, 0x11, 0x08, ...be(height, 2), ...be(width, 2)];

describe('imageDimensions', () => {
  test('reads PNG IHDR and both GIF versions', () => {
    expect(sizeOf(PNG, be(13, 4), ascii('IHDR'), be(1920, 4), be(1080, 4))).toEqual({ width: 1920, height: 1080 });
    for (const magic of ['GIF87a', 'GIF89a']) {
      expect(sizeOf(ascii(magic), le(320, 2), le(200, 2))).toEqual({ width: 320, height: 200 });
    }
  });

  test('walks JPEG segments to the first frame, past a DHT', () => {
    const dht = [0xff, 0xc4, 0x00, 0x05, 1, 2, 3];
    expect(sizeOf([0xff, 0xd8], dht, frame(0xc2, 800, 600))).toEqual({ width: 800, height: 600 });
    expect(sizeOf([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08])).toBeNull();
  });

  test('reads WebP lossy, lossless and extended', () => {
    expect(sizeOf(...webp('VP8 '), [0, 0, 0, 0x9d, 0x01, 0x2a], le(960, 2), le(640, 2))).toEqual({ width: 960, height: 640 });
    expect(sizeOf(...webp('VP8L'), [0x2f], le(99 + 49 * 0x4000, 4))).toEqual({ width: 100, height: 50 });
    expect(sizeOf(...webp('VP8X'), le(0, 4), le(4095, 3), le(2047, 3))).toEqual({ width: 4096, height: 2048 });
  });

  test('answers null for a truncated or foreign header', () => {
    expect(sizeOf(PNG, be(13, 4), ascii('IHDR'))).toBeNull();
    expect(sizeOf(ascii('GIF89a'), [1])).toBeNull();
    expect(sizeOf(ascii('plain bytes, no header'))).toBeNull();
  });
});
