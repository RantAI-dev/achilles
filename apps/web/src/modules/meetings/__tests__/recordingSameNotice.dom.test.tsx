// Every recording shows the same notice, and the devices stay off until the person goes on: during a cut of the
// signalling, in a hidden tab, when the value of a running recording changes, and when the answer cannot be stored.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, settle, type Page,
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

describe('a recording that starts while the tab is hidden', () => {
  const show = (value: 'hidden' | 'visible') => act(async () => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: value === 'hidden' });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  afterEach(() => {
    delete (document as unknown as Record<string, unknown>).hidden;
    delete (document as unknown as Record<string, unknown>).visibilityState;
  });

  for (const [how, tell, named] of [
    ['an event', (page: Page) => page.event('rec-1', 'recording', 2, false), 'rec-1'],
    ['the media room', (page: Page) => page.flag(true), 'unnamed'],
  ] as const) {
    it(`opens the notice and turns every device off without a poll, told by ${how}`, async () => {
      const page = await allOn();
      await show('hidden');
      page.serverSays(REC_1);
      await tell(page);
      expect([page.live(), page.sending(), page.notice()]).toEqual(['nothing', 'nothing', named]);
      await show('visible');
      await settle();
      expect([page.live(), page.notice()]).toEqual(['nothing', named]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('the same recording, first with the value true and then with false', () => {
  for (const how of ['event', 'poll'] as const) {
    const toldFalse = async (page: Page) => {
      if (how === 'event') return page.event('rec-1', 'recording', 3, false);
      page.serverSays({ ...REC_1!, updatedAt: '2026-12-14T10:03:00.000Z' });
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

describe('a Stay that the server has not stored', () => {
  const LINE = 'We could not confirm that your answer was stored. You may be in the recording.';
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
