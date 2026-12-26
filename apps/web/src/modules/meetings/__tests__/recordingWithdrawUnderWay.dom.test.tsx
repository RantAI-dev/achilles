// The devices between the press on Withdraw and the server's answer to it.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const ALL = 'mic camera share';
const DEVICES = ['mic', 'camera', 'share'] as const;
const BOTH_BACK = /Your microphone and camera are on again\./;
const BACK = 'Your microphone and camera are on again. Your screen share was stopped and will need to be started again.';
const STAY_OFF = 'Your microphone, camera and screen share stay off until your withdrawal or your Stay has reached the server.';
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const unsupported = () => { throw new ApiError({ status: 409, code: 'recording_withdrawal_not_supported', message: 'refused' }); };

/** Agreed to a recording whose value is true, with every device on. */
async function agreed(): Promise<Page> {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  expect([page.live(), page.notice()]).toEqual([ALL, 'none']);
  return page;
}

const WAITING = 'Your withdrawal is being stored. Nothing is sent until then.';

/** Pressed Withdraw; the server has not answered. The returned function lets it answer. */
async function waiting(page: Page, answer?: () => unknown) {
  const release = page.holdWithdrawal(answer);
  const before = FakeRoom.timesOff;
  await page.withdraw();
  return { release, timesOff: () => FakeRoom.timesOff - before };
}

describe('the device buttons from the press on Withdraw until the answer', () => {
  it('turn nothing on and turn no device off, and the page names only the wait', async () => {
    const page = await agreed();
    for (const device of DEVICES) await page.turn(device, false);
    const wait = await waiting(page);
    for (const device of DEVICES) await page.turn(device, true);
    expect([page.live(), wait.timesOff(), page.line()]).toEqual(['nothing', 0, '']);
    await page.pass(3_000);
    for (const device of DEVICES) await page.turn(device, true);
    expect([page.live(), page.line()]).toEqual(['nothing', WAITING]);
    page.stop();
  });

  it('leave on what is on, and the answer turns on nothing that was pressed meanwhile', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    const wait = await waiting(page);
    await page.turn('camera', true);
    expect([page.live(), wait.timesOff()]).toEqual(['mic share', 0]);
    await wait.release();
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['mic share', 'rec-1', '']);
    await page.turn('camera', true);
    expect(page.live()).toBe(ALL);
    page.stop();
  });

  it('still turn a device off, and the answer leaves it off', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.turn('mic', false);
    expect(page.live()).toBe('camera share');
    await wait.release();
    expect(page.live()).toBe('camera share');
    page.stop();
  });

  it('leave off with the answer what went off meanwhile without a press', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await act(async () => { await FakeRoom.last.localParticipant.setMicrophoneEnabled(false); });
    expect(page.live()).toBe('camera share');
    await wait.release();
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['camera share', '']);
    page.stop();
  });

  it('ask the server nothing, also when its last answer is old', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    await page.pass(11_000);
    const wait = await waiting(page);
    const asked = page.asked();
    await page.turn('camera', true);
    expect([page.live(), page.asked() - asked, page.line()]).toEqual(['mic share', 0, '']);
    await wait.release();
    page.stop();
  });

  it('work again after a Stay when the recorder cannot apply a withdrawal', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    const wait = await waiting(page, unsupported);
    await page.turn('camera', true);
    expect(page.live()).toBe('mic share');
    await wait.release();
    await page.turn('camera', true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
    await act(async () => { page.state().consentControls.stay(); });
    await settle();
    expect(page.live()).toBe('mic');
    await page.turn('camera', true);
    await page.turn('share', true);
    expect(page.live()).toBe(ALL);
    page.stop();
  });

  it('turn nothing on when the first try fails, and the line says why from then on', async () => {
    const page = await agreed();
    const wait = await waiting(page, refused);
    expect([page.live(), page.line()]).toEqual([ALL, '']);
    await wait.release();
    for (const device of DEVICES) await page.turn(device, true);
    expect([page.live(), page.line()]).toEqual(['nothing', STAY_OFF]);
    page.stop();
  });
});

describe('a cut that keeps the connection, between the press on Withdraw and the answer', () => {
  // Which of the two answers comes first: the meeting the page asks for after the cut, or the withdrawal.
  for (const first of ['the meeting', 'the withdrawal'] as const) {
    it(`brings no device back before both answers, and microphone and camera after them (${first} first)`, async () => {
      const page = await agreed();
      const wait = await waiting(page);
      const meeting = first === 'the withdrawal' ? page.holdAnswers() : async () => {};
      await page.cut('resume');
      await page.back({ recording: true });
      await page.pass(1_000);
      expect([page.live(), page.rows().length]).toEqual(['nothing', 2]);
      await wait.release();
      if (first === 'the withdrawal') {
        expect(page.live()).toBe('nothing');
        await meeting();
      }
      await page.pass(1_000);
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-1']);
      expect(page.line()).toMatch(BOTH_BACK);
      await page.turn('share', true);
      expect(page.live()).toBe(ALL);
      page.stop();
    });
  }

  it('says that the share was stopped with the answer, and not before it', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.cut('resume');
    await page.back({ recording: true });
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['nothing', WAITING]);
    await wait.release();
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['mic camera', BACK]);
    page.stop();
  });

  it('keeps a device off that the person turned off before the answer', async () => {
    const page = await agreed();
    const wait = await waiting(page);
    await page.cut('resume');
    await page.back({ recording: true });
    await page.pass(1_000);
    await page.turn('camera', true);
    await page.turn('mic', false);
    expect(page.live()).toBe('nothing');
    await wait.release();
    await page.pass(1_000);
    expect(page.live()).toBe('camera');
    page.stop();
  });

  it('keeps every device off when the withdrawal could not be sent', async () => {
    const page = await agreed();
    const wait = await waiting(page, refused);
    await page.cut('resume');
    await page.back({ recording: true });
    await page.pass(1_000);
    expect(page.live()).toBe('nothing');
    await wait.release();
    await page.pass(12_000);
    expect([page.live(), page.line()]).toEqual(['nothing', STAY_OFF]);
    page.stop();
  });
});
