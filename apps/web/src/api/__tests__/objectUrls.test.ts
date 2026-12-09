import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createMediaObjectUrl, holdObjectUrl, resetObjectUrlRefCounts } from '../queries/objectUrls';

const created: string[] = [];
const revoked: string[] = [];
const realCreate = URL.createObjectURL;
const realRevoke = URL.revokeObjectURL;

beforeEach(() => {
  created.length = 0;
  revoked.length = 0;
  let n = 0;
  URL.createObjectURL = ((): string => {
    n += 1;
    const url = `blob:test/${n}`;
    created.push(url);
    return url;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revoked.push(url);
  }) as typeof URL.revokeObjectURL;
});

afterEach(() => {
  resetObjectUrlRefCounts();
  URL.createObjectURL = realCreate;
  URL.revokeObjectURL = realRevoke;
});

describe('createMediaObjectUrl', () => {
  it('builds a URL for image and video types only', () => {
    expect(createMediaObjectUrl(new Blob(['x']), 'image/webp')).toBe('blob:test/1');
    expect(createMediaObjectUrl(new Blob(['x']), 'video/mp4')).toBe('blob:test/2');
    expect(() => createMediaObjectUrl(new Blob(['x']), 'text/html')).toThrow();
    expect(() => createMediaObjectUrl(new Blob(['x']), 'application/pdf')).toThrow();
    expect(created).toHaveLength(2);
  });
});

describe('holdObjectUrl', () => {
  it('revokes only when the last holder lets go', () => {
    const url = 'blob:shared';
    const a = holdObjectUrl(url);
    const b = holdObjectUrl(url);
    a();
    expect(revoked).toEqual([]);
    b();
    expect(revoked).toEqual([url]);
  });

  it('ignores a second release from the same holder', () => {
    const url = 'blob:twice';
    const a = holdObjectUrl(url);
    const b = holdObjectUrl(url);
    a();
    a();
    expect(revoked).toEqual([]);
    b();
    expect(revoked).toEqual([url]);
  });

  it('runs onRevoked when the URL is revoked', () => {
    let dropped = 0;
    const release = holdObjectUrl('blob:cb', { onRevoked: () => (dropped += 1) });
    release();
    expect(dropped).toBe(1);
  });

  it('keeps the URL for the grace period, and a holder back in time cancels the revoke', async () => {
    const url = 'blob:grace';
    const first = holdObjectUrl(url, { graceMs: 30 });
    first();
    expect(revoked).toEqual([]);
    const again = holdObjectUrl(url, { graceMs: 30 });
    await new Promise((r) => setTimeout(r, 60));
    expect(revoked).toEqual([]);
    again();
    await new Promise((r) => setTimeout(r, 60));
    expect(revoked).toEqual([url]);
  });

  it('reset revokes every held URL', () => {
    holdObjectUrl('blob:one');
    holdObjectUrl('blob:two', { graceMs: 1000 });
    resetObjectUrlRefCounts();
    expect(revoked.sort()).toEqual(['blob:one', 'blob:two']);
  });
});
