// The notice and a Stay are about one recording. Another one, a room that stops and records again, or an older word of the
// server does not change which one that is, and turns no device on.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  clock, FakeRoom, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const optIn = (says: ServerSays): ServerSays => says && { ...says, isOptIn: true };
const word = (page: Page, id: string, status: 'starting' | 'recording', at: number, isOptIn: boolean) => page.event(id, status, at, isOptIn, false);
const seen = (page: Page) => [page.sending(), page.notice(), page.state().consentPrompt?.leftOutUntilStay ?? false];
const at = (time: string) => { jest.setSystemTime(new Date(`2026-12-14T${time}.000Z`)); };

async function allOn(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.turn('share', true);
  return page;
}

describe('a Stay on a notice without a name', () => {
  /** The room records, nothing has named the recording, and the person presses Stay at 10:05. */
  async function stayed(): Promise<Page> {
    at('10:05:00');
    const page = await allOn();
    await page.flag(true);
    expect(page.notice()).toBe('unnamed');
    await page.stay();
    return page;
  }

  it('is for the recording that is named right after it, which had begun before', async () => {
    const page = await stayed();
    page.serverSays(optIn(REC_1));
    await page.pass(3_000);
    await page.poll();
    expect([page.live(), page.notice(), page.rows()]).toEqual(['mic camera', 'none', [`rec-1 ${page.connectionId()} stay`]]);
    page.stop();
  });

  it('is not for one that began after it, however soon its name comes', async () => {
    const page = await stayed();
    at('10:05:02');
    page.serverSays(optIn({ ...REC_1!, startedAt: '2026-12-14T10:05:01.000Z' }));
    await page.poll();
    expect([page.notice(), page.rows()]).toEqual(['rec-1', []]);
    page.stop();
  });

  it('is not for one that is named long after it', async () => {
    const page = await stayed();
    at('10:25:00');
    page.serverSays(optIn(REC_1));
    await page.poll();
    expect([page.notice(), page.rows()]).toEqual(['rec-1', []]);
    await page.stay();
    expect(page.rows()).toEqual([`rec-1 ${page.connectionId()} stay`]);
    page.stop();
  });

  it('is not for the next recording when the page never heard of the first', async () => {
    const page = await stayed();
    at('10:20:00');
    page.serverSays(optIn(REC_2));
    await word(page, 'rec-2', 'starting', 20, true);
    expect([page.notice(), page.rows()]).toEqual(['rec-2', []]);
    page.stop();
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
});
