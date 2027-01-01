// Every recording shows the same notice, and the devices stay off until the person goes on: during a cut of the
// signalling, when nothing but an event or the room tells of it, when the value of a running recording changes, and when the answer cannot be stored.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  clock, enforced, FakeRoom, fakeLivekitClient, openPage, realLivekitClient, REC_1, settle, type Page,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

/** In the meeting with every device on, and nothing is recorded yet. */
async function allOn(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.turn('share', true);
  expect(page.live()).toBe('mic camera share');
  return page;
}

const learnBy = {
  event: async (page: Page) => { page.serverSays(REC_1); await page.event('rec-1', 'recording', 2, false); },
  poll: async (page: Page) => { page.serverSays(REC_1); await page.poll(); },
};

/** Every device waits on its way off. With the returned calls each goes off, or that call and every later one fails. */
function holdAll() {
  const held = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  [FakeRoom.micOff, FakeRoom.cameraOff, FakeRoom.shareOff] = held.map(({ promise }) => promise);
  const freed = () => { FakeRoom.micOff = null; FakeRoom.cameraOff = null; FakeRoom.shareOff = null; };
  return {
    async goOff() { freed(); for (const { resolve } of held) resolve(); await settle(); },
    async fail() { for (const { reject } of held) reject(new Error('not turned off')); await settle(); },
  };
}

describe('devices that the client has not turned off yet when the notice opens', () => {
  for (const [when, before] of [
    ['in a call', async () => undefined],
    ['after the value true', (page: Page) => page.event('rec-1', 'recording', 1, true)],
    ['during a cut of the signalling', (page: Page) => page.cut('resume')],
  ] as const) {
    for (const end of ['goOff', 'fail'] as const) {
      it(`send nothing from the moment the notice opens, ${when} (${end})`, async () => {
        const page = await allOn();
        await before(page);
        expect(page.sending()).toBe('mic camera share');
        const held = holdAll();
        const asked = FakeRoom.micAskedOff;
        page.serverSays(REC_1);
        await page.event('rec-1', 'recording', 2, false);
        // The page shows them as off at once, and also those that the client could not turn off.
        const shownOn = () => {
          const own = page.state().session!.getSnapshot().participants.find((p) => p.isLocal)!;
          return [own.micOn, own.cameraOn, own.screenSharing];
        };
        expect([page.live(), page.sending(), page.notice(), shownOn()]).toEqual(['mic camera share', 'nothing', 'rec-1', [false, false, false]]);
        await held[end]();
        expect([page.sending(), page.notice(), shownOn()]).toEqual(['nothing', 'rec-1', [false, false, false]]);
        expect(FakeRoom.micAskedOff - asked).toBe(1);
        if (when === 'during a cut of the signalling') await page.back({ recording: true });
        expect(page.sending()).toBe('nothing');
        await page.stay();
        expect([page.sending(), page.notice()]).toEqual(['mic camera', 'none']);
        // A press starts another share.
        FakeRoom.shareOff = null;
        await page.turn('share', true);
        expect(page.sending()).toBe('mic camera share');
        page.stop();
      });
    }
  }
});

describe('the notice', () => {
  for (const [how, learn] of [
    ['an event', async (page: Page) => { page.serverSays(REC_1); await page.event('rec-1', 'recording', 2, false); }],
    ['a poll', learnBy.poll],
    ['the media room', (page: Page) => page.flag(true)],
    ['a short cut', async (page: Page) => { page.serverSays(REC_1); await page.cut('resume'); await page.back({ recording: true }); await page.pass(2_000); }],
    ['a new connection', async (page: Page) => { page.serverSays(REC_1); await page.cut(); await page.back({ recording: true, newConnection: true }); await page.pass(2_000); }],
  ] as const) {
    it(`is drawn after every device has stopped sending (${how})`, async () => {
      const page = await allOn();
      holdAll();
      await learn(page);
      expect([page.notice() === 'none', page.sendingAtNotice()]).toEqual([false, 'nothing']);
      page.stop();
    });
  }

  it('is drawn after every device has stopped sending, in a meeting that is joined during a recording', async () => {
    const page = await openPage(null, true);
    holdAll();
    await page.join();
    await page.pass(2_000);
    expect([page.notice(), page.sendingAtNotice(), page.sending()]).toEqual(['unnamed', 'nothing', 'nothing']);
    page.stop();
  });
});

