import { expect, test } from 'bun:test';
import type { ServiceGrant } from '../../stack/token.ts';
import { hostOf } from '../host.ts';

test('a mute takes the microphone and leaves camera and shared sound alone', async () => {
  const calls: [string, object, ServiceGrant][] = [];
  const tracks = [
    { sid: 'mic', type: 'AUDIO', source: 'MICROPHONE' },
    { sid: 'cam', type: 'VIDEO', source: 'CAMERA' },
    { sid: 'shared', type: 'AUDIO', source: 'SCREEN_SHARE_AUDIO' },
    { sid: 'quiet', type: 'AUDIO', source: 'MICROPHONE', muted: true },
  ];
  await hostOf(async (...call) => {
    calls.push(call);
    return { status: 200, body: { identity: 'ana', sid: 's', tracks } };
  }, 'one').mute('ana');
  const admin = { roomAdmin: true, room: 'one' };
  expect(calls).toEqual([
    ['GetParticipant', { room: 'one', identity: 'ana' }, admin],
    ['MutePublishedTrack', { room: 'one', identity: 'ana', trackSid: 'mic', muted: true }, admin],
  ]);
});

test('a refusal is told with its status and code', async () => {
  const host = hostOf(() => Promise.resolve({ status: 404, body: { code: 'not_found', msg: 'x' } }), 'one');
  expect(await host.remove('ana').catch((error: Error) => error.message)).toBe('the server answered RemoveParticipant with 404 not_found');
});

test('the people of a room are counted in either spelling, and none is a number too', async () => {
  const rooms = [{ name: 'a', sid: '1', num_participants: 2 }, { name: 'b', sid: '2', numParticipants: 3 }, { name: 'c', sid: '3' }];
  const sizes = await hostOf(() => Promise.resolve({ status: 200, body: { rooms } }), 'one').roomSizes();
  expect(sizes.map(({ people }) => people)).toEqual([2, 3, 0]);
});
