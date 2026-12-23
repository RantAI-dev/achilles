// Two equal entries are two pieces of text left behind: discarding one leaves the other.
import { describe, expect, test } from 'bun:test';
import { createUnsentTextStore } from '../unsentText';
import { Harness } from './support/harness';

const left = { userId: 'ada', assetId: 'asset-1', title: 'Weekly plan', blocks: [{ type: 'paragraph' }], savedAt: 5 };

describe('discarding stored text', () => {
  test('removes one of two equal entries', () => {
    const { storage } = new Harness().tab('ada');
    createUnsentTextStore(storage, 'first page').save(left);
    createUnsentTextStore(storage, 'second page').save(left);
    const store = createUnsentTextStore(storage);
    expect(store.list('ada').length).toBe(2);

    store.discard(left);
    expect(store.list('ada')).toEqual([left]);
    store.discard(left);
    expect(store.list('ada')).toEqual([]);
  });
});
