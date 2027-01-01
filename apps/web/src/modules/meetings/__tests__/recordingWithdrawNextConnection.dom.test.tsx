// The next connection of a person whose withdrawal has no answer yet: the notice asks, and its answer stands.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { getConnectionConsent, resetRecordingConsentSend } from '../state/recordingConsentSend';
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
const isUnderWay = (connectionId: string) => getConnectionConsent('rec-1', connectionId).isWithdrawing;
const NOT_WITHDRAWN = /Could not withdraw your consent\./;
const shown = (query: RegExp) => screen.queryByText(query) !== null;

/** Whoever comes back is asked before the connection, so the new one is there after that Stay. */
const rejoin = async (page: Page) => { await page.leaveRoom(); await page.join(); };
const restart = async (page: Page) => { await page.cut('restart'); await page.back({ recording: true, newConnection: true }); };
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

describe('after a full reconnect during a withdrawal', () => {
  it('the notice asks and no Stay goes out by itself', async () => {
    const { page, second, rowsOf } = await onNextConnection(restart);
    expect([page.notice(), hasRecordingConsent('rec-1'), rowsOf(second)]).toEqual(['rec-1', false, []]);
    await page.pass(20_000);
    expect([page.notice(), hasRecordingConsent('rec-1'), rowsOf(second)]).toEqual(['rec-1', false, []]);
    page.stop();
  });

  for (const [name, isFirstTry] of [['the first try', true], ['a try after it', false]] as const) {
    it(`the text of the open notice stays as it is when ${name} is stored`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      const release = isFirstTry ? page.holdWithdrawal() : () => page.withdrawalAnswer();
      if (!isFirstTry) page.withdrawalAnswer(unreachable);
      await page.withdraw();
      const first = page.connectionId();
      await restart(page);
      const rowsOf = () => page.rows().filter((row) => row === `rec-1 ${first} withdraw`);
      const seen = () => [page.notice(), page.state().consentControls.afterWithdrawal, page.live(), page.line()];
      const [before, tries] = [seen(), rowsOf().length];
      expect(before.slice(0, 2)).toEqual(['rec-1', false]);
      expect(isUnderWay(first)).toBe(true);
      await release();
      await page.pass(isFirstTry ? 0 : 4_000);
      expect(isUnderWay(first)).toBe(false);
      expect(rowsOf().length - tries).toBe(isFirstTry ? 0 : 1);
      expect(seen()).toEqual(before);
      page.stop();
    });
  }

  for (const [end, answer] of ends) {
    it(`a Stay is sent and stands when that withdrawal is ${end}`, async () => {
      const { page, first, second, rowsOf } = await onNextConnection(restart);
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
      const { page } = await onNextConnection(restart);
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

describe('after leaving and joining again during a withdrawal', () => {
  for (const [name, isFirstTry] of [['the first try', true], ['a try after it', false]] as const) {
    it(`the notice asks before the connection, with no Stay by itself, and names the withdrawal once ${name} is stored`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      const release = isFirstTry ? page.holdWithdrawal() : () => page.withdrawalAnswer();
      if (!isFirstTry) page.withdrawalAnswer(unreachable);
      await page.withdraw();
      const [first, connects] = [page.connectionId(), page.connects()];
      await rejoin(page);
      const seen = () => [
        page.notice(), page.state().phase, page.state().consentControls.afterWithdrawal, hasRecordingConsent('rec-1'),
        page.connects() - connects, page.rows().filter((row) => row.endsWith(' stay')).length,
      ];
      expect(seen()).toEqual(['rec-1', 'consent', false, false, 0, 1]);
      expect(isUnderWay(first)).toBe(true);
      await release();
      await page.pass(isFirstTry ? 0 : 4_000);
      expect(isUnderWay(first)).toBe(false);
      expect(seen()).toEqual(['rec-1', 'consent', true, false, 0, 1]);
      page.stop();
    });
  }

  for (const [end, answer] of ends) {
    it(`a Stay is sent and stands when that withdrawal is ${end}`, async () => {
      const { page, first, second, rowsOf } = await onNextConnection(async (again) => { await rejoin(again); await again.stay(); });
      const seen = () => [rowsOf(second), page.live(), page.notice(), page.line()];
      expect(seen()).toEqual([['stay'], 'mic camera', 'none', '']);
      const [tries, timesOff] = [rowsOf(first).length, FakeRoom.timesOff];
      page.withdrawalAnswer(answer);
      await page.pass(20_000);
      expect(rowsOf(first).length).toBeGreaterThan(tries);
      expect(seen()).toEqual([['stay'], 'mic camera', 'none', '']);
      expect([FakeRoom.timesOff - timesOff, shown(NOT_WITHDRAWN)]).toEqual([0, false]);
      page.stop();
    });
  }
});

it('a withdrawal that is stored while the person is away is named by the notice they get when they join again', async () => {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  const release = page.holdWithdrawal();
  await page.withdraw();
  await page.leaveRoom();
  await release();
  await page.pass(0);
  await page.join();
  expect([page.notice(), page.state().consentControls.afterWithdrawal]).toEqual(['rec-1', true]);
  page.stop();
});

describe('a withdrawal that no try of the usual ones could store, on a connection that a full reconnect has replaced', () => {
  const LONG = 70_000;

  /** The devices, the notice, the line and what the new connection sent are the same afterwards. */
  async function changesNothing(page: Page, second: string, rowsOf: (id: string) => unknown, work: () => Promise<void>) {
    const seen = () => [page.live(), page.notice(), page.line(), rowsOf(second), FakeRoom.timesOff, page.state().consentControls.afterWithdrawal, shown(NOT_WITHDRAWN)];
    const before = seen();
    await work();
    expect(seen()).toEqual(before);
  }

  for (const stays of [false, true]) {
    it(`is stored once the server answers again, ${stays ? 'after a Stay on the new one' : 'with the notice open'}`, async () => {
      const { page, first, second, rowsOf } = await onNextConnection(restart);
      if (stays) await page.stay();
      await changesNothing(page, second, rowsOf, async () => {
        await page.pass(LONG);
        page.withdrawalAnswer();
        const tries = rowsOf(first).length;
        await page.pass(31_000);
        expect(rowsOf(first).slice(tries)).toEqual(['withdraw']);
        await page.pass(LONG);
        expect(rowsOf(first).length - tries).toBe(1);
      });
      page.stop();
    });
  }

  it('waits longer from one try to the next, and at most 30 s', async () => {
    const { page, first, rowsOf } = await onNextConnection(restart);
    const at: number[] = [];
    for (let second = 0; second < 130; second += 1) {
      const before = rowsOf(first).length;
      await page.pass(1_000);
      if (rowsOf(first).length > before) at.push(second);
    }
    const waits = at.slice(1).map((time, index) => time - at[index]!);
    expect(waits).toEqual(waits.toSorted((a, b) => a - b));
    expect([waits.at(-1), waits.at(-2)]).toEqual([30, 30]);
    page.stop();
  });

  it('starts again when its tries had ended before the reconnect', async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    await page.stay();
    page.withdrawalAnswer(unreachable);
    await page.withdraw();
    await page.pass(20_000);
    const first = page.connectionId();
    const rows = () => page.rows().filter((row) => row === `rec-1 ${first} withdraw`).length;
    const tries = rows();
    expect(shown(NOT_WITHDRAWN)).toBe(true);
    await restart(page);
    await page.pass(LONG);
    expect(rows()).toBeGreaterThan(tries + 3);
    page.withdrawalAnswer();
    const before = rows();
    await page.pass(2 * LONG);
    expect([rows() - before, page.notice(), page.state().consentControls.afterWithdrawal]).toEqual([1, 'rec-1', false]);
    page.stop();
  });

  const lasts: [string, (page: Page) => Promise<void>][] = [
    ['the recording has ended', async (page) => { page.serverSays(null); await page.event('rec-1', 'processing', 30, true); }],
    ['a poll names no recording', async (page) => { page.serverSays(null); await page.flag(false); await page.poll(); }],
    ['the person has left the meeting', (page) => page.leaveRoom()],
    ['the person has left and joined again', async (page) => { await page.leaveRoom(); await page.join(); }],
    ['the server has turned it down', async (page) => { page.withdrawalAnswer(fail('conflict')); await page.pass(31_000); }],
  ];
  for (const [name, happens] of lasts) {
    it(`is not sent again once ${name}`, async () => {
      const { page, first, rowsOf } = await onNextConnection(restart);
      await page.pass(LONG);
      await happens(page);
      const tries = rowsOf(first).length;
      await page.pass(2 * LONG);
      expect(rowsOf(first).length).toBe(tries);
      page.stop();
    });
  }

  it('goes on when the server names that recording again', async () => {
    const { page, first, rowsOf } = await onNextConnection(restart);
    await page.pass(LONG);
    page.serverSays(null);
    await page.flag(false);
    await page.poll();
    page.serverSays(enforced(REC_1));
    await page.poll();
    const tries = rowsOf(first).length;
    await page.pass(LONG);
    expect(rowsOf(first).length).toBeGreaterThan(tries);
    page.stop();
  });
});
