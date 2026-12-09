import { describe, expect, it } from 'bun:test';
import { RoomMediaRejectedError, readVideoDuration, sniffRoomMediaType } from '../queries/roomMediaUpload';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);

describe('sniffRoomMediaType', () => {
  it('reads the type from the bytes, not from the file name', async () => {
    expect(await sniffRoomMediaType(new File([PNG], 'whiteboard.jpg', { type: 'image/jpeg' }))).toBe('image/png');
  });

  it('returns null for a PDF named as a picture', async () => {
    const pdf = new TextEncoder().encode('%PDF-1.7\n%âã\n');
    expect(await sniffRoomMediaType(new File([pdf], 'plan.png', { type: 'image/png' }))).toBeNull();
  });
});

describe('readVideoDuration', () => {
  it('reports no duration when the environment has no document, so the rule is skipped', async () => {
    expect(await readVideoDuration(new Blob([PNG], { type: 'video/mp4' }))).toBeNull();
  });
});

describe('RoomMediaRejectedError', () => {
  it('maps each rule to its status and code, and keeps the reason', () => {
    const cases: ['type' | 'size' | 'duration' | 'count', number, string][] = [
      ['type', 415, 'unsupported_media_type'],
      ['size', 413, 'payload_too_large'],
      ['duration', 400, 'invalid_request'],
      ['count', 409, 'room_media_limit_reached'],
    ];
    for (const [reason, status, code] of cases) {
      const err = new RoomMediaRejectedError(reason);
      expect(err.reason).toBe(reason);
      expect(err.status).toBe(status);
      expect(err.code).toBe(code);
    }
  });
});
