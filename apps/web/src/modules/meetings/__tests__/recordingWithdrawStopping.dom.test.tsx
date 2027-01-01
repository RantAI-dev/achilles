// The consent controls and the devices while the recording is stopping: a withdrawal is still taken, a Stay is not.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall, makeActiveRec, type ConsentCall } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const STAY = 'Stay in the recording';
const WITHDRAW = 'Withdraw consent';
const RETRY = 'Try again';
const NOT_WITHDRAWN = /Could not withdraw your consent\./;
const NOT_STORED = 'Your answer could not be stored, so you are not being recorded.';
const SHARE_STOPPED = 'Your screen share was stopped and will need to be started again.';
const UNTIL_ANSWER = 'Your microphone, camera and screen share stay off until your withdrawal or your Stay has reached the server.';
const UNTIL_END =
  'Your microphone, camera and screen share stay off until your withdrawal has reached the server or the recording has ended.';

const REFUSED_LINE = {
  recording: 'You can turn on your microphone, camera and screen share again once you stay in the recording or it has ended.',
  stopping: 'Your microphone, camera and screen share stay off until the recording has ended.',
};

const fail = (code: 'conflict' | 'recording_withdrawal_not_supported') => () => {
  throw new ApiError({ status: 409, code, message: 'refused' });
};
const refused = fail('conflict');
const unreachable = () => { throw new Error('offline'); };

const shown = (query: string | RegExp) => screen.queryByText(query) !== null;
const button = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
const offered = () => [STAY, WITHDRAW, RETRY].filter((name) => button(name)?.disabled === false);
const press = async (name: string) => { fireEvent.click(button(name)!); await settle(); };

async function agreed(isConsentEnforced = true): Promise<Page> {
  const page = await openPage(isConsentEnforced ? enforced(REC_1) : REC_1, true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  expect([page.live(), page.notice()]).toEqual(['mic camera share', 'none']);
  return page;
}

async function becomes(page: Page, status: 'recording' | 'stopping', isConsentEnforced = true) {
  page.serverSays({ ...makeActiveRec('rec-1', status, '2026-12-14T10:09:00.000Z'), isConsentEnforced, isOptIn: isConsentEnforced });
  await page.event('rec-1', status, 9, isConsentEnforced);
  await page.poll();
}

/** A withdrawal that was not stored, and then the host stops the recording. */
async function withdrawalOpenAtStop(): Promise<Page> {
  const page = await agreed();
  page.withdrawalAnswer(refused);
  await press(WITHDRAW);
  expect([page.live(), offered(), page.line()]).toEqual(['nothing', [STAY, WITHDRAW], UNTIL_ANSWER]);
  await becomes(page, 'stopping');
  return page;
}

for (const status of ['recording', 'stopping'] as const) {
  describe(`Withdraw while the recording is ${status}`, () => {
    it('is offered to a person who agreed', async () => {
      const page = await agreed();
      await becomes(page, status);
      expect(offered()).toEqual([WITHDRAW]);
      page.stop();
    });

    it('is not offered when the recorder does not enforce consent', async () => {
      const page = await agreed(false);
      await becomes(page, status, false);
      expect(offered()).toEqual([]);
      page.stop();
    });

    it('is not offered while the notice waits for an answer', async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await becomes(page, status);
      expect([page.notice(), offered()]).toEqual(['rec-1', []]);
      page.stop();
    });

    it('is not offered while the connection is cut, and is offered again after it', async () => {
      const page = await agreed();
      await becomes(page, status);
      await page.cut('resume');
      expect(offered()).toEqual([]);
      await page.back({ recording: true });
      expect(offered()).toEqual([WITHDRAW]);
      page.stop();
    });

    it('is not offered once the recorder has said that it cannot apply one', async () => {
      const page = await agreed();
      await becomes(page, status);
      page.withdrawalAnswer(fail('recording_withdrawal_not_supported'));
      await press(WITHDRAW);
      expect([page.live(), offered(), shown(NOT_WITHDRAWN)]).toEqual(['nothing', status === 'stopping' ? [] : [STAY], true]);
      expect(page.line()).toBe(REFUSED_LINE[status]);
      page.stop();
    });
  });
}

