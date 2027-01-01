// What the page publishes through a full reconnect, in which the media kit publishes the devices again before the
// page hears that the connection is back.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  agreedToRec1, clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const CHECKING = /Checking whether this meeting is being recorded/;
const BOTH = 'Your microphone and camera are on again.';
const SHARE_STOPPED = 'Your screen share was stopped and will need to be started again.';

/** In a meeting without a recording, with microphone and camera on, and the share as well if asked. */
async function joined(hold?: boolean, share = false): Promise<Page> {
  const page = await openPage(null, false, hold);
  await page.join();
  if (share) await page.turn('share', true);
  expect(page.live()).toBe(share ? 'mic camera share' : 'mic camera');
  return page;
}

/** The agreed recording still runs. */
async function agreed(): Promise<Page> {
  const page = await openPage(REC_1, true);
  await page.join();
  await page.stay();
  expect(page.live()).toBe('mic camera');
  return page;
}

const back = (page: Page, recording: boolean) => page.back({ recording, newConnection: true });

describe('a person who agreed to the recording that still runs', () => {
  it('gets microphone and camera back with the answer, and a line that says so', async () => {
    const page = await agreed();
    const answer = page.holdAnswers();
    await page.cut();
    expect(page.live()).toBe('nothing');
    await back(page, true);
    expect([FakeRoom.published, page.live(), page.notice()]).toEqual([['nothing'], 'nothing', 'none']);
    expect(page.line()).toMatch(CHECKING);
    await answer();
    expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', BOTH]);
    page.stop();
  });

  for (const [off, rest] of [['mic', 'camera'], ['camera', 'mic']] as const) {
    for (const when of ['before', 'during'] as const) {
      it(`keeps a device off that they turned off ${when} the cut (${off})`, async () => {
        const page = await agreed();
        if (when === 'before') await page.turn(off, false);
        await page.cut();
        if (when === 'during') await page.turn(off, false);
        await back(page, true);
        expect([FakeRoom.published, page.live()]).toEqual([['nothing'], rest]);
        page.stop();
      });
    }
  }

  it('gets back what was on before the first cut when a second one comes before the answer', async () => {
    const page = await agreed();
    const answer = page.holdAnswers();
    for (let i = 0; i < 2; i += 1) {
      await page.cut();
      await back(page, true);
      expect(page.live()).toBe('nothing');
    }
    expect(FakeRoom.published).toEqual(['nothing', 'nothing']);
    await answer();
    expect([page.live(), page.line()]).toEqual(['mic camera', BOTH]);
    page.stop();
  });

  it('gets back what was on when the devices went off one after another during the cut', async () => {
    const page = await agreedToRec1();
    const seen: string[] = [];
    const stop = page.state().session!.subscribe(() => { seen.push(page.live()); });
    let cameraIsOff = () => {};
    FakeRoom.cameraOff = new Promise<void>((resolve) => { cameraIsOff = resolve; });
    const answer = page.holdAnswers();
    await page.cut();
    expect(page.live()).toBe('camera');
    cameraIsOff();
    await settle();
    expect([...new Set(seen)]).toEqual(['mic camera share', 'camera share', 'camera', 'nothing']);
    await back(page, true);
    expect(page.live()).toBe('nothing');
    await answer();
    expect(page.live()).toBe('mic camera');
    expect(page.line()).toMatch(/screen share was stopped/);
    stop();
    page.stop();
  });
});

describe('a person who pressed Withdraw and has no answer yet when the cut begins', () => {
  for (const newConnection of [true, false]) {
    it(`has nothing published until the withdrawal or the notice lets it (${newConnection ? 'new' : 'same'} connection)`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      await page.turn('share', true);
      const store = page.holdWithdrawal();
      await page.withdraw();
      expect(page.live()).toBe('mic camera share');
      const answer = page.holdAnswers();
      await page.cut();
      expect(page.live()).toBe('nothing');
      await page.back({ recording: true, newConnection });
      expect([FakeRoom.published, page.liveAtReport(), page.live()]).toEqual([['nothing'], 'nothing', 'nothing']);
      await answer();
      await page.pass(1_000);
      // A new connection is asked again, and the recorder leaves it out until Stay. The same one waits for the answer.
      expect([page.live(), page.notice()]).toEqual(newConnection ? ['mic camera', 'rec-1'] : ['nothing', 'none']);
      await store();
      await page.pass(1_000);
      expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'rec-1', `${BOTH} ${SHARE_STOPPED}`]);
      page.stop();
    });
  }
});

