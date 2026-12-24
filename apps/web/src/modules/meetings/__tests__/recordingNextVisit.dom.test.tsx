// A Stay holds for one visit to the meeting: the next join asks again.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import {
  beginHostRecordingStart, completeHostRecordingStart, hasRecordingConsent, resetRecordingConsent,
} from '../state/recordingState';
import { alsoBesideCall, MEETING_ID } from './recordingConsentHarness';
import {
  clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

/** Joins again and expects the question before anything is sent; then answers it. */
async function joinsAgainAndIsAsked(page: Page, sent: string[]) {
  await page.join();
  await page.pass(3_000);
  expect([page.state().phase, page.notice(), page.rows()]).toEqual(['consent', 'rec-1', sent]);
  await page.stay();
  expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
  expect(page.rows()).toEqual([...sent, `rec-1 ${page.connectionId()} stay`]);
}

const ends: [string, (page: Page) => Promise<void>][] = [
  ['pressed Leave', (page) => page.leaveRoom()],
  ['was removed', (page) => page.ended('PARTICIPANT_REMOVED')],
  ['was replaced by another tab', (page) => page.ended('DUPLICATE_IDENTITY')],
  ['lost the connection for good', (page) => page.ended()],
];

describe('joining again while the same recording runs', () => {
  for (const [name, end] of ends) {
    it(`asks a person who ${name}, before connecting`, async () => {
      const page = await openPage(REC_1, true);
      await page.join();
      await page.stay();
      const sent = page.rows();
      expect(sent).toEqual([`rec-1 ${page.connectionId()} stay`]);
      await end(page);
      expect(hasRecordingConsent('rec-1')).toBe(false);
      await joinsAgainAndIsAsked(page, sent);
      page.stop();
    });

    it(`asks a person who ${name} inside the meeting when the value is true`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      const sent = page.rows();
      await end(page);
      await page.join();
      await page.pass(3_000);
      expect([page.state().phase, page.notice(), page.rows()]).toEqual(['connected', 'rec-1', sent]);
      await page.stay();
      expect(page.rows()).toEqual([...sent, `rec-1 ${page.connectionId()} stay`]);
      page.stop();
    });
  }

  it('asks a person who closed the meeting view and opened it again', async () => {
    const first = await openPage(REC_1, true);
    await first.join();
    await first.stay();
    first.stop();
    expect(hasRecordingConsent('rec-1')).toBe(false);
    const page = await openPage(REC_1, true);
    await joinsAgainAndIsAsked(page, []);
    page.stop();
  });

  it('asks again when the join after a Stay did not go through', async () => {
    const page = await openPage(REC_1, true);
    await page.join();
    page.joinFails(true);
    await page.stay();
    expect(page.state().phase).toBe('idle');
    page.joinFails(false);
    await joinsAgainAndIsAsked(page, []);
    page.stop();
  });

  for (const [name, late] of [['', false], [' before the start was answered', true]] as const) {
    it(`asks the host who started the recording and left${name}`, async () => {
      const page = await openPage(null, false);
      await page.join();
      const start = beginHostRecordingStart(MEETING_ID);
      if (!late) completeHostRecordingStart(MEETING_ID, 'rec-1', start);
      await page.event('rec-1', 'recording', 2, false);
      page.serverSays(REC_1);
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      const sent = page.rows();
      await page.leaveRoom();
      await page.poll();
      await page.join();
      if (late) completeHostRecordingStart(MEETING_ID, 'rec-1', start);
      expect([page.state().phase, page.notice(), page.rows()]).toEqual(['consent', 'rec-1', sent]);
      expect(hasRecordingConsent('rec-1')).toBe(false);
      page.stop();
    });
  }
});

describe('a cut that the session mends by itself', () => {
  for (const how of ['resume', 'restart'] as const) {
    it(`keeps the Stay (${how})`, async () => {
      const says: ServerSays = REC_1;
      const page = await openPage(says, true);
      await page.join();
      await page.stay();
      const first = page.connectionId();
      await page.cut(how);
      await page.back({ recording: true, newConnection: how === 'restart' });
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      expect(page.rows()).toEqual([
        `rec-1 ${first} stay`,
        ...(how === 'restart' ? [`rec-1 ${page.connectionId()} stay`] : []),
      ]);
      page.stop();
    });
  }
});
