import { describe, expect, it } from 'bun:test';
import { thumbnailSize } from '../roomMediaThumbnail';

describe('thumbnailSize', () => {
  it('makes the shorter side 160 px for a landscape photo and keeps the aspect ratio', () => {
    expect(thumbnailSize(1600, 900)).toEqual({ width: 284, height: 160 });
  });

  it('makes the shorter side 160 px for a portrait photo and keeps the aspect ratio', () => {
    expect(thumbnailSize(900, 1600)).toEqual({ width: 160, height: 284 });
  });

  it('makes a square photo 160 by 160', () => {
    expect(thumbnailSize(1000, 1000)).toEqual({ width: 160, height: 160 });
  });

  it('returns null when the shorter side is already 160 px or less', () => {
    expect(thumbnailSize(160, 900)).toBeNull();
    expect(thumbnailSize(800, 120)).toBeNull();
    expect(thumbnailSize(160, 160)).toBeNull();
  });
});
