// What a withdrawal does with the devices, by the server's answer to it.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, type Page,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const BOTH_BACK = /Your microphone and camera are on again\./;
const SHARE_STOPPED = /screen share was stopped/;
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const unreachable = () => { throw new Error('offline'); };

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
