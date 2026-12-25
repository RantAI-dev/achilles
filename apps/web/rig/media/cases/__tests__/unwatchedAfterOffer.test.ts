import { describe, expect, test } from 'bun:test';
import { unwatchedAfterOffer } from '../suite/unwatchedAfterOffer.ts';
import { play } from './call.ts';

describe('unwatched-after-offer', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(unwatchedAfterOffer)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(unwatchedAfterOffer, {}, true)).toMatchObject({ result: 'pass', check: unwatchedAfterOffer.broken.fails });
  });
});
