import { describe, expect, test } from 'bun:test';
import { roomEnds } from '../suite/roomEnds.ts';
import { play } from './call.ts';

const ENDED_IN_WINDOW = 'the room disappears between 1 s before and 10 s after its departure time';

describe('room-ends', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(roomEnds)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(roomEnds, {}, true)).toMatchObject({ result: 'pass', check: roomEnds.broken.fails });
  });

  test('fails with the window check when the room ends too early', async () => {
    const out = await play(roomEnds, { roomEndsAfterMs: 5000 });
    expect(out.result).toBe('fail');
    expect(out.check).toBe(ENDED_IN_WINDOW);
    expect(out.came).toContain('ended too early');
  });

  test('fails with the window check when the room ends too late', async () => {
    const out = await play(roomEnds, { roomEndsAfterMs: Infinity });
    expect(out.result).toBe('fail');
    expect(out.check).toBe(ENDED_IN_WINDOW);
  });

  test('fails when an ended room returns 404 for ListParticipants', async () => {
    const out = await play(roomEnds, {
      service: (method, reply, body) =>
        method === 'ListParticipants' && body.room === 'room-ends' ? { status: 404, body: { code: 'not_found' } } : reply,
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('GetParticipant and ListParticipants return LiveKit status and code for ended and unknown rooms');
  });

  test('fails when an unknown room returns 200 for GetParticipant', async () => {
    const out = await play(roomEnds, {
      service: (method, reply, body) =>
        method === 'GetParticipant' && body.room === 'room-ends-unknown' ? { status: 200, body: {} } : reply,
    });
    expect(out.result).toBe('fail');
    expect(out.check).toBe('GetParticipant and ListParticipants return LiveKit status and code for ended and unknown rooms');
  });
});
