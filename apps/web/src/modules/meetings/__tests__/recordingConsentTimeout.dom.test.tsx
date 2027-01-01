// What the page does when the server gives no answer to a Stay or a withdrawal.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const NOT_CONFIRMED = 'We could not confirm your answer. You are still in the meeting and may be recorded, but you may also be missing from the recording.';
const isShown = (text: string | RegExp) => screen.queryByText(text) !== null;
const tryAgain = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'Try again' });
const noAnswer = () => new Promise<never>(() => {});

async function joined(): Promise<Page> {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  return page;
}

describe('a request about consent without an answer', () => {
  it('is sent again for a Stay, and then the page says so and offers another try', async () => {
    const page = await joined();
    page.stayAnswer(noAnswer);
    await page.stay();
    await page.pass(10_000);
    expect(page.sent()).toEqual(['stay:1']);
    await page.pass(1_000);
    expect(page.sent()).toEqual(['stay:1', 'stay:1']);
    await page.pass(14_000);
    expect([page.sent(), isShown(NOT_CONFIRMED)]).toEqual([['stay:1', 'stay:1', 'stay:1'], false]);
    await page.pass(10_000);
    expect([page.live(), isShown(NOT_CONFIRMED), tryAgain()?.disabled]).toEqual(['mic camera', true, false]);
    page.stop();
  });

  it('turns the devices off for a withdrawal after ten seconds, and keeps its revision', async () => {
    const page = await joined();
    await page.stay();
    page.withdrawalAnswer(noAnswer);
    await page.withdraw();
    await page.pass(9_000);
    expect(page.live()).toBe('mic camera');
    await page.pass(1_000);
    expect([page.live(), page.sent()]).toEqual(['nothing', ['stay:1', 'withdraw:2']]);
    await page.pass(1_000);
    expect(page.sent()).toEqual(['stay:1', 'withdraw:2', 'withdraw:2']);
    await page.pass(24_000);
    expect([page.live(), isShown(/Could not withdraw your consent\./)]).toEqual(['nothing', true]);
    page.stop();
  });

  it('changes nothing when its answer comes after that', async () => {
    const page = await joined();
    await page.stay();
    let answer = () => {};
    const waits = new Promise<void>((resolve) => { answer = resolve; });
    let tries = 0;
    page.withdrawalAnswer(async (call) => {
      tries += 1;
      if (tries > 1) return noAnswer();
      await waits;
      return { ...call, revision: 40, decidedAt: '2026-12-14T10:00:00.000Z' };
    });
    await page.withdraw();
    await page.pass(35_000);
    const before = [page.live(), page.notice(), page.line()];
    answer();
    await settle();
    expect([page.live(), page.notice(), page.line()]).toEqual(before);
    expect(before.slice(0, 2)).toEqual(['nothing', 'none']);
    page.withdrawalAnswer();
    await page.withdraw();
    expect([page.sent().at(-1), page.live(), page.notice()]).toEqual(['withdraw:3', 'mic camera', 'rec-1']);
    page.stop();
  });
});
