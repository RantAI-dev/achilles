// How long the page may publish on the server's word that nothing is being recorded, while the room says it is.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { agreedToRec1, clock, fakeLivekitClient, openPage, realLivekitClient, REC_2, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const FAILED = /Could not check whether this meeting is being recorded.*try again/i;

/** The recording has ended, a poll said so, the room still says it is recording, and every device is off. */
async function endedAndQuiet(): Promise<Page> {
  const page = await agreedToRec1();
  await page.event('rec-1', 'processing', 10);
  page.serverSays(null);
  await page.poll();
  for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, false);
  expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
  return page;
}

describe('turning a device on while the last poll said nothing is being recorded', () => {
  it('publishes at once while that poll is recent', async () => {
    const page = await endedAndQuiet();
    await page.pass(9_000);
    const before = page.asked();
    await page.turn('mic', true);
    expect([page.live(), page.asked()]).toEqual(['mic', before]);
    page.stop();
  });

  for (const device of ['mic', 'camera', 'share'] as const) {
    it(`asks first when it is old, and asks the person when a recording runs (${device})`, async () => {
      const page = await endedAndQuiet();
      page.serverSays(REC_2);
      await page.pass(11_000);
      const before = page.asked();
      await page.turn(device, true);
      await page.pass(100);
      expect([page.live(), page.notice(), page.asked()]).toEqual(['nothing', 'rec-2', before + 1]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual([device === 'share' ? 'nothing' : device, 'none']);
      page.stop();
    });
  }

  it('asks once and then publishes when nothing is being recorded', async () => {
    const page = await endedAndQuiet();
    await page.pass(11_000);
    const before = page.asked();
    const answer = page.holdAnswers();
    const turning = [page.state().session!.setMicrophone(true), page.state().session!.setCamera(true)];
    await page.pass(100);
    expect([page.live(), page.asked()]).toEqual(['nothing', before + 1]);
    expect(page.line()).toMatch(/Checking whether this meeting is being recorded/);
    await answer();
    await Promise.all(turning);
    await page.pass(100);
    expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', '']);
    await page.turn('share', true);
    expect([page.live(), page.asked()]).toEqual(['mic camera share', before + 1]);
    page.stop();
  });

  it('keeps the device off and says so when the question fails, until a poll answers', async () => {
    const page = await endedAndQuiet();
    await page.pass(11_000);
    page.serverFails(true);
    await page.turn('camera', true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
    expect(page.line()).toMatch(FAILED);
    page.serverFails(false);
    await page.pass(1_000);
    await page.poll();
    expect([page.live(), page.line()]).toEqual(['nothing', '']);
    await page.turn('camera', true);
    expect(page.live()).toBe('camera');
    page.stop();
  });

  it('gives up on a question that hangs', async () => {
    const page = await endedAndQuiet();
    await page.pass(11_000);
    const release = page.holdAnswers();
    void page.state().session!.setMicrophone(true);
    await page.pass(11_000);
    expect(page.live()).toBe('nothing');
    expect(page.line()).toMatch(FAILED);
    await release();
    expect(page.live()).toBe('nothing');
    page.stop();
  });

  it('keeps the device off when the person turns it off again before the answer', async () => {
    const page = await endedAndQuiet();
    await page.pass(11_000);
    const answer = page.holdAnswers();
    const turning = page.state().session!.setMicrophone(true);
    await page.pass(100);
    await page.turn('mic', false);
    await answer();
    await turning;
    expect(page.live()).toBe('nothing');
    page.stop();
  });

  it('leaves it to the reconnect when the connection is cut before the answer', async () => {
    const page = await endedAndQuiet();
    await page.pass(11_000);
    const answer = page.holdAnswers();
    const turning = page.state().session!.setMicrophone(true);
    await page.pass(100);
    await page.cut();
    page.serverSays(REC_2);
    await answer();
    await turning;
    expect(page.live()).toBe('nothing');
    await page.back({ recording: true });
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    expect(page.state().consentPrompt).toMatchObject({ willEnableMic: true, willEnableCamera: false });
    page.stop();
  });
});

describe('an event about the recording that ended', () => {
  for (const device of ['mic', 'camera', 'share'] as const) {
    it(`does not make the last poll recent again when it comes late (${device})`, async () => {
      const page = await endedAndQuiet();
      page.serverSays(REC_2);
      await page.pass(60_000);
      await page.event('rec-1', 'ready', 11);
      await page.pass(2_000);
      const before = page.asked();
      await page.turn(device, true);
      await page.pass(100);
      expect([page.live(), page.notice(), page.asked()]).toEqual(['nothing', 'rec-2', before + 1]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual([device === 'share' ? 'nothing' : device, 'none']);
      page.stop();
    });
  }

  it('does not carry a poll from before the room began to record again', async () => {
    const page = await endedAndQuiet();
    await page.turn('mic', true);
    await page.flag(false);
    page.serverSays(REC_2);
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
    const before = page.asked();
    const answer = page.holdAnswers();
    await page.event('rec-1', 'ready', 11);
    expect([page.live(), page.asked()]).toEqual(['nothing', before + 1]);
    await answer();
    await page.pass(100);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    page.stop();
  });

  for (const roomRecords of [true, false]) {
    it(`leaves the notice of the next one open (the room ${roomRecords ? 'records' : 'does not record yet'})`, async () => {
      const page = await openPage(null, false);
      await page.join();
      page.serverSays(REC_2);
      await page.event('rec-2', 'starting', 20, false);
      if (roomRecords) await page.flag(true);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      await page.event('rec-1', 'processing', 25);
      await page.pass(1_000);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      page.serverSays(null);
      await page.event('rec-2', 'processing', 30);
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  it('is no answer of the server, also when it ends the recording the page knew', async () => {
    const page = await agreedToRec1();
    await page.poll();
    await page.turn('mic', false);
    page.serverSays(REC_2);
    await page.event('rec-1', 'processing', 10);
    const before = page.asked();
    await page.turn('mic', true);
    await page.pass(100);
    expect([page.live().includes('mic'), page.notice(), page.asked()]).toEqual([false, 'rec-2', before + 1]);
    page.stop();
  });
});
