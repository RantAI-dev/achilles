// Devices that the page turns on again by itself: only what the person still wants, and always with a line that says so.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RecordingConsentControls } from '../RecordingConsentControls';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import type { RecordingConsentControlsState } from '../state/useRecordingConsentSend';
import { createHarness, makeMeeting } from './recordingConsentHarness';
import {
  clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const BOTH = 'Your microphone and camera are on again.';
const MIC = 'Your microphone is on again.';
const CAMERA = 'Your camera is on again.';

async function joined(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  expect(page.live()).toBe('mic camera');
  return page;
}

/** Each opens a page whose devices the page has turned off, and answers with what brings them back. */
const places: [string, () => Promise<{ page: Page; bring: () => Promise<void> }>][] = [
  ['a notice that moves on to a recording whose value is true', async () => {
    const page = await joined();
    await page.event('rec-1', 'recording', 2, false);
    page.serverSays(enforced(REC_2));
    return { page, bring: () => page.event('rec-2', 'recording', 20, true) };
  }],
  ...([['no recording', null], ['a recording whose value is true', enforced(REC_1)]] as [string, ServerSays][]).map(
    ([name, says]): (typeof places)[number] => [`an answer after a cut that names ${name}`, async () => {
      const page = await joined();
      page.serverSays(says);
      const answer = page.holdAnswers();
      await page.cut('resume');
      await page.back({ recording: false });
      return { page, bring: async () => { await answer(); } };
    }]
  ),
  ['an answer after a cut that came after a failed request', async () => {
    const page = await joined();
    page.serverFails(true);
    await page.cut('resume');
    await page.back({ recording: false });
    return { page, bring: async () => { page.serverFails(false); await page.pass(5_000); } };
  }],
];

describe('devices that come back by themselves', () => {
  for (const [name, open] of places) {
    it(`come back with a line that is read out: ${name}`, async () => {
      const { page, bring } = await open();
      expect(page.live()).toBe('nothing');
      await bring();
      expect([page.live(), page.line(), page.announced()]).toEqual(['mic camera', BOTH, BOTH]);
      await page.pass(10_000);
      expect([page.live(), page.line()]).toEqual(['mic camera', '']);
      page.stop();
    });

    for (const [off, rest, line] of [['mic', 'camera', CAMERA], ['camera', 'mic', MIC]] as const) {
      it(`leave a device off that the person switched off since (${off}): ${name}`, async () => {
        const { page, bring } = await open();
        await page.turn(off, false);
        await bring();
        expect([page.live(), page.line()]).toEqual([rest, line]);
        page.stop();
      });
    }
  }

  it('leave the camera off that the person switches off while the microphone is on its way', async () => {
    for (const [, open] of places) {
      const { page, bring } = await open();
      let micIsOn = () => {};
      FakeRoom.micOn = new Promise<void>((resolve) => { micIsOn = resolve; });
      await bring();
      expect(page.live()).toBe('nothing');
      await page.turn('camera', false);
      micIsOn();
      await settle();
      expect([page.live(), page.line()]).toEqual(['mic', MIC]);
      page.stop();
      cleanup();
      reset();
    }
  });

  it('leave a device off that went off by itself while the page waited for the answer', async () => {
    let answer = () => {};
    const waits = new Promise<void>((resolve) => { answer = resolve; });
    const meeting = makeMeeting();
    const h = createHarness({
      meeting, connectionId: 'PA_1', onGetMeeting: async () => { await waits; return meeting; },
    });
    const opening = h.openSocket();
    await settle();
    await opening;
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await settle();
    const session = h.getLastSession()!;
    await act(async () => { session.emitPatch({ reconnectEpoch: 1 }); });
    // The browser ends the microphone, not a button of the page.
    await act(async () => { session.emitPatch({}, { micOn: false }); });
    answer();
    await settle();
    expect([session.micCalls, session.getSnapshot().participants[0]!.cameraOn]).toEqual([[], true]);
    h.stop();
  });

  it('say nothing when the person had none on', async () => {
    const { page, bring } = await places[0]![1]();
    for (const device of ['mic', 'camera'] as const) await page.turn(device, false);
    await bring();
    expect([page.live(), page.line()]).toEqual(['nothing', '']);
    page.stop();
  });

  it('say nothing when the next cut has begun before the camera is on', async () => {
    const page = await openPage(null, false, true);
    await page.join();
    page.serverHolds(false);
    let cameraIsOn = () => {};
    await page.cut('resume');
    FakeRoom.cameraOn = new Promise<void>((resolve) => { cameraIsOn = resolve; });
    await page.back({ recording: false });
    expect(page.live()).toBe('mic');
    await page.cut('resume');
    cameraIsOn();
    await settle();
    expect([page.live(), page.line()]).toEqual(['mic camera', '']);
    page.stop();
  });

  it('say nothing after Stay, which is a press by the person', async () => {
    const page = await joined();
    await page.event('rec-1', 'recording', 2, false);
    await page.stay();
    expect([page.live(), page.line()]).toEqual(['mic camera', '']);
    page.stop();
  });

  it('are no longer named once one of them goes off', async () => {
    const { page, bring } = await places[0]![1]();
    await bring();
    expect(page.line()).toBe(BOTH);
    await page.turn('mic', false);
    expect([page.live(), page.line()]).toEqual(['camera', '']);
    page.stop();
  });
});

describe('the place of the line', () => {
  it('is on the page before the line is, so that a screen reader hears of the change', () => {
    const controls = (devicesBack: { mic: boolean; camera: boolean } | null) => ({
      canWithdraw: false, isWithdrawing: false, withdrawFailure: null, stayLine: null, isStoring: false,
      afterWithdrawal: false, roomCheck: null, devicesBack, withdraw: () => {}, retryStay: () => {},
    }) as RecordingConsentControlsState;
    const view = render(<RecordingConsentControls controls={controls(null)} />);
    const region = view.container.querySelector('[aria-live="polite"]');
    expect(region === null).toBe(false);
    expect(region?.textContent).toBe('');
    view.rerender(<RecordingConsentControls controls={controls({ mic: true, camera: false })} />);
    expect(view.container.querySelector('[aria-live="polite"]') === region).toBe(true);
    expect(region?.contains(screen.getByText(MIC))).toBe(true);
  });
});
