import { describe, expect, test } from 'bun:test';
import { publishAgain } from '../suite/publishAgain.ts';
import { play } from './call.ts';

describe('publish-again', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(publishAgain)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(publishAgain, {}, true)).toMatchObject({ result: 'pass', check: publishAgain.broken.fails });
  });

  test('fails when a trackSubscribed announcement is dropped', async () => {
    let dropped = false;
    const out = await play(publishAgain, {
      event(e) {
        if (e.k === 'state' && e.who === 'cleo' && e.name === 'trackSubscribed' && e.t > 1500 && !dropped) {
          dropped = true;
          return null;
        }
        return e;
      },
    });
    expect(out.result).toBe('fail');
    expect(out.check).toContain('new track is announced to both viewers');
  });
});
