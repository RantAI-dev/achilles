/** Whole cases against a made-up server: a good one passes, and one with a fault fails in the check that is meant for it. */
import { describe, expect, test } from 'bun:test';
import type { RigEvent, StateEvent } from '../../types.ts';
import { data } from '../suite/data.ts';
import { fullReconnect } from '../suite/fullReconnect.ts';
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
import { play, type Wrong } from './call.ts';

const PLAYED = [join, twoRooms, kick, data, shortCut, resumeAfterCut, fullReconnect, sameMoment, screenShare, speakers, resumePublish, h264];

for (const which of PLAYED) {
  test(`${which.name} passes with a good server, and fails where it says when it is broken on purpose`, async () => {
    expect(await play(which)).toEqual({ result: 'pass', check: undefined, came: undefined, reason: undefined });
    expect(await play(which, {}, true)).toMatchObject({ result: 'pass', check: which.broken.fails });
  });
}

/** Changes what comes from `ms` after an event on. */
const from = (which: (e: StateEvent) => boolean, ms: number, change: (e: RigEvent) => RigEvent | null, forMs = Infinity): Wrong => {
  let since = Infinity;
  return {
    event(e) {
      if (e.k === 'state' && which(e)) since = Math.min(since, e.t + ms);
      return e.t >= since && e.t < since + forMs ? change(e) : e;
    },
  };
};

describe('a server that never does what the case is about', () => {
  test('leaves an offer without an answer', async () => {
    expect(await play(h264, { noAnswer: true })).toMatchObject({ result: 'fail', check: 'the server answers the offer of ana' });
  });

  test('or a browser that does not tell what it receives, is no proof for VP8', async () => {
    const { result, check } = await play(h264, { event: (e) => (e.k === 'stats' ? null : e) });
    expect([result, check]).toEqual(['fail', 'no picture of ana goes in another codec than VP8']);
  });

  test('carries no message in either of two rooms', async () => {
    const { result, check } = await play(twoRooms, { event: (e) => (e.k === 'state' && e.name === 'data' ? null : e) });
    expect([result, check]).toEqual(['fail', 'each message comes to the other one in its room']);
  });

  test('a cut that stopped nothing proves nothing', async () => {
    for (const which of [shortCut, resumeAfterCut]) {
      expect(await play(which, { counted: { droppedPackets: 0 } })).toMatchObject({ result: 'not-tested', reason: 'ana sent nothing during the cut' });
      expect(await play(which, { counted: { sentPackets: 3 } })).toMatchObject({ result: 'not-tested', reason: 'packets of ana came through the filter' });
      expect(await play(which, { counted: { bypassedPackets: 1 } })).toMatchObject({ result: 'not-tested', reason: 'packets of ana went around the filter' });
    }
  });
});

describe('what goes wrong after a check has held once', () => {
  test('a message that comes again', async () => {
    const wrong: Wrong = { adds: { after: (e) => e.name === 'data' && e.who === 'cleo' && e.detail?.topic === 'host-one', ms: 1000 } };
    expect(await play(data, wrong)).toMatchObject({ result: 'fail', check: 'no message came a second time' });
  });

  test('a track that comes again after a full reconnect', async () => {
    const again = { who: 'ben', name: 'trackSubscribed', detail: { from: 'ana', source: 'camera' } };
    const wrong: Wrong = { adds: { after: (e) => e.name === 'trackSubscribed' && e.who === 'ana' && e.t > 15_000, ms: 1500, what: again } };
    expect(await play(fullReconnect, wrong)).toMatchObject({ result: 'fail', check: 'nobody and nothing comes a second time' });
  });

  test('a shared screen that comes again', async () => {
    const wrong: Wrong = { adds: { after: (e) => e.name === 'trackSubscribed' && e.detail?.source === 'screen_share', ms: 2000 } };
    expect(await play(screenShare, wrong)).toMatchObject({ result: 'fail', check: 'they come once, under their own source' });
  });

  test('somebody who is silent and is named as a speaker', async () => {
    const wrong: Wrong = { adds: { after: (e) => e.name === 'activeSpeakers' && e.who === 'cleo', ms: 1500, what: { detail: { people: ['ana'] } } } };
    expect(await play(speakers, wrong)).toMatchObject({ result: 'fail', check: 'nobody is a speaker' });
  });

  const removed = (e: StateEvent) => e.name === 'disconnected' && e.who === 'ana';
  const media = (e: RigEvent) => (e.k === 'picture' || e.k === 'tone' ? null : e);

  test('the call of the others, some seconds after somebody was removed from it', async () => {
    expect(await play(kick, from(removed, 3000, media))).toMatchObject({ result: 'fail', check: 'the others still see and hear each other' });
  });

  const back = (e: StateEvent) => e.name === 'reconnected' && e.who === 'ana';

  test('a camera that came and then stands still', async () => {
    expect(await play(resumePublish, from(back, 3000, media))).toMatchObject({ result: 'fail', check: 'both still see and hear each other' });
  });

  test('pictures of somebody else, late and in either direction', async () => {
    for (const viewer of ['ana', 'ben']) {
      const swapped = (e: RigEvent) => (e.k === 'picture' && e.viewer === viewer ? { ...e, saw: 9 } : e);
      const { result, check } = await play(resumePublish, from(back, 13_500, swapped, 1000));
      expect([result, check]).toEqual(['fail', 'nobody is taken for somebody else']);
    }
  });
});

test('who was removed and still gets pictures and sound is found', async () => {
  const { result, check, came } = await play(kick, { removedStillGets: true });
  expect([result, check]).toEqual(['fail', kick.broken.fails]);
  expect(came!).toContain("ben's camera at ana");
});
