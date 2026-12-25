import { describe, expect, test } from 'bun:test';
import { roomEnds } from '../suite/roomEnds.ts';
import { play } from './call.ts';

describe('room-ends', () => {
  test('passes with a good server, and fails where it says when broken', async () => {
    expect(await play(roomEnds)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(roomEnds, {}, true)).toMatchObject({ result: 'pass', check: roomEnds.broken.fails });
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
