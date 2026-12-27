// What the page publishes after a cut in the connection, until the meeting's recording is known.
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

/** In the meeting with every device on, having agreed while the recording had no id. */
async function agreedWithoutAnId(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.flag(true);
  await page.stay();
  await page.turn('share', true);
  if (!page.live().includes('camera')) await page.turn('camera', true);
  if (!page.live().includes('mic')) await page.turn('mic', true);
  return page;
}

async function cutInto(page: Page, how: 'resume' | 'restart' = 'restart') {
  page.serverSays(REC_2);
  const answer = page.holdAnswers();
  await page.cut(how);
  await page.back({ recording: true, newConnection: how === 'restart' });
  return answer;
}

describe('after a reconnect in a room that is recording', () => {
  it('holds the devices until the answer after an agreement without a recording id', async () => {
    const page = await agreedWithoutAnId();
    expect(page.live()).toBe('mic camera share');
    const answer = await cutInto(page);
    expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
    expect(page.line()).toMatch(/Checking whether this meeting is being recorded/);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('holds the devices until the answer when the agreed recording had ended', async () => {
    const page = await agreedWithoutAnId();
    await page.event('rec-1', 'processing', 10);
    expect(page.live()).toBe('mic camera share');
    const answer = await cutInto(page);
    expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
    expect(page.line()).toMatch(/Checking whether this meeting is being recorded/);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    page.stop();
  });

  for (const how of ['restart', 'resume'] as const) {
    it(`holds the devices until the answer after a ${how} when the agreed recording is still the one the page knows`, async () => {
      const page = await agreedToRec1();
      const answer = await cutInto(page, how);
      expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
      expect(page.line()).toMatch(/Checking whether this meeting is being recorded/);
      await page.turn('camera', true);
      await page.turn('share', true);
      expect(page.live()).toBe('nothing');
      await answer();
      expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'rec-2', '']);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });

    it(`brings the devices back and asks nothing when a ${how} answers with the agreed recording`, async () => {
      const page = await agreedToRec1();
      await page.turn('camera', false);
      const answer = page.holdAnswers();
      await page.cut(how);
      await page.back({ recording: true, newConnection: how === 'restart' });
      expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
      await answer();
      expect([page.live(), page.notice()]).toEqual(['mic', 'none']);
      expect(page.line()).toMatch(/screen share was stopped/);
      await page.turn('share', true);
      expect([page.live(), page.line()]).toEqual(['mic share', 'Your microphone is on again.']);
      page.stop();
    });
  }

  it('holds the devices until the answer when the page saw only the reconnect', async () => {
    const page = await agreedToRec1();
    page.serverSays(REC_2);
    const answer = page.holdAnswers();
    await page.back({ recording: true, newConnection: true });
    expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('brings the devices back when the answer names no recording', async () => {
    const page = await agreedToRec1();
    page.serverSays(null);
    const answer = page.holdAnswers();
    await page.cut();
    await page.back({ recording: true });
    expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    await page.turn('camera', false);
    await page.turn('camera', true);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });

  for (const [how, live] of [['resume', 'mic share'], ['restart', 'nothing']] as const) {
    it(`refuses a device while the connection is cut by a ${how} and gives it with the answer`, async () => {
      const page = await agreedToRec1();
      await page.turn('camera', false);
      await page.cut(how);
      await page.turn('camera', true);
      expect(page.live()).toBe(live);
      expect(page.line()).toMatch(/Checking whether this meeting is being recorded/);
      await page.back({ recording: true });
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  it('keeps a device off that the person turned off while the page was finding out', async () => {
    const page = await agreedToRec1();
    const answer = page.holdAnswers();
    await page.cut();
    await page.turn('mic', false);
    await page.back({ recording: true });
    await answer();
    expect(page.live()).toBe('camera');
    page.stop();
  });

  it('uses only an answer asked for after the last cut', async () => {
    const page = await agreedToRec1();
    const first = page.holdAnswers();
    await page.cut();
    await page.back({ recording: true });
    await page.cut();
    await first();
    expect(page.live()).toBe('nothing');
    page.serverSays(REC_2);
    await page.back({ recording: true });
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    page.stop();
  });

  for (const failure of ['fails', 'hangs'] as const) {
    it(`keeps holding, says so and asks again while the question ${failure}`, async () => {
      const page = await agreedToRec1();
      if (failure === 'fails') page.serverFails(true);
      const release = failure === 'hangs' ? page.holdAnswers() : null;
      await page.cut();
      await page.back({ recording: true });
      if (failure === 'hangs') await page.pass(10_000);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
      expect(page.line()).toMatch(/Could not check whether this meeting is being recorded.*trying again/i);
      await page.pass(30_000);
      expect(page.live()).toBe('nothing');
      expect(page.asked()).toBeGreaterThan(2);
      page.serverFails(false);
      await release?.();
      await page.pass(6_000);
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  it('sends the stay for a new connection only once the answer names that recording', async () => {
    const page = await agreedToRec1();
    const before = page.rows();
    const answer = page.holdAnswers();
    await page.cut();
    await page.back({ recording: true, newConnection: true });
    expect(page.rows()).toEqual(before);
    await answer();
    expect(page.rows()).toEqual([...before, `rec-1 ${page.connectionId()} stay`]);

    const second = await cutInto(page);
    await second();
    expect(page.notice()).toBe('rec-2');
    expect(page.rows()).toHaveLength(before.length + 1);
    await page.stay();
    expect(page.rows().slice(-1)).toEqual([`rec-2 ${page.connectionId()} stay`]);
    expect(page.rows()).toHaveLength(before.length + 2);
    page.stop();
  });
});

describe('after a reconnect in a room that is not recording', () => {
  it('holds the devices until the answer, and then brings back what was on', async () => {
    const page = await openPage(null, false);
    await page.join();
    await page.turn('share', true);
    const answer = page.holdAnswers();
    await page.cut();
    await page.back({ recording: false, newConnection: true });
    expect([page.liveAtReport(), page.live(), page.notice()]).toEqual(['nothing', 'nothing', 'none']);
    expect(page.line()).toMatch(/Checking whether this meeting is being recorded/);
    await page.turn('camera', false);
    await page.turn('camera', true);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    expect(page.line()).toMatch(/screen share was stopped/);
    page.stop();
  });

  it('holds the devices when the room starts recording before the answer', async () => {
    const page = await openPage(REC_1, false);
    await page.join();
    await page.stay();
    page.serverSays(REC_2);
    const answer = page.holdAnswers();
    await page.cut();
    await page.back({ recording: false });
    expect(page.live()).toBe('nothing');
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
    await answer();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});