describe('Stay while the recording is stopping', () => {
  it('is not sent for a new connection', async () => {
    const page = await agreed();
    await becomes(page, 'stopping');
    await page.cut('restart');
    await page.back({ recording: true, newConnection: true });
    await page.pass(6_000);
    expect([page.sent(), page.notice(), offered()]).toEqual([['stay:1'], 'none', [WITHDRAW]]);
    page.stop();
  });

  it('is not offered again after a Stay that was not stored', async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    page.stayAnswer(refused);
    await page.stay();
    expect([offered(), shown(NOT_STORED)]).toEqual([[WITHDRAW, RETRY], true]);
    await becomes(page, 'stopping');
    expect([offered(), shown(NOT_STORED)]).toEqual([[WITHDRAW], false]);
    await act(async () => { page.state().consentControls.retryStay(); });
    await page.pass(6_000);
    expect(page.sent()).toEqual(['stay:1']);
    page.stop();
  });

  it('is not sent again by a delivery that waits for its next try', async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    page.stayAnswer(unreachable);
    await page.stay();
    await becomes(page, 'stopping');
    await page.pass(20_000);
    expect([page.sent(), offered()]).toEqual([['stay:1'], [WITHDRAW]]);
    page.stop();
  });

  it('is not sent again above a newer row that the server has', async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    let answer = () => {};
    const waits = new Promise<void>((resolve) => { answer = resolve; });
    page.stayAnswer(async (call: ConsentCall) => {
      await waits;
      return { ...call, decision: 'withdraw', revision: 5, decidedAt: '2026-12-14T10:00:00.000Z' };
    });
    await page.stay();
    await becomes(page, 'stopping');
    answer();
    await settle();
    expect(page.sent()).toEqual(['stay:1']);
    page.stop();
  });

  it('is neither offered nor sent after a withdrawal that was not stored', async () => {
    const page = await withdrawalOpenAtStop();
    expect(offered()).toEqual([WITHDRAW]);
    await act(async () => { page.state().consentControls.stay(); });
    await page.pass(6_000);
    expect([page.sent(), page.live()]).toEqual([['stay:1', 'withdraw:2'], 'nothing']);
    page.stop();
  });
});

describe('a withdrawal that was not stored before the recording is stopping', () => {
  it('can be sent again with the next revision while the devices stay off', async () => {
    const page = await withdrawalOpenAtStop();
    const row = `rec-1 ${page.connectionId()} withdraw`;
    for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
    expect([page.live(), offered()]).toEqual(['nothing', [WITHDRAW]]);
    await press(WITHDRAW);
    expect([page.sent(), page.rows().slice(1)]).toEqual([['stay:1', 'withdraw:2', 'withdraw:3'], [row, row]]);
    expect([page.live(), offered(), shown(NOT_WITHDRAWN)]).toEqual(['nothing', [WITHDRAW], true]);
    page.stop();
  });

  it('is named by a line that says when the devices can come back', async () => {
    const page = await withdrawalOpenAtStop();
    expect([page.line(), page.announced()]).toEqual([UNTIL_END, UNTIL_END]);
    page.withdrawalAnswer(unreachable);
    await press(WITHDRAW);
    expect([page.line(), page.live()]).toEqual([UNTIL_END, 'nothing']);
    page.stop();
  });

  it('gives the devices back when the recording ends, and leaves nothing to answer', async () => {
    const page = await withdrawalOpenAtStop();
    page.serverSays(null);
    await page.event('rec-1', 'processing', 30, true);
    await page.flag(false);
    await page.poll();
    expect([page.live(), page.notice(), offered(), shown(NOT_WITHDRAWN)]).toEqual(['mic camera', 'none', [], false]);
    expect(page.line()).toBe(`Your microphone and camera are on again. ${SHARE_STOPPED}`);
    page.stop();
  });
});

for (const status of ['recording', 'stopping'] as const) {
  it(`a withdrawal stored at the second try while the recording is ${status} gives the devices back beside the notice`, async () => {
    const page = await agreed();
    page.withdrawalAnswer(refused);
    await press(WITHDRAW);
    await becomes(page, status);
    page.withdrawalAnswer();
    await press(WITHDRAW);
    expect([page.live(), page.notice(), shown(NOT_WITHDRAWN)]).toEqual(['mic camera', 'rec-1', false]);
    expect(page.state().consentPrompt?.leftOutUntilStay).toBe(true);
    expect(page.line()).toBe(`Your microphone and camera are on again. ${SHARE_STOPPED}`);
    page.stop();
  });
}
