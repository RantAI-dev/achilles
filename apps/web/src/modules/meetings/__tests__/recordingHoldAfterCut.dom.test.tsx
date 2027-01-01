// What the page publishes after a cut in the connection, before and after the server has said what is recorded.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const CHECKING = /Checking whether this meeting is being recorded/;
const RETRYING = /Could not check whether this meeting is being recorded.*trying again/i;
const SHARE_STOPPED = /screen share was stopped/;
const HOWS = ['resume', 'restart'] as const;
type How = (typeof HOWS)[number];

/** In the meeting with every device on, having agreed to the recording if one runs. */
async function allOn(says: ServerSays, hold?: boolean): Promise<Page> {
  const page = await openPage(says, says !== null, hold);
  await page.join();
  if (page.notice() !== 'none') await page.stay();
  await page.turn('share', true);
  expect([page.live(), page.notice()]).toEqual(['mic camera share', 'none']);
  return page;
}

async function cutAndBack(page: Page, how: How, recording: boolean) {
  await page.cut(how);
  await page.back({ recording, newConnection: how === 'restart' });
}

const cases: [string, ServerSays, boolean][] = [
  ['no recording runs', null, false],
  ['the room says that it records', null, true],
  ['the agreed recording runs', REC_1, true],
  ['the agreed recording runs and its value is true', enforced(REC_1), true],
  ['the room no longer says that it records', REC_1, false],
];

