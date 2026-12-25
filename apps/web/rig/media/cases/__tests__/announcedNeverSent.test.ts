import { describe, expect, test } from 'bun:test';
import { announcedNeverSent } from '../suite/announcedNeverSent.ts';
import { play } from './call.ts';

describe('announced-never-sent', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(announcedNeverSent)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(announcedNeverSent, {}, true)).toMatchObject({ result: 'pass', check: announcedNeverSent.broken.fails });
  });

  test('fails when pending track rejections are missing', async () => {
    const out = await play(announcedNeverSent, {
      event: (e) => (e.k === 'state' && e.who === 'cleo' && e.name === 'signal.requestResponse' ? null : e),
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('server caps pending tracks at 20 and rejects extras with LIMIT_EXCEEDED');
  });
});
