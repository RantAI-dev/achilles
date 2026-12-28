import { describe, expect, test } from 'bun:test';
import { itemUploadSessionStore } from '../itemUploadStore';

describe('item version counter', () => {
  test('a late read of an older version does not make the next link conflict', async () => {
    const store = itemUploadSessionStore('version-counter-test');
    const seen: number[] = [];
    const link = () =>
      store.enqueueItemOp('item-1', 1, async (expectedVersion) => {
        seen.push(expectedVersion);
        return { result: undefined, nextVersion: expectedVersion + 1 };
      });

    await link();
    await link();
    store.syncItemVersion('item-1', 2);
    await link();
    expect(seen).toEqual([1, 2, 3]);

    // Somebody else's edit still moves the counter forward.
    store.syncItemVersion('item-1', 9);
    await link();
    expect(seen).toEqual([1, 2, 3, 9]);
  });
});
