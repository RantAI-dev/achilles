import { describe, expect, test } from 'bun:test';
import { mutedFromTheStart } from '../suite/mutedFromTheStart.ts';
import { play } from './call.ts';

describe('muted-from-the-start', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(mutedFromTheStart)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(mutedFromTheStart, {}, true)).toMatchObject({ result: 'pass', check: mutedFromTheStart.broken.fails });
  });

  test('fails when publisher quality drops to poor', async () => {
    const out = await play(mutedFromTheStart, {
      adds: {
        after: (e) => e.who === 'ana' && e.name === 'trackUnmuted',
        ms: 100,
        what: { who: 'ben', name: 'quality', detail: { person: 'ana', quality: 'poor' } },
      },
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('ana connection quality is never poor or lost');
  });
});
