// The next connection of a person whose withdrawal has no answer yet: the notice asks, and its answer stands.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { hasRecordingConsent, resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const unreachable = () => { throw new Error('offline'); };
const fail = (code: 'conflict' | 'recording_withdrawal_not_supported') => () => {
  throw new ApiError({ status: 409, code, message: 'refused' });
};
const NOT_WITHDRAWN = /Could not withdraw your consent\./;
const shown = (query: RegExp) => screen.queryByText(query) !== null;

const ways: [string, (page: Page) => Promise<void>][] = [
  ['leaving and joining again', async (page) => { await page.leaveRoom(); await page.join(); }],
  ['a full reconnect', async (page) => { await page.cut('restart'); await page.back({ recording: true, newConnection: true }); }],
];
const ends: [string, (() => never) | undefined][] = [
  ['stored', undefined], ['refused', fail('conflict')], ['not answered', unreachable],
  ['not supported', fail('recording_withdrawal_not_supported')],
];

/** Agreed with microphone and camera on, then a withdrawal that waits for its next try, then a new connection. */
async function onNextConnection(connectAgain: (page: Page) => Promise<void>) {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  page.withdrawalAnswer(unreachable);
  await page.withdraw();
  const first = page.connectionId();
  await connectAgain(page);
  const second = page.connectionId();
  expect(second === first).toBe(false);
  const rowsOf = (id: string) => page.rows().filter((row) => row.includes(` ${id} `)).map((row) => row.split(' ')[2]);
  return { page, first, second, rowsOf };
}

for (const [way, connectAgain] of ways) {
  describe(`after ${way} during a withdrawal`, () => {
    it('the notice asks and no Stay goes out by itself', async () => {
      const { page, second, rowsOf } = await onNextConnection(connectAgain);
      expect([page.notice(), hasRecordingConsent('rec-1'), rowsOf(second)]).toEqual(['rec-1', false, []]);
      await page.pass(20_000);
      expect([page.notice(), hasRecordingConsent('rec-1'), rowsOf(second)]).toEqual(['rec-1', false, []]);
      page.stop();
    });

    for (const [end, answer] of ends) {
      it(`a Stay is sent and stands when that withdrawal is ${end}`, async () => {
        const { page, first, second, rowsOf } = await onNextConnection(connectAgain);
        await page.stay();
        expect([rowsOf(second), page.live(), page.notice(), page.line()]).toEqual([['stay'], 'mic camera', 'none', '']);
        const [tries, timesOff] = [rowsOf(first).length, FakeRoom.timesOff];
        page.withdrawalAnswer(answer);
        await page.pass(20_000);
        expect(rowsOf(first).length).toBeGreaterThan(tries);
        expect([rowsOf(second), page.live(), page.notice(), page.line()]).toEqual([['stay'], 'mic camera', 'none', '']);
        expect([FakeRoom.timesOff - timesOff, shown(NOT_WITHDRAWN)]).toEqual([0, false]);
        page.stop();
      });

      it(`the devices stay as they are beside the notice when that withdrawal is ${end}`, async () => {
        const { page } = await onNextConnection(connectAgain);
        await page.turn('camera', true);
        await page.turn('mic', false);
        const timesOff = FakeRoom.timesOff;
        page.withdrawalAnswer(answer);
        await page.pass(20_000);
        expect([page.live(), page.notice(), FakeRoom.timesOff - timesOff]).toEqual(['camera', 'rec-1', 0]);
        page.stop();
      });
    }
  });
}
