// The page can hold a second media session, as the call dock does. What the page knows about consent belongs to one
// visit of one meeting, so the second session neither reads nor changes it.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import {
  beginHostRecordingStart, completeHostRecordingStart, hasRecordingConsent, isHostRecordingStartPending, resetRecordingConsent,
} from '../state/recordingState';
import { MEETING_ID, OTHER_ID } from './recordingConsentHarness';
import {
  clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const KINDS = ['call', 'instant'] as const;
const kindName = { call: 'a call', instant: 'another meeting' };
const STAY_OFF = /stay off until your withdrawal or your Stay has reached the server/;
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };

/** Runs `check` after each step of the second session, which starts before or after the meeting is joined. */
async function besideEveryStep(
  kind: (typeof KINDS)[number], first: 'other' | 'meeting', says: ServerSays,
  inMeeting: (page: Page) => Promise<void>, check: (page: Page) => Promise<void>
) {
  const page = await openPage(says, true);
  const { h } = page;
  if (first === 'other') {
    await h.showOther(kind);
    await h.joinOther();
    expect(h.other()!.phase).toBe('connected');
  }
  await page.join();
  await inMeeting(page);
  await check(page);
  if (first === 'meeting') {
    await h.showOther(kind);
    await check(page);
    await h.joinOther();
    expect(h.other()!.phase).toBe('connected');
    await check(page);
  }
  await h.leaveOther();
  expect(h.other()!.phase).toBe('idle');
  await check(page);
  await h.joinOther();
  await check(page);
  await h.showOther(null);
  await check(page);
  page.stop();
}

for (const kind of KINDS) {
  for (const first of ['other', 'meeting'] as const) {
    const order = `${kindName[kind]} that starts ${first === 'other' ? 'first' : 'later'}`;

    describe(`beside ${order}`, () => {
      it('the devices stay held after a withdrawal that could not be sent', async () => {
        await besideEveryStep(kind, first, enforced(REC_1), async (page) => {
          await page.stay();
          page.withdrawalAnswer(refused);
          await page.withdraw();
        }, async (page) => {
          for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
          expect([page.live(), page.notice(), hasRecordingConsent('rec-1')]).toEqual(['nothing', 'none', true]);
          expect(page.line()).toMatch(STAY_OFF);
          expect(screen.queryByRole('button', { name: 'Stay in the recording' }) === null).toBe(false);
        });
      });

      for (const [name, says] of [['true', enforced(REC_1)], ['false', REC_1]] as const) {
        it(`a Stay holds for the whole visit (value ${name})`, async () => {
          await besideEveryStep(kind, first, says, async (page) => { await page.stay(); }, async (page) => {
            await page.pass(1_000);
            expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', '']);
            expect(page.sent()).toEqual(['stay:1']);
          });
        });
      }

      it('the notice that waits for an answer stays as it is', async () => {
        await besideEveryStep(kind, first, enforced(REC_1), async () => {}, async (page) => {
          expect([page.live(), page.notice(), page.sent()]).toEqual(['mic camera', 'rec-1', []]);
        });
      });
    });
  }

  it(`a Stay that is sent again goes on while ${kindName[kind]} comes and goes`, async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    page.stayAnswer(() => { throw new Error('offline'); });
    await page.stay();
    await page.h.showOther(kind);
    await page.h.joinOther();
    await page.pass(1_000);
    await page.h.showOther(null);
    await page.pass(4_000);
    expect(page.sent()).toEqual(['stay:1', 'stay:1', 'stay:1']);
    page.stop();
  });

  it(`the start of a recording by the host counts although ${kindName[kind]} is joined meanwhile`, async () => {
    const page = await openPage(null, false);
    await page.join();
    const start = beginHostRecordingStart(MEETING_ID);
    await page.h.showOther(kind);
    await page.h.joinOther();
    await page.h.leaveOther();
    expect(isHostRecordingStartPending(MEETING_ID)).toBe(true);
    completeHostRecordingStart(MEETING_ID, 'rec-1', start);
    await page.event('rec-1', 'recording', 2, false);
    expect([page.live(), page.notice(), hasRecordingConsent('rec-1')]).toEqual(['mic camera', 'none', true]);
    page.stop();
  });
}

it('leaving the meeting forgets its own Stay and nothing of the other session', async () => {
  const page = await openPage(REC_1, true);
  await page.h.showOther('instant');
  await page.h.joinOther();
  const start = beginHostRecordingStart(OTHER_ID);
  completeHostRecordingStart(OTHER_ID, 'rec-other', start);
  await page.join();
  await page.stay();
  expect([hasRecordingConsent('rec-1'), hasRecordingConsent('rec-other')]).toEqual([true, true]);
  await page.leaveRoom();
  expect([hasRecordingConsent('rec-1'), hasRecordingConsent('rec-other')]).toEqual([false, true]);
  await page.h.leaveOther();
  expect(hasRecordingConsent('rec-other')).toBe(false);
  page.stop();
});
