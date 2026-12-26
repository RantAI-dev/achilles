// What a withdrawal does with the devices, by the server's answer to it.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall } from './recordingConsentHarness';
import {
  clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, settle, type Page,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const BOTH_BACK = /Your microphone and camera are on again\./;
const SHARE_STOPPED = /screen share was stopped/;
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const unreachable = () => { throw new Error('offline'); };

const STAY = 'Stay in the recording';
const WITHDRAW = 'Withdraw consent';
const NOT_WITHDRAWN = /Could not withdraw your consent\./;
const NOT_STORED = 'Your answer could not be stored, so you are not being recorded.';
const shown = (query: string | RegExp) => screen.queryByText(query) !== null;
const button = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
const press = async (name: string) => { fireEvent.click(button(name)!); await settle(); };
const canPress = (name: string) => button(name)?.disabled === false && button(name)?.getAttribute('aria-disabled') !== 'true';
const STAY_OFF = 'Your microphone, camera and screen share stay off until your withdrawal or your Stay has reached the server.';

/** Agreed to a recording whose value is true, with every device on. */
async function agreed(): Promise<Page> {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  expect([page.live(), page.notice()]).toEqual(['mic camera share', 'none']);
  return page;
}

async function notSent(page: Page) {
  page.withdrawalAnswer(refused);
  await page.withdraw();
  expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
}

/** A new connection asks the question again after a withdrawal that was not stored. */
async function askedAgain(page: Page) {
  await page.cut('restart');
  await page.back({ recording: true, newConnection: true });
  expect(page.notice()).toBe('rec-1');
}

describe('a withdrawal that the server answers', () => {
  it('leaves the devices as they are', async () => {
    const page = await agreed();
    await page.withdraw();
    expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera share', 'rec-1', '']);
    page.stop();
  });
});

describe('a withdrawal that could not be sent', () => {
  it('turns the devices off until the person presses Stay', async () => {
    const page = await agreed();
    await notSent(page);
    await page.pass(20_000);
    await page.poll();
    expect(page.live()).toBe('nothing');
    await askedAgain(page);
    await page.pass(3_000);
    expect(page.live()).toBe('nothing');
    page.stop();
  });

  it('gives microphone and camera back with Stay as they were', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    await notSent(page);
    await askedAgain(page);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic', 'none']);
    page.stop();
  });

  it('gives them back by itself when a second withdrawal is answered', async () => {
    const page = await agreed();
    await notSent(page);
    page.withdrawalAnswer();
    await page.withdraw();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-1']);
    expect(page.line()).toMatch(BOTH_BACK);
    expect(page.line()).toMatch(SHARE_STOPPED);
    expect(page.announced()).toBe(page.line());
    page.stop();
  });

  it('gives them back by itself when a repeated request is answered', async () => {
    const page = await agreed();
    page.withdrawalAnswer(unreachable);
    await page.withdraw();
    expect(page.live()).toBe('nothing');
    page.withdrawalAnswer();
    await page.pass(1_000);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-1']);
    expect(page.line()).toMatch(BOTH_BACK);
    page.stop();
  });

  it('keeps a device off that the person switched off in the meantime', async () => {
    const page = await agreed();
    await notSent(page);
    await page.turn('camera', true);
    await page.turn('camera', false);
    page.withdrawalAnswer();
    await page.withdraw();
    expect([page.live(), page.notice()]).toEqual(['mic', 'rec-1']);
    expect(page.line()).toMatch(/Your microphone is on again\./);
    page.stop();
  });

  it('gives nothing back while the recording that runs now waits for Stay', async () => {
    const page = await agreed();
    await notSent(page);
    await page.event('rec-2', 'recording', 20, false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('staying after a withdrawal that could not be sent', () => {
  it('is offered only then', async () => {
    const page = await agreed();
    expect(button(STAY) === null).toBe(true);
    await notSent(page);
    expect([canPress(STAY), canPress(WITHDRAW)]).toEqual([true, true]);
    page.withdrawalAnswer();
    await press(WITHDRAW);
    expect([page.notice(), button(STAY) === null]).toEqual(['rec-1', true]);
    page.stop();
  });

  it('is offered also when the recorder cannot apply a withdrawal', async () => {
    const page = await agreed();
    page.withdrawalAnswer(() => {
      throw new ApiError({ status: 409, code: 'recording_withdrawal_not_supported', message: 'refused' });
    });
    await press(WITHDRAW);
    expect([page.live(), shown(NOT_WITHDRAWN), canPress(STAY), button(WITHDRAW) === null]).toEqual(['nothing', true, true, true]);
    page.stop();
  });

  it('gives microphone and camera back once the server has stored it', async () => {
    const page = await agreed();
    await notSent(page);
    let store = () => {};
    const stored = new Promise<void>((resolve) => { store = resolve; });
    page.stayAnswer(async (call) => { await stored; return { ...call, decidedAt: '2026-12-14T10:00:00.000Z' }; });
    await press(STAY);
    expect([page.live(), canPress(STAY)]).toEqual(['nothing', false]);
    store();
    await settle();
    expect(page.sent()).toEqual(['stay:1', 'withdraw:2', 'stay:3']);
    expect([page.live(), page.notice(), page.line()]).toEqual([
      'mic camera', 'none', 'Your screen share was stopped and will need to be started again.',
    ]);
    expect([shown(NOT_WITHDRAWN), button(STAY) === null, canPress(WITHDRAW)]).toEqual([false, true, true]);
    page.withdrawalAnswer();
    await press(WITHDRAW);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-1']);
    expect(page.sent().at(-1)).toBe('withdraw:4');
    page.stop();
  });

  it('gives back only what the person had on', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    await notSent(page);
    await press(STAY);
    expect(page.live()).toBe('mic');
    page.stop();
  });

  it('goes above a newer row that the server has', async () => {
    const page = await agreed();
    await notSent(page);
    page.stayAnswer((call) => ({
      ...call, decidedAt: '2026-12-14T10:00:00.000Z', ...(call.revision < 9 ? { decision: 'withdraw', revision: 8 } : {}),
    }));
    await press(STAY);
    expect(page.sent()).toEqual(['stay:1', 'withdraw:2', 'stay:3', 'stay:9']);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });

  for (const [name, answer] of [['refuses it', refused], ['cannot be reached', unreachable]] as const) {
    it(`keeps the devices off when the server ${name}, and offers both answers again`, async () => {
      const page = await agreed();
      await notSent(page);
      page.stayAnswer(answer);
      await press(STAY);
      await page.pass(6_000);
      expect([page.live(), shown(NOT_STORED)]).toEqual(['nothing', true]);
      expect([canPress(STAY), canPress(WITHDRAW), button('Try again') === null]).toEqual([true, true, true]);
      await page.pass(20_000);
      expect(page.live()).toBe('nothing');
      page.stayAnswer();
      await press(STAY);
      expect([page.live(), shown(NOT_STORED), shown(NOT_WITHDRAWN)]).toEqual(['mic camera', false, false]);
      page.stop();
    });
  }

  it('can still be withdrawn when it was not stored', async () => {
    const page = await agreed();
    await notSent(page);
    page.stayAnswer(refused);
    await press(STAY);
    page.withdrawalAnswer(refused);
    await press(WITHDRAW);
    expect([page.live(), shown(NOT_STORED), shown(NOT_WITHDRAWN)]).toEqual(['nothing', false, true]);
    page.withdrawalAnswer();
    await press(WITHDRAW);
    expect([page.live(), page.notice(), shown(NOT_WITHDRAWN)]).toEqual(['mic camera', 'rec-1', false]);
    page.stop();
  });

  it('is asked for in the notice when the answer to it comes after a new connection', async () => {
    const page = await agreed();
    await notSent(page);
    let store = () => {};
    const stored = new Promise<void>((resolve) => { store = resolve; });
    page.stayAnswer(async (call) => { await stored; return { ...call, decidedAt: '2026-12-14T10:00:00.000Z' }; });
    await press(STAY);
    await askedAgain(page);
    store();
    await settle();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('waits for the answer after a cut that keeps the connection', async () => {
    const page = await agreed();
    await notSent(page);
    const answer = page.holdAnswers();
    await page.cut('resume');
    await page.back({ recording: true });
    await answer();
    expect(page.live()).toBe('nothing');
    await press(STAY);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('the device buttons while a withdrawal has no answer', () => {
  const DEVICES = ['mic', 'camera', 'share'] as const;

  async function expectHeld(page: Page) {
    const before = FakeRoom.timesOff;
    for (const device of DEVICES) await page.turn(device, true);
    expect([page.live(), FakeRoom.timesOff - before, page.line()]).toEqual(['nothing', 0, STAY_OFF]);
    expect(page.announced()).toBe(STAY_OFF);
  }

  it('turn nothing on after it could not be sent, and a line says why', async () => {
    const page = await agreed();
    expect(page.line()).toBe('');
    await notSent(page);
    await expectHeld(page);
    await page.pass(20_000);
    await expectHeld(page);
    page.stop();
  });

  it('turn nothing on for a press before it, when the browser gives its permission after it', async () => {
    const page = await agreed();
    await page.turn('camera', false);
    let permit = () => {};
    FakeRoom.cameraOn = new Promise<void>((resolve) => { permit = resolve; });
    const pressed = page.state().session!.setCamera(true);
    await settle();
    await notSent(page);
    permit();
    await settle();
    await pressed;
    expect([page.live(), page.line()]).toEqual(['nothing', STAY_OFF]);
    page.stop();
  });

  it('turn nothing on while it is sent again', async () => {
    const page = await agreed();
    page.withdrawalAnswer(unreachable);
    await page.withdraw();
    await expectHeld(page);
    await page.pass(6_000);
    expect(shown(NOT_WITHDRAWN)).toBe(true);
    await expectHeld(page);
    page.stop();
  });

  it('turn nothing on while a Stay is under way, nor when it could not be stored', async () => {
    const page = await agreed();
    await notSent(page);
    page.stayAnswer(unreachable);
    await press(STAY);
    expect([canPress(STAY), shown(NOT_STORED)]).toEqual([false, false]);
    await expectHeld(page);
    await page.pass(6_000);
    expect(shown(NOT_STORED)).toBe(true);
    await expectHeld(page);
    page.stop();
  });

  for (const answer of [WITHDRAW, STAY]) {
    it(`work again once the server has answered: ${answer}`, async () => {
      const page = await agreed();
      await page.turn('camera', false);
      await notSent(page);
      await expectHeld(page);
      page.withdrawalAnswer();
      await press(answer);
      expect(page.live()).toBe('mic');
      expect(page.line()).not.toContain(STAY_OFF);
      await page.turn('camera', true);
      await page.turn('share', true);
      expect(page.live()).toBe('mic camera share');
      page.stop();
    });
  }

  it('stay off without a second line when it fails again', async () => {
    const page = await agreed();
    await notSent(page);
    const before = FakeRoom.timesOff;
    await press(WITHDRAW);
    expect([page.live(), FakeRoom.timesOff - before]).toEqual(['nothing', 0]);
    expect([screen.getAllByText(STAY_OFF).length, screen.getAllByText(NOT_WITHDRAWN).length]).toEqual([1, 1]);
    page.stop();
  });

  it('work again when the recording is over, and only what was pressed comes back after a cut', async () => {
    const page = await agreed();
    await notSent(page);
    page.serverSays(null);
    await page.event('rec-1', 'processing', 9, true);
    await page.flag(false);
    await page.poll();
    expect([page.live(), page.line()]).toEqual(['nothing', '']);
    await page.turn('camera', true);
    expect(page.live()).toBe('camera');
    await page.cut('resume');
    await page.back({ recording: false });
    expect(page.live()).toBe('camera');
    page.stop();
  });

  it('work again when the notice asks on a new connection, and Stay still brings back the rest', async () => {
    const page = await agreed();
    await notSent(page);
    await askedAgain(page);
    expect([page.live(), page.line()]).toEqual(['nothing', '']);
    await page.turn('camera', true);
    expect(page.live()).toBe('camera');
    await page.stay();
    expect(page.live()).toBe('mic camera');
    page.stop();
  });

  it('work again when the next recording leaves the person out until Stay', async () => {
    const page = await agreed();
    await notSent(page);
    await page.event('rec-2', 'recording', 20, true);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'rec-2', '']);
    await page.turn('camera', true);
    expect(page.live()).toBe('camera');
    page.stop();
  });

  it('leave a way to stay when the value of the recording changes', async () => {
    const page = await agreed();
    await notSent(page);
    await page.event('rec-1', 'recording', 9, false);
    await expectHeld(page);
    expect([canPress(STAY), button(WITHDRAW) === null]).toEqual([true, true]);
    await press(STAY);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});

describe('a recording without the value after a withdrawal', () => {
  for (const [value, name] of [[false, 'false'], [null, 'missing']] as const) {
    it(`turns the devices off until Stay for the next recording (value ${name})`, async () => {
      const page = await agreed();
      await page.withdraw();
      expect(page.live()).toBe('mic camera share');
      await page.event('rec-2', 'recording', 20, value);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      expect(page.state().consentPrompt?.leftOutUntilStay ?? false).toBe(false);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  it('turns the devices off until Stay when the same recording now has the value false', async () => {
    const page = await agreed();
    await page.withdraw();
    await page.event('rec-1', 'recording', 9, false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    expect(page.state().consentPrompt?.leftOutUntilStay ?? false).toBe(false);
    page.stop();
  });
});
