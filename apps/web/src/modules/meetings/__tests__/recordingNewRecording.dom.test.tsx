// What the page publishes when the recording that runs is another one than the person agreed to.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { agreedToRec1, clock, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const learnBy = {
  event: async (page: Page) => { page.serverSays(REC_2); await page.event('rec-2', 'recording', 20); },
  poll: async (page: Page) => { page.serverSays(REC_2); await page.poll(); },
};

describe('a new recording while the room keeps saying it is recording', () => {
  for (const how of ['event', 'poll'] as const) {
    it(`turns the devices off and asks when the page learns of it by ${how}`, async () => {
      const page = await agreedToRec1();
      await page.event('rec-1', 'processing', 10);
      page.serverSays(null);
      await page.poll();
      expect([page.live(), page.notice()]).toEqual(['mic camera share', 'none']);
      await learnBy[how](page);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      expect(page.state().consentPrompt).toMatchObject({ willEnableMic: true, willEnableCamera: true, screenShareStopped: true });
      await page.turn('mic', true);
      expect(page.live()).toBe('nothing');
      await page.stay();
      expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', '']);
      await page.turn('share', true);
      expect(page.live()).toBe('mic camera share');
      page.stop();
    });
  }

  it('turns the devices off when the page never heard that the first one ended', async () => {
    const page = await agreedToRec1();
    await learnBy.event(page);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    page.stop();
  });

  it('brings back only what the person had on', async () => {
    const page = await agreedToRec1();
    await page.turn('camera', false);
    await learnBy.event(page);
    expect(page.state().consentPrompt).toMatchObject({ willEnableMic: true, willEnableCamera: false });
    await page.stay();
    expect(page.live()).toBe('mic');
    page.stop();
  });

  it('brings the devices back when that recording ends before the person answers', async () => {
    const page = await agreedToRec1();
    await learnBy.event(page);
    page.serverSays(null);
    await page.event('rec-2', 'processing', 30);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    expect(page.line()).toMatch(/screen share was stopped/);
    page.stop();
  });

  it('keeps every device off after Leave', async () => {
    const page = await agreedToRec1();
    await learnBy.event(page);
    await page.leaveNotice();
    expect([page.live(), page.state().phase]).toEqual(['nothing', 'idle']);
    page.stop();
  });

  it('changes nothing when the person agreed to it already', async () => {
    const page = await agreedToRec1();
    await learnBy.event(page);
    await page.stay();
    await page.poll();
    await page.event('rec-2', 'recording', 25);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('the first recording of a meeting', () => {
  it('turns the devices off with the notice and brings them back with Stay', async () => {
    const page = await openPage(null, false);
    await page.join();
    page.serverSays(REC_1);
    await page.event('rec-1', 'recording', 2);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.flag(true);
    expect(page.live()).toBe('nothing');
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('does the same when the room says so first', async () => {
    const page = await openPage(null, false);
    await page.join();
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});
