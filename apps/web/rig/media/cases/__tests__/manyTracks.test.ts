import { describe, expect, test } from 'bun:test';
import { manyTracks } from '../suite/manyTracks.ts';
import { play } from './call.ts';

describe('many-tracks', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(manyTracks)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(manyTracks, {}, true)).toMatchObject({ result: 'pass', check: manyTracks.broken.fails });
  });
});
