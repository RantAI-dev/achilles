// The notice and a Stay are about one recording. Another one, a room that stops and records again, or an older word of the
// server does not change which one that is, and turns no device on.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { advanceLivekitRun, buildConsentPrompt, createLivekitRunTracker, resolveConsentAcceptance } from '../state/recordingConsentFlow';
import { hasRecordingConsent, resetRecordingConsent } from '../state/recordingState';
import { makeMeeting, wsRec } from './recordingConsentHarness';
import {
  clock, FakeRoom, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, settle, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const optIn = (says: ServerSays): ServerSays => says && { ...says, isOptIn: true };
const word = (page: Page, id: string, status: 'starting' | 'recording' | 'processing', at: number, isOptIn: boolean) => page.event(id, status, at, isOptIn, false);
const seen = (page: Page) => [page.sending(), page.notice(), page.state().consentPrompt?.leftOutUntilStay ?? false];

async function allOn(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.turn('share', true);
  return page;
}

describe('a Stay on a notice without a name', () => {
  /** The room records, nothing has named the recording, and the person presses Stay. */
  async function stayed(): Promise<Page> {
    const page = await allOn();
    await page.flag(true);
    expect(page.notice()).toBe('unnamed');
    await page.stay();
    expect([page.notice(), page.rows()]).toEqual(['none', []]);
    return page;
  }

  it('is for no recording that gets a name after it: the page asks about that one', async () => {
    const page = await stayed();
    page.serverSays(optIn(REC_1));
    await page.poll();
    expect([...seen(page), page.rows()]).toEqual(['mic camera', 'rec-1', true, []]);
    await page.stay();
    expect([page.notice(), page.rows()]).toEqual(['none', [`rec-1 ${page.connectionId()} stay`]]);
    page.stop();
  });

  it('is not for the next recording, also when the clock of the computer runs ahead', async () => {
    jest.setSystemTime(new Date('2026-12-14T10:20:02.000Z'));
    const page = await stayed();
    await page.pass(4_000);
    page.serverSays(optIn(REC_2));
    await word(page, 'rec-2', 'starting', 20, true);
    expect([page.notice(), page.rows()]).toEqual(['rec-2', []]);
    page.stop();
  });

  it('is not for a recording whose name the page has but has not drawn yet', () => {
    const tracker = createLivekitRunTracker();
    advanceLivekitRun(tracker, { isRecording: true });
    const acceptance = resolveConsentAcceptance({
      prompt: buildConsentPrompt(null, 'live_start'), meeting: makeMeeting({ activeRecording: REC_1 }), epoch: 1, isRecordingNow: true, tracker,
    });
    expect(acceptance).toMatchObject({ kind: 'reprompt', nextPrompt: { recordingId: 'rec-1' } });
    expect(hasRecordingConsent('rec-1')).toBe(false);
  });
});

describe('an older word that says false', () => {
  it('turns the devices off until Stay, also after a newer true and before one', async () => {
    const page = await allOn();
    await word(page, 'rec-1', 'recording', 2, true);
    expect(seen(page)).toEqual(['mic camera share', 'rec-1', true]);
    await word(page, 'rec-1', 'starting', 1, false);
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    await word(page, 'rec-1', 'recording', 3, true);
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    await page.stay();
    expect(page.sending()).toBe('mic camera');
    page.stop();
  });

  it('counts when a poll brings it that had left before the newer true', async () => {
    const page = await allOn();
    page.serverSays(REC_1);
    const arrive = await page.pollLeaves();
    await word(page, 'rec-1', 'recording', 2, true);
    expect(seen(page)).toEqual(['mic camera share', 'rec-1', true]);
    // Another word that says true comes before the page draws the poll's answer.
    const draw = page.drawsLate();
    await arrive();
    await word(page, 'rec-1', 'recording', 3, true);
    await draw();
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    page.stop();
  });

  it('counts in the answer after a cut, also when a later poll has answered first', async () => {
    const page = await allOn();
    await word(page, 'rec-1', 'recording', 2, true);
    await page.flag(true);
    await page.cut();
    page.serverSays(REC_1);
    const answer = page.holdAnswers();
    await page.back({ recording: true, newConnection: true });
    page.serverSays(optIn(REC_1));
    await (await page.pollLeaves())();
    page.serverSays(REC_1);
    await answer();
    page.serverSays(optIn(REC_1));
    await page.pass(3_000);
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    page.stop();
  });

  it('counts in an answer that comes after the next cut', async () => {
    const page = await allOn();
    await word(page, 'rec-1', 'recording', 2, true);
    await page.flag(true);
    await page.cut();
    page.serverSays(REC_1);
    const answer = page.holdAnswers();
    await page.back({ recording: true, newConnection: true });
    await page.cut();
    await answer();
    page.serverSays(optIn(REC_1));
    await page.back({ recording: true, newConnection: true });
    await page.pass(3_000);
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    page.stop();
  });

  it('turns the devices off when it comes in an answer that a later poll has overtaken', async () => {
    const page = await allOn();
    await word(page, 'rec-1', 'recording', 2, true);
    await page.flag(true);
    await page.stay();
    await page.turn('mic', false);
    await word(page, 'rec-1', 'processing', 3, true);
    page.serverSays(null);
    await page.poll();
    await page.pass(11_000);
    // The page asks the server before it turns the microphone on.
    page.serverSays(REC_2);
    const answer = page.holdAnswers();
    await act(async () => { page.state().session!.setMicrophone(true).catch(() => undefined); await Promise.resolve(); });
    page.serverSays(optIn(REC_2));
    await (await page.pollLeaves())();
    expect(seen(page)).toEqual(['camera share', 'rec-2', true]);
    page.serverSays(REC_2);
    await answer();
    expect(seen(page)).toEqual(['nothing', 'rec-2', false]);
    page.stop();
  });

  it('says nothing about the recording after it', async () => {
    const page = await allOn();
    await word(page, 'rec-2', 'recording', 20, true);
    await word(page, 'rec-1', 'recording', 2, false);
    expect(seen(page)).toEqual(['mic camera share', 'rec-2', true]);
    page.stop();
  });
});

it('a room that stops and records again before the page draws: the notice says that the devices are off, and only Stay turns them on', async () => {
  const page = await allOn();
  await word(page, 'rec-1', 'recording', 2, true);
  await page.flag(true);
  await page.flag(false, true);
  expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
  await word(page, 'rec-1', 'recording', 3, true);
  await page.turn('mic', true);
  expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
  await page.stay();
  expect(page.sending()).toBe('mic camera');
  page.stop();
});

it('Stay right after the room has stopped and records again gives microphone and camera back', async () => {
  const page = await allOn();
  await word(page, 'rec-1', 'recording', 2, true);
  await page.flag(true);
  await page.flag(false, true);
  await page.stay();
  expect([page.sending(), page.notice()]).toEqual(['mic camera', 'none']);
  page.stop();
});

it('Leave on the notice turns no device on again while another is still on its way off', async () => {
  const page = await allOn();
  await word(page, 'rec-1', 'recording', 2, true);
  const share = Promise.withResolvers<void>();
  FakeRoom.shareOff = share.promise;
  let leaving!: Promise<void>;
  await act(async () => { leaving = page.state().declineConsent(); await Promise.resolve(); });
  expect(page.sending()).toBe('nothing');
  // The person presses both again. A device that is turned on waits for the one that is on its way off.
  const pressed = page.state().session!;
  await act(async () => {
    for (const on of [pressed.setMicrophone(true), pressed.setCamera(true)]) on.catch(() => undefined);
    await Promise.resolve();
  });
  await page.pass(500);
  expect(page.sending()).toBe('nothing');
  share.resolve();
  await page.pass(500);
  expect(page.sending()).toBe('nothing');
  await page.pass(2_000);
  await leaving;
  expect([page.sending(), page.state().phase]).toEqual(['nothing', 'idle']);
  page.stop();
});

describe('a notice that is open while the next recording takes the place of its own', () => {
  for (const how of ['resume', 'restart'] as const) {
    it(`is about the next one after a cut, and one Stay answers it (${how})`, async () => {
      const page = await allOn();
      await word(page, 'rec-1', 'recording', 2, false);
      await page.flag(true);
      await page.cut(how);
      page.serverSays(optIn(REC_2));
      await page.back({ recording: true, newConnection: how === 'restart' });
      await page.pass(3_000);
      expect(seen(page)).toEqual(['mic camera', 'rec-2', true]);
      await page.stay();
      expect([...seen(page), page.rows()]).toEqual(['mic camera', 'none', false, [`rec-2 ${page.connectionId()} stay`]]);
      page.stop();
    });
  }

  /** The room recorded already when the person came in, and then the server names rec-1. */
  async function joining(): Promise<Page> {
    const page = await openPage(null, true);
    await page.join();
    await word(page, 'rec-1', 'recording', 2, true);
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    return page;
  }

  const ways: [string, (page: Page) => Promise<void>][] = [
    ['by its event', (page) => word(page, 'rec-2', 'starting', 20, true)],
    ['by its event, after the end of the first', async (page) => {
      await page.event('rec-1', 'processing', 19, true, false);
      await word(page, 'rec-2', 'starting', 20, true);
    }],
    ['during a cut', async (page) => {
      await page.cut();
      page.serverSays(optIn(REC_2));
      await page.back({ recording: true, newConnection: true });
      await page.pass(3_000);
    }],
    ['after a cut', async (page) => {
      await page.cut();
      page.serverSays(optIn(REC_1));
      await page.back({ recording: true, newConnection: true });
      await page.pass(3_000);
      await page.event('rec-1', 'processing', 19, true, false);
      await word(page, 'rec-2', 'starting', 20, true);
    }],
  ];
  for (const [name, next] of ways) {
    it(`leaves the devices of a person who is joining off until one Stay (${name})`, async () => {
      const page = await joining();
      await next(page);
      expect(seen(page)).toEqual(['nothing', 'rec-2', false]);
      await page.stay();
      expect([...seen(page), page.rows()]).toEqual(['mic camera', 'none', false, [`rec-2 ${page.connectionId()} stay`]]);
      page.stop();
    });
  }

  it('leaves them off also when the answer after a cut was the first to name one', async () => {
    const page = await openPage(null, true);
    await page.join();
    expect(seen(page)).toEqual(['nothing', 'unnamed', false]);
    await page.cut();
    page.serverSays(REC_1);
    await page.back({ recording: true, newConnection: true });
    await page.pass(3_000);
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    await word(page, 'rec-2', 'starting', 20, true);
    expect(seen(page)).toEqual(['nothing', 'rec-2', false]);
    page.stop();
  });

  it('leaves them off also when the room does not say yet that it records, and the next one begins before the page draws', async () => {
    const page = await openPage(null, false);
    const connected = page.holdJoin('connection');
    let coming!: Promise<void>;
    await act(async () => { coming = page.state().join({ micOn: true, cameraOn: true }); await Promise.resolve(); });
    await settle();
    page.serverSays(optIn(REC_1));
    await word(page, 'rec-1', 'starting', 1, true);
    await connected();
    await act(async () => { await coming; });
    expect(seen(page)).toEqual(['nothing', 'rec-1', false]);
    const end = wsRec('end', 'rec-1', 'processing', '2026-12-14T10:19:00.000Z', { isOptIn: true });
    const start = wsRec('start', 'rec-2', 'starting', '2026-12-14T10:20:00.000Z', { isOptIn: true, startedAt: '2026-12-14T10:20:00.000Z' });
    await act(async () => { await Promise.all([page.frame(end), page.frame(start)]); });
    expect(seen(page)).toEqual(['nothing', 'rec-2', false]);
    await page.stay();
    expect([page.sending(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  /** The room came back from a cut without its flag, records again, and the first recording ends before an answer. */
  async function endedAfterCut(): Promise<Page> {
    const page = await openPage(null, true);
    await page.join();
    await word(page, 'rec-1', 'recording', 2, false);
    await page.cut();
    page.serverSays(REC_1);
    await page.back({ recording: false, newConnection: true });
    await page.pass(3_000);
    await page.flag(true);
    await word(page, 'rec-1', 'processing', 19, false);
    return page;
  }

  it('leaves them off also after a cut that came back before the room recorded again', async () => {
    const page = await endedAfterCut();
    await word(page, 'rec-2', 'starting', 20, true);
    await page.turn('mic', true);
    expect(seen(page)).toEqual(['nothing', 'rec-2', false]);
    await page.stay();
    expect([page.sending(), page.notice(), page.rows()]).toEqual(['mic camera', 'none', [`rec-2 ${page.connectionId()} stay`]]);
    page.stop();
  });

  it('closes when the server says that nothing is recorded, or the room stops', async () => {
    for (const over of [(page: Page) => { page.serverSays(null); return page.poll(); }, (page: Page) => page.flag(false)]) {
      const page = await endedAfterCut();
      expect(page.notice()).toBe('rec-1');
      await over(page);
      expect([page.notice(), page.rows()]).toEqual(['none', []]);
      page.stop(); cleanup(); reset();
    }
  });
});
