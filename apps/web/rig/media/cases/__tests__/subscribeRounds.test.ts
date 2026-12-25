import { describe, expect, test } from 'bun:test';
import { subscribeRounds } from '../suite/subscribeRounds.ts';
import { play } from './call.ts';

describe('subscribe-rounds', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(subscribeRounds)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(subscribeRounds, {}, true)).toMatchObject({ result: 'pass', check: subscribeRounds.broken.fails });
  });

  test('fails when SDP sections and bytes grow across rounds', async () => {
    const out = await play(subscribeRounds, { sdpGrows: true });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('SDP sections and bytes do not grow from round 10 to round 50');
  });

  test('fails when description grows by 60 bytes per round with the same sections', async () => {
    const out = await play(subscribeRounds, { sdpBytesPerRound: 60 });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('SDP sections and bytes do not grow from round 10 to round 50');
    expect(out.came).toContain('bytes grew');
  });

  test('fails when a round never gets trackUnsubscribed', async () => {
    const out = await play(subscribeRounds, { dropUnsubscribe: true });
    expect(out.result).toBe('fail');
    expect(out.came).toContain('trackUnsubscribed did not arrive');
  });
});
