// A notice that waits for Stay closes by itself when its recording has ended, however the page learns of the end.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { makeMeeting, MEETING_ID } from './recordingConsentHarness';
import { clock, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const BOTH = 'Your microphone and camera are on again.';
const reason = (page: Page) => page.state().consentPrompt?.reason ?? 'none';

/** The notice of a live start, opened again by a reconnect. */
async function afterReconnect(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.event('rec-1', 'recording', 2);
  await page.flag(true);
  expect([page.live(), page.notice(), reason(page)]).toEqual(['nothing', 'rec-1', 'live_start']);
  page.serverSays(REC_1);
  await page.cut('resume');
  await page.back({ recording: true });
  expect([page.live(), page.notice(), reason(page)]).toEqual(['nothing', 'rec-1', 'reconnect']);
  return page;
}

/** The room turned out to record while the page was connecting to it. */
async function duringConnect(named: boolean): Promise<Page> {
  const page = await openPage(null, true);
  await page.join();
  if (named) {
    page.serverSays(REC_1);
    await page.event('rec-1', 'recording', 2);
  }
  expect([page.live(), page.notice(), reason(page)]).toEqual(['nothing', named ? 'rec-1' : 'unnamed', 'connect_race']);
  return page;
}

/** A reconnect to a room that records, while no answer has named the recording. */
async function unnamedAfterReconnect(): Promise<Page> {
  const page = await openPage(null, true);
  await page.join();
  page.serverFails(true);
  await page.cut('resume');
  await page.back({ recording: true });
  expect([page.live(), page.notice(), reason(page)]).toEqual(['nothing', 'unnamed', 'reconnect']);
  return page;
}

const endsByFrame = async (page: Page) => { page.serverSays(null); await page.event('rec-1', 'processing', 30); };
const endsByPoll = async (page: Page) => { page.serverSays(null); await page.poll(); };

function expectBack(page: Page) {
  expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', BOTH]);
}

describe('a notice opened by a reconnect', () => {
  it('closes with the frame that ends its recording, and stays closed', async () => {
    const page = await afterReconnect();
    await endsByFrame(page);
    await page.flag(false);
    await page.poll();
    expectBack(page);
    page.stop();
  });

  it('closes by that frame alone', async () => {
    const page = await afterReconnect();
    await endsByFrame(page);
    expectBack(page);
    page.stop();
  });

  for (const up of [true, false]) {
    it(`closes by a poll alone, with the room flag ${up ? 'up' : 'down'}`, async () => {
      const page = await afterReconnect();
      if (!up) await page.flag(false);
      expect(page.notice()).toBe('rec-1');
      await endsByPoll(page);
      expectBack(page);
      page.stop();
    });
  }

  it('brings back only what the person had on', async () => {
    const page = await openPage(null, false);
    await page.join();
    await page.turn('camera', false);
    await page.event('rec-1', 'recording', 2);
    page.serverSays(REC_1);
    await page.cut('resume');
    await page.back({ recording: true });
    expect(reason(page)).toBe('reconnect');
    await endsByFrame(page);
    expect([page.live(), page.notice(), page.line()]).toEqual(['mic', 'none', 'Your microphone is on again.']);
    page.stop();
  });

  it('stays while its recording runs', async () => {
    const page = await afterReconnect();
    await page.poll();
    for (const up of [false, true]) await page.flag(up);
    await page.event('rec-1', 'recording', 25);
    await page.pass(12_000);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.stop();
  });

  it('stays when another recording ends', async () => {
    const page = await afterReconnect();
    await page.event('rec-0', 'processing', 30);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.stop();
  });

  it('gives way to the notice of the next recording', async () => {
    const page = await afterReconnect();
    page.serverSays(REC_2);
    await page.event('rec-2', 'recording', 20);
    await page.event('rec-1', 'processing', 21);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('opens for the answer while the page still draws the meeting from before', async () => {
    const page = await openPage(null, false);
    await page.join();
    page.serverSays(REC_1);
    const drawn = page.drawsLate();
    await page.cut('resume');
    await page.back({ recording: true });
    expect([page.live(), page.notice(), reason(page)]).toEqual(['nothing', 'rec-1', 'reconnect']);
    await drawn();
    expect([page.live(), page.notice(), reason(page)]).toEqual(['nothing', 'rec-1', 'reconnect']);
    page.stop();
  });

  it('keeps the devices off when it closes while another cut waits for its answer', async () => {
    const page = await afterReconnect();
    const answer = page.holdAnswers();
    await page.cut('resume');
    await page.back({ recording: true });
    await endsByFrame(page);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
    await answer();
    expectBack(page);
    page.stop();
  });
});

describe('a notice opened while connecting', () => {
  it('closes when its recording has ended and the room flag is down', async () => {
    const page = await duringConnect(true);
    // The last poll named the recording, and none comes after the end.
    await page.poll();
    await endsByFrame(page);
    await page.flag(false);
    expectBack(page);
    page.stop();
  });

  it('closes by a poll alone', async () => {
    const page = await duringConnect(true);
    await endsByPoll(page);
    expectBack(page);
    page.stop();
  });

  it('stays while its recording runs, and when another one ends', async () => {
    const page = await duringConnect(true);
    await page.poll();
    await page.event('rec-0', 'processing', 30);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.stop();
  });
});

describe('a notice without a recording id', () => {
  const openings: [string, () => Promise<Page>][] = [
    ['connecting', () => duringConnect(false)],
    ['a reconnect', unnamedAfterReconnect],
  ];
  for (const [name, open] of openings) {
    it(`stays when another recording ends, and closes when the room flag falls: ${name}`, async () => {
      const page = await open();
      await page.event('rec-0', 'processing', 1);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
      await page.flag(false);
      expect(page.notice()).toBe('none');
      page.serverFails(false);
      await page.pass(6_000);
      expectBack(page);
      page.stop();
    });
  }

  it('closes when the room flag falls after a change in the meeting that was not fetched', async () => {
    const page = await duringConnect(false);
    await act(async () => { page.h.qc.setQueryData(meetingKeys.detail(0, MEETING_ID), makeMeeting({ title: 'Budget review' })); });
    await settle();
    expect(page.notice()).toBe('unnamed');
    await page.flag(false);
    expectBack(page);
    page.stop();
  });
});
