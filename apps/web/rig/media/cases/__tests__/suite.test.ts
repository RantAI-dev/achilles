/** Whole cases against a made-up server: a good one passes, and one with a fault fails in the check that is meant for it. */
import { describe, expect, test } from 'bun:test';
import { data } from '../suite/data.ts';
import { h264 } from '../suite/h264.ts';
import { join } from '../suite/join.ts';
import { kick } from '../suite/kick.ts';
import { resumeAfterCut } from '../suite/resume.ts';
import { resumePublish } from '../suite/resumePublish.ts';
import { sameMoment } from '../suite/sameMoment.ts';
import { screenShare } from '../suite/screen.ts';
import { shortCut } from '../suite/shortCut.ts';
import { speakers } from '../suite/speakers.ts';
import { twoRooms } from '../suite/twoRooms.ts';
import { play } from './call.ts';

const PLAYED = [join, twoRooms, kick, data, shortCut, resumeAfterCut, sameMoment, screenShare, speakers, resumePublish, h264];

for (const which of PLAYED) {
  test(`${which.name} passes with a good server, and fails where it says when it is broken on purpose`, async () => {
    expect(await play(which)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(which, {}, true)).toMatchObject({ result: 'pass', check: which.broken.fails });
  });
}

describe('a server that never does what the case is about', () => {
  test('leaves an offer without an answer', async () => {
    expect(await play(h264, { noAnswer: true })).toMatchObject({ result: 'fail', check: 'the server answers the offer of ana' });
  });

  test('or a browser that does not tell what it receives, is no proof for VP8', async () => {
    const { result, check } = await play(h264, { event: (e) => (e.k === 'stats' ? null : e) });
    expect([result, check]).toEqual(['fail', 'no picture of ana goes in another codec than VP8']);
  });
});
