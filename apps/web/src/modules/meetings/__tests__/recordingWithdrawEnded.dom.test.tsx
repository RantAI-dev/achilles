// The devices after a withdrawal that could not be sent, a cut in the connection and the end of that recording.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const BACK = 'Your microphone and camera are on again. Your screen share was stopped and will need to be started again.';
const HOWS = ['resume', 'restart'] as const;
type How = (typeof HOWS)[number];

const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const unreachable = () => { throw new Error('offline'); };

/** Agreed with every device on, then a withdrawal that the server answers so. */
async function withdrawn(answer: () => never): Promise<Page> {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  expect(page.live()).toBe('mic camera share');
  page.withdrawalAnswer(answer);
  await page.withdraw();
  expect(page.live()).toBe('nothing');
  return page;
}

async function cutAndBack(page: Page, how: How, recording = true) {
  await page.cut(how);
  await page.back({ recording, newConnection: how === 'restart' });
}

const endsByFrame = async (page: Page) => { page.serverSays(null); await page.event('rec-1', 'processing', 30, true); };

describe('after a withdrawal that could not be sent and a cut', () => {
  for (const how of HOWS) {
    for (const up of [true, false]) {
      it(`the devices come back when the recording ended during the cut (${how}, room flag ${up ? 'up' : 'down'})`, async () => {
        const page = await withdrawn(refused);
        page.serverSays(null);
        const answer = page.holdAnswers();
        await cutAndBack(page, how, up);
        expect(page.live()).toBe('nothing');
        await answer();
        expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', BACK]);
        page.stop();
      });
    }

    it(`the devices come back with the frame that ends the recording (${how})`, async () => {
      const page = await withdrawn(refused);
      await cutAndBack(page, how);
      await page.poll();
      await page.pass(3_000);
      expect([page.live(), page.notice()]).toEqual(['nothing', how === 'restart' ? 'rec-1' : 'none']);
      await endsByFrame(page);
      expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', BACK]);
      page.stop();
    });

    it(`the devices stay off while the recording runs (${how})`, async () => {
      const page = await withdrawn(refused);
      await cutAndBack(page, how);
      for (const up of [false, true]) await page.flag(up);
      await page.event('rec-0', 'processing', 30);
      await page.poll();
      await page.pass(12_000);
      expect(page.live()).toBe('nothing');
      page.stop();
    });
  }

  it('only what the person had on comes back', async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    await page.stay();
    await page.turn('camera', false);
    page.withdrawalAnswer(refused);
    await page.withdraw();
    page.serverSays(null);
    await cutAndBack(page, 'resume', false);
    expect([page.live(), page.line()]).toEqual(['mic', 'Your microphone is on again.']);
    page.stop();
  });

  it('a try that fails after the end turns nothing off again', async () => {
    const page = await withdrawn(unreachable);
    page.serverSays(null);
    await cutAndBack(page, 'resume', false);
    expect(page.live()).toBe('mic camera');
    await page.pass(12_000);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});

describe('after a withdrawal that could not be sent, when its recording ends with no cut and no line about the end', () => {
  /** The devices are off and that recording is over. The person has pressed nothing since. */
  async function endedQuietly(): Promise<Page> {
    const page = await withdrawn(refused);
    await endsByFrame(page);
    await page.flag(false);
    await page.poll();
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', '']);
    return page;
  }
  const nextRecording = async (page: Page) => {
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 31, true);
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
  };

  it('Stay for the next recording turns no device on', async () => {
    const page = await endedQuietly();
    await nextRecording(page);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', '']);
    page.stop();
  });

  it('Stay turns no device on when the next recording begins as the first one ends', async () => {
    const page = await withdrawn(refused);
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 31, true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', '']);
    page.stop();
  });

  it('the end of the next recording turns no device on', async () => {
    const page = await endedQuietly();
    await nextRecording(page);
    page.serverSays(null);
    await page.event('rec-2', 'processing', 40, true);
    await page.flag(false);
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', '']);
    page.stop();
  });

  for (const how of HOWS) {
    it(`a later cut turns no device on (${how})`, async () => {
      const page = await endedQuietly();
      await cutAndBack(page, how, false);
      await page.pass(1_000);
      expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', '']);
      page.stop();
    });
  }

  it('the buttons turn on what the person presses, and a later cut brings back only that', async () => {
    const page = await endedQuietly();
    await page.turn('camera', true);
    expect(page.live()).toBe('camera');
    await cutAndBack(page, 'resume', false);
    await page.pass(1_000);
    expect(page.live()).toBe('camera');
    page.stop();
  });
});