describe('a person who has not agreed', () => {
  it('publishes nothing and gets the notice when a recording started during the cut', async () => {
    const page = await joined();
    await page.cut();
    page.serverSays(REC_1);
    await back(page, true);
    expect([FakeRoom.published, page.live(), page.notice()]).toEqual([['nothing'], 'nothing', 'rec-1']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('publishes nothing while the notice was open before the cut', async () => {
    const page = await joined();
    await page.event('rec-1', 'recording', 2, false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.serverSays(REC_1);
    await page.cut();
    await back(page, true);
    expect([FakeRoom.published, page.live(), page.notice()]).toEqual([['nothing'], 'nothing', 'rec-1']);
    page.stop();
  });
});

describe('a recording that starts during the cut, after an agreed one has ended', () => {
  it('has nothing published before its own notice is answered', async () => {
    const page = await openPage(REC_1, true, false);
    await page.join();
    await page.stay();
    page.serverSays(null);
    await page.event('rec-1', 'processing', 5);
    await page.flag(false);
    await page.poll();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    await page.cut();
    page.serverSays(REC_2);
    await back(page, true);
    expect([FakeRoom.published, page.liveAtReport(), page.live(), page.notice()]).toEqual([['nothing'], 'nothing', 'nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('a second cut before the first reconnect is reported', () => {
  it('has its own question to the server, and nothing is published before that answer', async () => {
    const page = await joined(true);
    let cameraIsOff = () => {};
    FakeRoom.cameraOff = new Promise<void>((resolve) => { cameraIsOff = resolve; });
    await page.cut();
    await back(page, false);
    const before = page.asked();
    await page.cut();
    cameraIsOff();
    FakeRoom.cameraOff = null;
    await settle();
    expect([page.asked() - before, page.live()]).toEqual([0, 'nothing']);
    page.serverSays(REC_1);
    const answer = page.holdAnswers();
    await back(page, true);
    expect([FakeRoom.published, page.asked() - before, page.live()]).toEqual([['nothing', 'nothing'], 1, 'nothing']);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.stop();
  });
});

describe('devices that are on again right after a full reconnect', () => {
  it('are those of a meeting without a recording when the server asks for no hold', async () => {
    const page = await joined(false, true);
    const answer = page.holdAnswers();
    await page.cut();
    await back(page, false);
    await answer();
    expect([FakeRoom.published, page.live(), page.line()]).toEqual([['nothing'], 'mic camera share', '']);
    expect(FakeRoom.timesOff).toBe(0);
    page.stop();
  });

  for (const [name, says] of [['no recording', null], ['a recording', REC_1]] as [string, ServerSays][]) {
    it(`are those of a call, with ${name} in the room`, async () => {
      const page = await openPage(says, says !== null, true, 'call');
      await page.join();
      await page.turn('share', true);
      await page.cut();
      await back(page, says !== null);
      expect([FakeRoom.published, page.live(), page.notice()]).toEqual([['nothing'], 'mic camera share', 'none']);
      expect(FakeRoom.timesOff).toBe(0);
      page.stop();
    });
  }
});

describe('a server that changes what it asks for during the cut', () => {
  for (const how of ['restart', 'resume'] as const) {
    it(`does not end the hold before the answer (${how})`, async () => {
      const page = await joined(true);
      await page.cut(how);
      page.serverHolds(false);
      await page.poll();
      const answer = page.holdAnswers();
      await back(page, false);
      await page.flag(false);
      expect(page.live()).toBe('nothing');
      expect(page.line()).toMatch(CHECKING);
      await answer();
      expect([page.live(), page.line()]).toEqual(['mic camera', BOTH]);
      page.stop();
    });
  }

  it('does not end the hold at a second cut before the answer', async () => {
    const page = await joined(true);
    const answer = page.holdAnswers();
    await page.cut();
    await back(page, false);
    page.serverHolds(false);
    await page.poll();
    await page.cut();
    await back(page, false);
    await page.flag(false);
    expect([FakeRoom.published, page.live()]).toEqual([['nothing', 'nothing'], 'nothing']);
    expect(page.line()).toMatch(CHECKING);
    await answer();
    expect([page.live(), page.line()]).toEqual(['mic camera', BOTH]);
    page.stop();
  });

  for (const [name, says, left] of [
    ['true', enforced(REC_1), 'mic camera'], ['false', REC_1, 'nothing'],
  ] as const) {
    it(`publishes nothing when a recording started during the cut (isConsentEnforced ${name})`, async () => {
      const page = await joined(false);
      const answer = page.holdAnswers();
      await page.cut();
      expect(page.live()).toBe('mic camera');
      page.serverSays(says);
      page.serverHolds(true);
      await back(page, true);
      expect([FakeRoom.published, page.liveAtReport()]).toEqual([['nothing'], 'nothing']);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
      await answer();
      expect([page.live(), page.notice()]).toEqual([left, 'rec-1']);
      page.stop();
    });
  }

  it('keeps a device off that the person turned off during the cut when a recording started in it', async () => {
    const page = await joined(false);
    await page.cut();
    await page.turn('camera', false);
    page.serverSays(enforced(REC_1));
    page.serverHolds(true);
    await back(page, true);
    expect([FakeRoom.published, page.live(), page.notice(), page.line()]).toEqual([['nothing'], 'mic', 'rec-1', 'Your microphone is on again.']);
    page.stop();
  });

  it('gets the devices off at the reconnect when it now asks for a hold, and back with the answer', async () => {
    const page = await joined(false);
    await page.cut();
    page.serverHolds(true);
    await page.poll();
    const answer = page.holdAnswers();
    await back(page, false);
    expect([FakeRoom.published, page.liveAtReport(), page.live()]).toEqual([['nothing'], 'nothing', 'nothing']);
    expect(page.line()).toMatch(CHECKING);
    await answer();
    expect([page.live(), page.line()]).toEqual(['mic camera', BOTH]);
    page.stop();
  });
});

describe('a camera that takes longer to go off than the page waits', () => {
  const shown = (page: Page) => page.state().session!.getSnapshot().participants.find((p) => p.isLocal)!.cameraOn;

  for (const how of ['restart', 'resume'] as const) {
    /** The connection is back and reported, and the camera is still on its way off. */
    async function reportedEarly() {
      const page = await joined(true);
      let cameraIsOff = () => {};
      FakeRoom.cameraOff = new Promise<void>((resolve) => { cameraIsOff = resolve; });
      const answer = page.holdAnswers();
      await page.cut(how);
      await back(page, false);
      await page.pass(1000);
      expect(page.line()).toMatch(CHECKING);
      return { page, answer, lands: async () => { cameraIsOff(); FakeRoom.cameraOff = null; await settle(); } };
    }

    it(`comes back with the answer (${how})`, async () => {
      const { page, answer, lands } = await reportedEarly();
      await lands();
      expect(page.live()).toBe('nothing');
      await answer();
      expect([page.live(), page.line()]).toEqual(['mic camera', BOTH]);
      page.stop();
    });

    it(`comes back when the answer is there first (${how})`, async () => {
      const { page, answer, lands } = await reportedEarly();
      await answer();
      await lands();
      expect([page.live(), page.line()]).toEqual(['mic camera', BOTH]);
      page.stop();
    });

    for (const [last, live] of [['on', 'mic camera'], ['off', 'mic']] as const) {
      it(`follows the last press of the person before the answer (${last}, ${how})`, async () => {
        const { page, answer, lands } = await reportedEarly();
        const press = async (on: boolean) => { await act(async () => { void page.state().session!.setCamera(on); await Promise.resolve(); }); };
        await press(false);
        if (last === 'on') await press(true);
        await lands();
        await answer();
        expect(page.live()).toBe(live);
        page.stop();
      });
    }
  }

  it('shows as off at once and sends nothing, also when it could not be turned off', async () => {
    const page = await joined(true);
    let fails = () => {};
    FakeRoom.cameraOff = new Promise<void>((_, reject) => { fails = () => reject(new Error('busy')); });
    page.holdAnswers();
    await page.cut('resume');
    await back(page, false);
    await page.pass(1000);
    expect(shown(page)).toBe(false);
    fails();
    await settle();
    expect([page.live(), page.sending(), shown(page)]).toEqual(['camera', 'nothing', false]);
    page.stop();
  });

  it('shows as on until a press of the person has turned it off', async () => {
    const page = await joined(true);
    let cameraIsOff = () => {};
    FakeRoom.cameraOff = new Promise<void>((resolve) => { cameraIsOff = resolve; });
    const pressed = page.state().session!.setCamera(false);
    await page.flag(false);
    expect(shown(page)).toBe(true);
    cameraIsOff();
    await act(() => pressed);
    expect(shown(page)).toBe(false);
    await page.turn('camera', true);
    expect([shown(page), page.live()]).toEqual([true, 'mic camera']);
    page.stop();
  });
});