describe('holding the devices after a reconnect', () => {
  for (const hold of [true, undefined]) {
    for (const how of HOWS) {
      for (const [name, says, recording] of cases) {
        it(`publishes nothing until the answer after a ${how} when ${name} (value ${hold ?? 'missing'})`, async () => {
          const page = await allOn(says, hold);
          const answer = page.holdAnswers();
          await cutAndBack(page, how, recording);
          expect([page.liveAtReport(), page.live()]).toEqual(['nothing', 'nothing']);
          for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
          // A flag that rises after the request would need an answer of its own.
          if (says || !recording) for (const up of [!recording, recording]) await page.flag(up);
          await page.pass(3_000);
          expect(page.live()).toBe('nothing');
          await answer();
          expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
          page.stop();
        });
      }
    }
  }

  it('says why the devices are off in a meeting without a recording', async () => {
    const page = await allOn(null);
    const answer = page.holdAnswers();
    await cutAndBack(page, 'resume', false);
    expect(page.line()).toMatch(CHECKING);
    await answer();
    expect(page.line()).toMatch(SHARE_STOPPED);
    await page.turn('share', true);
    expect([page.live(), page.line()]).toEqual(['mic camera share', 'Your microphone and camera are on again.']);
    page.stop();
  });

  it('counts only a request that was sent after the reconnect', async () => {
    const page = await allOn(null);
    const answer = page.holdAnswers();
    await cutAndBack(page, 'resume', false);
    await page.cut('resume');
    await answer();
    expect(page.live()).toBe('nothing');
    const second = page.holdAnswers();
    await page.back({ recording: false });
    expect(page.live()).toBe('nothing');
    await second();
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});

describe('the answer after a reconnect', () => {
  for (const recording of [true, false]) {
    it(`brings back what was on when no recording runs, with the room flag ${recording ? 'up' : 'down'}`, async () => {
      const page = await allOn(REC_1);
      await page.turn('camera', false);
      page.serverSays(null);
      await cutAndBack(page, 'restart', recording);
      expect([page.live(), page.notice()]).toEqual(['mic', 'none']);
      expect(page.line()).toMatch(SHARE_STOPPED);
      page.stop();
    });

    it(`closes a notice whose recording is over and brings the devices back, with the room flag ${recording ? 'up' : 'down'}`, async () => {
      const page = await openPage(null, false);
      await page.join();
      await page.event('rec-1', 'recording', 2, false);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
      page.serverSays(null);
      const answer = page.holdAnswers();
      await cutAndBack(page, 'resume', recording);
      expect(page.live()).toBe('nothing');
      await answer();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  for (const how of HOWS) {
    for (const recording of [true, false]) {
      const flag = recording ? 'up' : 'down';
      it(`keeps the devices off until Stay for a new recording whose value is false (${how}, room flag ${flag})`, async () => {
        const page = await allOn(REC_1);
        page.serverSays(REC_2);
        await cutAndBack(page, how, recording);
        expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
        await page.stay();
        expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
        page.stop();
      });

      it(`brings the devices back with the notice open for a new recording whose value is true (${how}, room flag ${flag})`, async () => {
        const page = await allOn(REC_1);
        page.serverSays(enforced(REC_2));
        await cutAndBack(page, how, recording);
        expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-2']);
        expect(page.line()).toMatch(SHARE_STOPPED);
        page.stop();
      });
    }

    it(`brings the devices back when the notice was open before the ${how} and the value is true`, async () => {
      const page = await openPage(null, false);
      await page.join();
      page.serverSays(enforced(REC_1));
      await page.event('rec-1', 'recording', 1, true);
      await page.turn('camera', false);
      expect([page.live(), page.notice()]).toEqual(['mic', 'rec-1']);
      const answer = page.holdAnswers();
      await cutAndBack(page, how, true);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
      expect(page.state().consentPrompt?.leftOutUntilStay ?? false).toBe(false);
      await answer();
      expect([page.live(), page.notice()]).toEqual(['mic', 'rec-1']);
      expect(page.state().consentPrompt?.leftOutUntilStay).toBe(true);
      page.stop();
    });
  }
});

describe('a request that fails after a reconnect', () => {
  const failing = async (says: ServerSays = null) => {
    const page = await allOn(says);
    page.serverFails(true);
    await cutAndBack(page, 'resume', says !== null);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
    expect(page.line()).toMatch(RETRYING);
    return page;
  };

  it('keeps the devices off, says so and is sent again after 1, 2 and then every 5 seconds', async () => {
    const page = await failing();
    const first = page.asked();
    const seen: number[] = [];
    for (const wait of [1_000, 2_000, 5_000, 5_000]) {
      await page.pass(wait - 1_000);
      seen.push(page.asked() - first);
      await page.pass(1_000);
      expect([page.live(), page.asked() - first]).toEqual(['nothing', seen.length]);
      expect(page.line()).toMatch(RETRYING);
    }
    expect(seen).toEqual([0, 1, 2, 3]);
    page.stop();
  });

  for (const device of ['mic', 'camera', 'share'] as const) {
    it(`is sent again at once when the person presses a button (${device})`, async () => {
      const page = await failing();
      const before = page.asked();
      await page.turn(device, true);
      expect([page.live(), page.asked()]).toEqual(['nothing', before + 1]);
      page.serverFails(false);
      await page.turn(device, true);
      expect([page.live(), page.asked()]).toEqual(['mic camera', before + 2]);
      await page.pass(10_000);
      expect(page.asked()).toBe(before + 2);
      page.stop();
    });
  }

  it('is not sent twice while one is out', async () => {
    const page = await failing();
    const before = page.asked();
    const answer = page.holdAnswers();
    await page.turn('mic', true);
    await page.turn('camera', true);
    await page.pass(3_000);
    expect(page.asked()).toBe(before + 1);
    page.serverFails(false);
    await answer();
    await page.pass(5_000);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });

  it('brings the devices back by itself when it succeeds later in a meeting without a recording', async () => {
    const page = await failing();
    await page.pass(20_000);
    expect(page.live()).toBe('nothing');
    page.serverFails(false);
    await page.pass(5_000);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('a server that asks for no hold', () => {
  for (const how of HOWS) {
    it(`has the devices on after a ${how}, without waiting for a request`, async () => {
      const page = await allOn(null, false);
      const answer = page.holdAnswers();
      await cutAndBack(page, how, false);
      // A new connection gets them right after the report.
      expect([page.liveAtReport(), page.live(), page.notice(), page.line()])
        .toEqual([how === 'restart' ? 'nothing' : 'mic camera share', 'mic camera share', 'none', '']);
      await page.turn('camera', false);
      await page.turn('camera', true);
      expect(page.live()).toBe('mic camera share');
      await answer();
      expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera share', 'none', '']);
      page.stop();
    });

    for (const recording of [true, false]) {
      it(`still waits for the answer after a ${how} when an agreed recording was known (room flag ${recording ? 'up' : 'down'})`, async () => {
        const page = await allOn(REC_1, false);
        const answer = page.holdAnswers();
        await cutAndBack(page, how, recording);
        expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
        expect(page.line()).toMatch(CHECKING);
        await answer();
        expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
        page.stop();
      });
    }
  }

  for (const value of [true, false]) {
    it(`follows the notice when the room reports a recording nothing has named, until the answer says ${value}`, async () => {
      const page = await allOn(null, false);
      page.serverSays(value ? enforced(REC_1) : REC_1);
      const answer = page.holdAnswers();
      await cutAndBack(page, 'restart', true);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
      await answer();
      expect([page.live(), page.notice()]).toEqual([value ? 'mic camera' : 'nothing', 'rec-1']);
      page.stop();
    });

    it(`follows the notice when the answer names another recording whose value is ${value}`, async () => {
      const page = await allOn(REC_1, false);
      page.serverSays(value ? enforced(REC_2) : REC_2);
      await cutAndBack(page, 'resume', true);
      expect([page.live(), page.notice()]).toEqual([value ? 'mic camera' : 'nothing', 'rec-2']);
      page.stop();
    });
  }

  it('follows the notice when the room starts recording before the answer, which leaves the devices off until Stay', async () => {
    const page = await allOn(null, false);
    page.serverSays(enforced(REC_1));
    const answer = page.holdAnswers();
    await cutAndBack(page, 'resume', false);
    expect(page.live()).toBe('mic camera share');
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  for (const [atJoin, later] of [[false, true], [true, false]] as const) {
    it(`is asked for by the last value received (${atJoin} at the join, then ${later})`, async () => {
      const page = await allOn(null, atJoin);
      const read = async () => {
        const answer = page.holdAnswers();
        await cutAndBack(page, 'resume', false);
        const live = page.live();
        await answer();
        return live;
      };
      page.serverHolds(later);
      await page.poll();
      expect(await read()).toBe(later ? 'nothing' : 'mic camera share');
      page.stop();
    });
  }

  it('still waits for the answer when a starting recording was agreed to and the room never said that it records', async () => {
    const page = await openPage(null, false, false);
    await page.join();
    await page.event('rec-1', 'starting', 2, false);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    const answer = page.holdAnswers();
    await cutAndBack(page, 'resume', false);
    expect([page.liveAtReport(), page.live()]).toEqual(['nothing', 'nothing']);
    expect(page.line()).toMatch(CHECKING);
    page.serverSays(REC_1);
    await answer();
    page.stop();
  });

  it('is asked for by the answer after a reconnect, for the next reconnect', async () => {
    const page = await allOn(null, true);
    page.serverHolds(false);
    await cutAndBack(page, 'resume', false);
    expect(page.live()).toBe('mic camera');
    page.holdAnswers();
    await cutAndBack(page, 'resume', false);
    expect([page.liveAtReport(), page.live()]).toEqual(['mic camera', 'mic camera']);
    page.stop();
  });

  it('takes the value of the join over one from before it', async () => {
    const page = await openPage(null, false, false);
    page.serverHolds(true);
    await page.join();
    page.holdAnswers();
    await cutAndBack(page, 'resume', false);
    expect(page.live()).toBe('nothing');
    page.stop();
  });
});

describe('a second recording that starts during a cut', () => {
  for (const leavesOut of [true, false]) {
    it(`gets its notice with the late answer, and nothing is published before (value ${leavesOut})`, async () => {
      const page = await allOn(enforced(REC_1));
      const seen: string[] = [];
      const stop = page.state().session!.subscribe(() => { if (page.live() !== 'mic camera share') seen.push(page.live()); });
      page.serverSays(leavesOut ? enforced(REC_2) : REC_2);
      const answer = page.holdAnswers();
      await cutAndBack(page, 'resume', false);
      await page.pass(8_000);
      expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
      expect(page.line()).toMatch(CHECKING);
      expect(seen.slice(-1)).toEqual(['nothing']);
      seen.length = 0;
      await answer();
      expect([page.live(), page.notice()]).toEqual([leavesOut ? 'mic camera' : 'nothing', 'rec-2']);
      if (!leavesOut) expect(seen.filter((live) => live !== 'nothing')).toEqual([]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      stop();
      page.stop();
    });
  }
});
