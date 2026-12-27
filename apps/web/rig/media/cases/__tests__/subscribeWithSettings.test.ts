import { describe, expect, test } from 'bun:test';
import { subscribeWithSettings } from '../suite/subscribeWithSettings.ts';
import { play } from './call.ts';

describe('subscribe-with-settings', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(subscribeWithSettings)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(subscribeWithSettings, {}, true)).toMatchObject({ result: 'pass', check: subscribeWithSettings.broken.fails });
  });

  test('fails when the requested low size is ignored and default height arrives', async () => {
    const out = await play(subscribeWithSettings, {
      event: (e) => (e.k === 'picture' && e.viewer === 'ben' ? { ...e, width: 640, height: 360 } : e),
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('ben receives ana camera at 180 lines');
  });
});
