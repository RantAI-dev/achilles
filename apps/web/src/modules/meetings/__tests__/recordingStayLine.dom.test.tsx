// What the page says about a Stay that has no stored row, by what the server has answered, and what the devices do.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { hasRecordingConsent, resetRecordingConsent } from '../state/recordingState';
import type { ConsentCall } from './recordingConsentHarness';
import {
  clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, settle, type Page,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const NOT_STORED = 'Your answer could not be stored, so you are not being recorded.';
const NOT_CONFIRMED = 'We could not confirm your answer. You are still in the meeting and may be recorded, but you may also be missing from the recording.';
const CANNOT_WITHDRAW =
  'Could not withdraw your consent. Your microphone, camera and screen share are not being sent. Leave the meeting if you no longer want to be recorded.';
const STAY = 'Stay in the recording';
const WITHDRAW = 'Withdraw consent';
const REFUSED_LINE = 'You can turn on your microphone, camera and screen share again once you stay in the recording or it has ended.';

const fail = (status: number, code: 'conflict' | 'not_found' | 'recording_withdrawal_not_supported') => () => {
  throw new ApiError({ status, code, message: 'refused' });
};
const refused = fail(409, 'conflict');
const unsupported = fail(409, 'recording_withdrawal_not_supported');
const unreachable = () => { throw new Error('offline'); };
const row = (call: ConsentCall, over: object = {}) => ({ ...call, decidedAt: '2026-12-14T10:00:00.000Z', ...over });

const stayLine = () => [NOT_STORED, NOT_CONFIRMED].filter((text) => screen.queryByText(text) !== null);
const button = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
const press = async (name: string) => { fireEvent.click(button(name)!); await settle(); };

/** Has pressed Stay, and the server answers it so. */
async function stayed(answer: (call: ConsentCall) => unknown): Promise<Page> {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  page.stayAnswer(answer);
  await page.stay();
  await page.pass(6_000);
  return page;
}

/** Holds back the server's answer to the next Stay. */
function heldStay(page: Page) {
  let answer = () => {};
  const waits = new Promise<void>((resolve) => { answer = resolve; });
  page.stayAnswer(async (call) => { await waits; return row(call); });
  return async () => { answer(); await settle(); };
}

describe('a Stay without a stored row', () => {
  for (const [name, answer] of [['404', fail(404, 'not_found')], ['409', refused]] as const) {
    it(`is not stored when the server refuses it (${name})`, async () => {
      const page = await stayed(answer);
      expect([page.live(), stayLine()]).toEqual(['mic camera', [NOT_STORED]]);
      page.stop();
    });
  }

  for (const [name, answer] of [['404', fail(404, 'not_found')], ['409', refused]] as const) {
    it(`is sent once when the server refuses it (${name}), also after the waits and a reconnect`, async () => {
      const page = await stayed(answer);
      expect(page.sent()).toEqual(['stay:1']);
      await page.pass(30_000);
      expect(page.sent()).toEqual(['stay:1']);
      const connection = page.connectionId();
      await page.cut('resume');
      await page.back({ recording: true });
      await page.pass(30_000);
      expect([page.sent(), page.connectionId() === connection, stayLine()]).toEqual([['stay:1'], true, [NOT_STORED]]);
      page.stop();
    });
  }

  it('is not stored when the server keeps answering with a withdrawal', async () => {
    const page = await stayed((call) => row(call, { decision: 'withdraw', revision: call.revision + 1 }));
    expect(page.sent()).toHaveLength(4);
    expect([page.live(), stayLine()]).toEqual(['mic camera', [NOT_STORED]]);
    page.stop();
  });

  it('may be stored when no answer came', async () => {
    const page = await stayed(unreachable);
    expect(page.sent()).toHaveLength(3);
    expect([page.live(), stayLine(), button('Try again')?.disabled]).toEqual(['mic camera', [NOT_CONFIRMED], false]);
    page.stop();
  });

  it('may be stored when a later try is refused', async () => {
    let tries = 0;
    const page = await stayed(() => { tries += 1; return tries === 1 ? unreachable() : refused(); });
    expect(page.sent()).toHaveLength(2);
    expect([page.live(), stayLine()]).toEqual(['mic camera', [NOT_CONFIRMED]]);
    page.stop();
  });

  for (const [name, answer] of [['refused', refused], ['without an answer', unreachable]] as const) {
    it(`may be stored while it is sent again by a press (first ${name})`, async () => {
      const page = await stayed(answer);
      const arrives = heldStay(page);
      await press('Try again');
      expect([page.live(), stayLine()]).toEqual(['mic camera', [NOT_CONFIRMED]]);
      await arrives();
      expect([page.live(), stayLine()]).toEqual(['mic camera', []]);
      page.stop();
    });
  }

  it('may be stored while it is sent again after a cut', async () => {
    const page = await stayed(unreachable);
    const arrives = heldStay(page);
    await page.cut('resume');
    await page.back({ recording: true });
    expect(page.sent()).toHaveLength(4);
    expect([page.live(), stayLine()]).toEqual(['mic camera', [NOT_CONFIRMED]]);
    await arrives();
    expect(stayLine()).toEqual([]);
    page.stop();
  });

  it('leaves the person out after a withdrawal that the recorder cannot apply', async () => {
    const page = await stayed(unreachable);
    page.withdrawalAnswer(unsupported);
    await press(WITHDRAW);
    expect([page.live(), stayLine()]).toEqual(['nothing', [NOT_STORED]]);
    page.stop();
  });

  it('leaves the person out while the devices are held for a withdrawal', async () => {
    const page = await stayed(row);
    page.withdrawalAnswer(refused);
    await press(WITHDRAW);
    page.stayAnswer(unreachable);
    await press(STAY);
    expect([page.live(), stayLine()]).toEqual(['nothing', []]);
    await page.pass(6_000);
    for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
    expect([page.live(), stayLine()]).toEqual(['nothing', [NOT_STORED]]);
    heldStay(page);
    await press(STAY);
    expect([page.live(), stayLine()]).toEqual(['nothing', []]);
    page.stop();
  });
});

it('a Stay that fails says so in the held state also when the value of the recording has changed', async () => {
  const page = await stayed(row);
  page.withdrawalAnswer(refused);
  await press(WITHDRAW);
  await page.event('rec-1', 'recording', 9, false);
  page.stayAnswer(refused);
  await press(STAY);
  expect([page.live(), stayLine(), button(STAY)?.disabled]).toEqual(['nothing', [NOT_STORED], false]);
  page.stop();
});

describe('a withdrawal that the recorder cannot apply', () => {
  it('turns the devices off and is not offered again', async () => {
    const page = await stayed(row);
    page.withdrawalAnswer(unsupported);
    await press(WITHDRAW);
    expect([page.live(), page.line(), page.notice()]).toEqual(['nothing', REFUSED_LINE, 'none']);
    expect([screen.queryByText(CANNOT_WITHDRAW) === null, button(WITHDRAW) === null, button(STAY) === null]).toEqual([false, true, false]);
    page.stop();
  });

  for (const [name, first] of [['no answer', unreachable], ['a refusal', refused]] as const) {
    it(`leaves the devices off after ${name}, until a new Stay is stored`, async () => {
      const page = await stayed(row);
      let tries = 0;
      page.withdrawalAnswer(() => { tries += 1; return tries === 1 ? first() : unsupported(); });
      await press(WITHDRAW);
      expect(page.live()).toBe('nothing');
      if (first === refused) await press(WITHDRAW);
      else await page.pass(1_000);
      expect([page.live(), page.line(), page.announced()]).toEqual(['nothing', REFUSED_LINE, REFUSED_LINE]);
      expect([page.notice(), hasRecordingConsent('rec-1'), button(WITHDRAW) === null, button(STAY) === null]).toEqual(['none', true, true, false]);
      expect(screen.queryByText(CANNOT_WITHDRAW) === null).toBe(false);
      expect(page.sent().filter((sent) => sent.startsWith('stay'))).toEqual(['stay:1']);
      await press(STAY);
      expect([page.live(), button(STAY) === null, button(WITHDRAW) === null]).toEqual(['mic camera', true, false]);
      await page.turn('share', true);
      expect(page.live()).toBe('mic camera share');
      page.stop();
    });
  }

  it('says that a Stay before it was not stored', async () => {
    const page = await stayed(unreachable);
    let tries = 0;
    page.withdrawalAnswer(() => { tries += 1; return tries === 1 ? unreachable() : unsupported(); });
    await press(WITHDRAW);
    await page.pass(1_000);
    expect([page.live(), stayLine()]).toEqual(['nothing', [NOT_STORED]]);
    page.stop();
  });
});
