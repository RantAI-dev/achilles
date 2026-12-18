import { describe, expect, it } from 'bun:test';
import { collectWorkPages } from '../pages';

describe('Work navigation options', () => {
  it('follows opaque cursors, including through empty ACL-filtered pages', async () => {
    const cursors: (string | undefined)[] = [];
    const rows = await collectWorkPages(async cursor => {
      cursors.push(cursor);
      if (!cursor) return { data: ['a'], nextCursor: 'X' };
      if (cursor === 'X') return { data: [], nextCursor: 'Y' };
      return { data: ['b'] };
    });
    expect(cursors).toEqual([undefined, 'X', 'Y']);
    expect(rows).toEqual(['a', 'b']);
  });

  it('stops on a broken cursor and on session cancellation', async () => {
    await expect(collectWorkPages(async () => ({ data: [], nextCursor: 'X' }))).rejects.toThrow();
    const controller = new AbortController();
    let reads = 0;
    await expect(collectWorkPages(async () => {
      reads++;
      controller.abort();
      return { data: ['private'], nextCursor: 'X' };
    }, controller.signal)).rejects.toThrow();
    expect(reads).toBe(1);
  });
});
