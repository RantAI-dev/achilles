import { describe, expect, it } from 'bun:test';
import {
  checkRoomMediaFile,
  MAX_ROOM_IMAGE_BYTES,
  MAX_ROOM_MEDIA,
  MAX_ROOM_VIDEO_BYTES,
  roomMediaKindOf,
} from '../roomMediaLimits';

const base = { detectedType: 'image/jpeg', sizeBytes: 1024, durationSeconds: null, currentCount: 0 };

describe('checkRoomMediaFile', () => {
  it('accepts a small image and a short video', () => {
    expect(checkRoomMediaFile(base)).toBeNull();
    expect(checkRoomMediaFile({ ...base, detectedType: 'video/mp4', durationSeconds: 60 })).toBeNull();
  });

  it('rejects a type that is not on the allowlist or not detected', () => {
    expect(checkRoomMediaFile({ ...base, detectedType: null })).toBe('type');
    expect(checkRoomMediaFile({ ...base, detectedType: 'application/pdf' })).toBe('type');
    expect(checkRoomMediaFile({ ...base, detectedType: 'image/gif' })).toBe('type');
  });

  it('allows the tenth item and rejects the eleventh', () => {
    expect(MAX_ROOM_MEDIA).toBe(10);
    expect(checkRoomMediaFile({ ...base, currentCount: 9 })).toBeNull();
    expect(checkRoomMediaFile({ ...base, currentCount: 10 })).toBe('count');
  });

  it('allows an image of exactly 10485760 bytes and rejects one more byte', () => {
    expect(MAX_ROOM_IMAGE_BYTES).toBe(10_485_760);
    expect(checkRoomMediaFile({ ...base, sizeBytes: MAX_ROOM_IMAGE_BYTES })).toBeNull();
    expect(checkRoomMediaFile({ ...base, sizeBytes: MAX_ROOM_IMAGE_BYTES + 1 })).toBe('size');
  });

  it('uses the video size limit for videos', () => {
    expect(MAX_ROOM_VIDEO_BYTES).toBe(26_214_400);
    expect(checkRoomMediaFile({ ...base, detectedType: 'video/webm', sizeBytes: MAX_ROOM_IMAGE_BYTES + 1 })).toBeNull();
    expect(checkRoomMediaFile({ ...base, detectedType: 'video/webm', sizeBytes: MAX_ROOM_VIDEO_BYTES + 1 })).toBe('size');
  });

  it('rejects a video longer than 60 seconds and skips the check when no duration is known', () => {
    expect(checkRoomMediaFile({ ...base, detectedType: 'video/mp4', durationSeconds: 60.5 })).toBe('duration');
    expect(checkRoomMediaFile({ ...base, detectedType: 'video/mp4', durationSeconds: null })).toBeNull();
  });

  it('does not apply the duration rule to images', () => {
    expect(checkRoomMediaFile({ ...base, durationSeconds: 999 })).toBeNull();
  });

  it('reports the first failing rule: type before count, count before size', () => {
    expect(checkRoomMediaFile({ detectedType: null, sizeBytes: MAX_ROOM_VIDEO_BYTES + 1, durationSeconds: null, currentCount: 10 })).toBe('type');
    expect(checkRoomMediaFile({ ...base, sizeBytes: MAX_ROOM_IMAGE_BYTES + 1, currentCount: 10 })).toBe('count');
  });

  it('maps content types to kinds', () => {
    expect(roomMediaKindOf('image/webp')).toBe('image');
    expect(roomMediaKindOf('video/webm')).toBe('video');
    expect(roomMediaKindOf('image/gif')).toBeNull();
  });
});