describe('a sender that keeps its track when the notice opens', () => {
  const keeps = {
    'takes long': () => {
      const held = Promise.withResolvers<void>();
      FakeRoom.senderReady = held.promise;
      return async () => { FakeRoom.senderReady = null; held.resolve(); await settle(); };
    },
    refuses: (page: Page) => { page.refuseToEmpty(); return settle; },
  };
  for (const how of ['takes long', 'refuses'] as const) {
    it(`sends nothing from the moment the notice opens, and sends again after Stay (${how})`, async () => {
      const page = await allOn();
      const held = holdAll();
      const ready = keeps[how](page);
      page.serverSays(REC_1);
      await page.event('rec-1', 'recording', 2, false);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['mic camera share', 'nothing', 'rec-1']);
      await ready();
      await held.goOff();
      expect([page.sending(), page.notice()]).toEqual(['nothing', 'rec-1']);
      await page.stay();
      expect([page.sending(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('a sender that the browser does not change after Stay either', () => {
  async function stayed() {
    const page = await allOn();
    const held = Promise.withResolvers<void>();
    FakeRoom.senderReady = held.promise;
    page.serverSays(REC_1);
    await page.event('rec-1', 'recording', 2, false);
    await page.pressStay();
    await page.pass(12_000);
    return { page, late: async () => { FakeRoom.senderReady = null; held.resolve(); await settle(); await page.pass(3_000); } };
  }

  it('holds no device back, and its late answer changes nothing', async () => {
    const { page, late } = await stayed();
    const now = [page.sending(), page.live(), page.notice(), page.line()];
    expect(now).toEqual(['mic camera', 'mic camera', 'none', '']);
    await late();
    expect([page.sending(), page.live(), page.notice(), page.line()]).toEqual(now);
    page.stop();
  });

  it('puts nothing on a device that is off when it answers', async () => {
    const { page, late } = await stayed();
    await page.turn('mic', false);
    await page.turn('camera', false);
    await late();
    expect([page.sending(), page.live()]).toEqual(['nothing', 'nothing']);
    page.stop();
  });
});

describe('a recording that the page first learns of when the signalling is back', () => {
  for (const end of ['goOff', 'fail'] as const) {
    it(`stops every device in that step, however long the client takes (${end})`, async () => {
      const page = await allOn();
      page.serverFails(true);
      await page.cut('resume');
      const held = holdAll();
      expect(page.sending()).toBe('mic camera share');
      await page.back({ recording: true });
      // The page itself hears of the connection only after the devices, or after a second.
      expect([page.live(), page.sending(), page.liveAtReport()]).toEqual(['mic camera share', 'nothing', null]);
      await held[end]();
      page.serverFails(false);
      page.serverSays(REC_1);
      await page.pass(6_000);
      expect([page.sending(), page.notice()]).toEqual(['nothing', 'rec-1']);
      await page.stay();
      expect([page.sending(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('a device that the client never finishes turning off', () => {
  for (const [held, other, name] of [['micOff', 'camera', 'microphone'], ['cameraOff', 'mic', 'camera']] as const) {
    it(`is named after Stay while the other one comes back (${name})`, async () => {
      const page = await allOn();
      const off = Promise.withResolvers<void>();
      FakeRoom[held] = off.promise;
      page.serverSays(REC_1);
      await page.event('rec-1', 'recording', 2, false);
      await page.pressStay();
      await page.pass(5_000);
      expect(page.notice()).toBe('none');
      expect([page.sending(), page.line()]).toEqual([other, `Your ${name} could not send again and was turned off. Turn it on to try again.`]);
      // It ends after all. Nothing goes on by itself, and a press turns the device on.
      FakeRoom[held] = null;
      off.resolve();
      await settle();
      expect(page.sending()).toBe(other);
      await page.turn(name === 'camera' ? 'camera' : 'mic', true);
      expect([page.sending(), page.line()]).toEqual(['mic camera', '']);
      page.stop();
    });
  }
});

describe('a recording that starts while only the signalling is cut', () => {
  for (const how of ['event', 'poll'] as const) {
    it(`opens the notice and turns every device off during the cut (${how})`, async () => {
      const page = await allOn();
      await page.cut('resume');
      expect([page.live(), page.notice()]).toEqual(['mic camera share', 'none']);
      await learnBy[how](page);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['nothing', 'nothing', 'rec-1']);
      await page.turn('camera', true);
      expect(page.live()).toBe('nothing');
      await page.back({ recording: true });
      expect([page.live(), page.notice(), page.rows()]).toEqual(['nothing', 'rec-1', []]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      expect(page.rows()).toEqual([`rec-1 ${page.connectionId()} stay`]);
      page.stop();
    });
  }
});

// A hidden tab does not poll (meetingPollVisibility.dom.test.tsx), so there the page has only these two to learn from.
describe('a recording that starts while the page does not poll', () => {
  for (const [how, tell, named] of [
    ['an event', (page: Page) => page.event('rec-1', 'recording', 2, false), 'rec-1'],
    ['the media room', (page: Page) => page.flag(true), 'unnamed'],
  ] as const) {
    it(`opens the notice and turns every device off, told by ${how} alone`, async () => {
      const page = await allOn();
      page.serverFails(true);
      await tell(page);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['nothing', 'nothing', named]);
      await page.pass(30_000);
      expect([page.live(), page.notice()]).toEqual(['nothing', named]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('the same recording, first with the value true and then with false', () => {
  // A new version of the server can change the value while the recording itself, and so its `updatedAt`, stays the same.
  for (const how of ['event', 'poll', 'event at the same time', 'poll at the same time'] as const) {
    const at = how.endsWith('same time') ? 2 : 3;
    const toldFalse = async (page: Page) => {
      if (how.startsWith('event')) return page.event('rec-1', 'recording', at, false);
      page.serverSays({ ...REC_1!, updatedAt: `2026-12-14T10:0${at}:00.000Z` });
      return page.poll();
    };

    it(`turns every device off and waits for Stay when the notice is open (${how})`, async () => {
      const page = await allOn();
      await page.event('rec-1', 'recording', 2, true);
      expect([page.live(), page.notice()]).toEqual(['mic camera share', 'rec-1']);
      await toldFalse(page);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
      expect(page.state().consentPrompt).toMatchObject({
        leftOutUntilStay: false, willEnableMic: true, willEnableCamera: true, screenShareStopped: true,
      });
      await page.turn('mic', true);
      expect(page.live()).toBe('nothing');
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });

    it(`leaves the devices of a person who stayed as they are, with no button to take it back (${how})`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      const withdraw = () => screen.queryByRole('button', { name: 'Withdraw consent' });
      expect(withdraw() === null).toBe(false);
      await toldFalse(page);
      expect([page.live(), page.notice(), withdraw() === null]).toEqual(['mic camera', 'none', true]);
      page.stop();
    });
  }
});

describe('an event with the value true that arrives after the value false', () => {
  for (const [at, when] of [[1, 'an earlier time'], [2, 'the same time'], [3, 'a later time']] as const) {
    it(`changes neither the notice nor the devices (${when})`, async () => {
      const page = await allOn();
      page.serverSays({ ...REC_1!, updatedAt: '2026-12-14T10:02:00.000Z' });
      await page.poll();
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
      await page.event('rec-1', 'recording', at, true);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['nothing', 'nothing', 'rec-1']);
      // Not for a moment either.
      expect([page.history('microphone'), page.history('camera')].map((tracks) => tracks.slice(1).filter((id) => id !== null))).toEqual([[], []]);
      expect(page.state().consentPrompt?.leftOutUntilStay ?? false).toBe(false);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('a Stay that the server has not stored', () => {
  const LINE = 'We could not confirm your answer. You are still in the meeting and may be recorded, but you may also be missing from the recording.';
  const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
  const unreachable = () => { throw new Error('offline'); };

  for (const [name, answer] of [['refused', refused], ['without an answer', unreachable]] as const) {
    it(`is named on the page until another try is stored (${name})`, async () => {
      const page = await openPage(REC_1, true);
      await page.join();
      page.stayAnswer(answer);
      await page.stay();
      await page.pass(6_000);
      expect([page.live(), screen.queryByRole('alert')?.textContent]).toEqual(['mic camera', LINE]);
      page.stayAnswer();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await settle();
      expect([page.live(), screen.queryByRole('alert') === null]).toEqual(['mic camera', true]);
      page.stop();
    });
  }
});
