import { describe, expect, test } from 'bun:test';
import { firstMessage } from '../suite/firstMessage.ts';
import { play } from './call.ts';

describe('first-message', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(firstMessage)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(firstMessage, {}, true)).toMatchObject({ result: 'pass', check: firstMessage.broken.fails });
  });

  test('fails when messages sent while held arrive out of order', async () => {
    const out = await play(firstMessage, {
      event(e) {
        if (e.k !== 'state' || e.who !== 'cleo' || e.name !== 'data' || e.detail?.topic !== 'during-hold') return e;
        if (e.detail?.text === 'm-2') return { ...e, detail: { ...e.detail, text: 'm-3' } };
        if (e.detail?.text === 'm-3') return { ...e, detail: { ...e.detail, text: 'm-2' } };
        return e;
      },
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('cleo receives the reliable messages sent while her connection was held, once and in order');
  });
});
