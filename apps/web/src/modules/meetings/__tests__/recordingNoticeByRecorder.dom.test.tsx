// What the recording notice does with the devices, by the value of `isOptIn` of its recording.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import {
  agreedToRec1, clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const OFF = 'Your microphone, camera and screen share are off until you choose Stay.';
const LEFT_OUT = 'The others in the meeting can hear and see you. You are not in the recording until you choose Stay.';

/** The text of the open notice. */
function noticeText(page: Page): string {
  const view = render(<RecordingConsentDialog prompt={page.state().consentPrompt} onStay={() => {}} onLeave={() => {}} />);
  const text = screen.getByRole('alertdialog').textContent ?? '';
  view.unmount();
  return text;
}
const saysOff = (page: Page) => [noticeText(page).includes(OFF), noticeText(page).includes(LEFT_OUT)];

/** In a meeting without a recording, with every device on. */
async function allOn(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.turn('share', true);
  return page;
}

/** The room has said that it is recording and nothing has named the recording. */
async function unnamedNotice(): Promise<Page> {
  const page = await allOn();
  await page.flag(true);
  expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
  return page;
}

const toldBy = {
  frame: (page: Page, value: boolean) => page.event('rec-1', 'recording', 2, value),
  fetch: async (page: Page, value: boolean) => { page.serverSays(value ? enforced(REC_1) : REC_1); await page.poll(); },
};

describe('a recording whose value is false or missing', () => {
  for (const [value, name] of [[false, 'false'], [null, 'missing']] as const) {
    it(`turns everything off at the first and at a later recording while the value is ${name}`, async () => {
      const page = await allOn();
      for (const [id, at] of [['rec-1', 2], ['rec-2', 20]] as const) {
        await page.event(id, 'recording', at, value);
        expect([page.live(), page.notice()]).toEqual(['nothing', id]);
        await page.stay();
        expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
        await page.turn('share', true);
        expect(page.live()).toBe('mic camera share');
      }
      page.stop();
    });
  }
});

describe('a recording whose value is true', () => {
  it('turns nothing off at the first and at a later recording', async () => {
    const page = await allOn();
    for (const [id, at] of [['rec-1', 2], ['rec-2', 20]] as const) {
      await page.event(id, 'recording', at, true);
      await page.flag(true);
      expect([page.live(), page.notice()]).toEqual(['mic camera share', id]);
      await page.stay();
      expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera share', 'none', '']);
    }
    page.stop();
  });

  it('lets the person turn a device on while the notice is open', async () => {
    const page = await openPage(null, false);
    await page.join();
    for (const device of ['mic', 'camera'] as const) await page.turn(device, false);
    await page.event('rec-1', 'recording', 2, true);
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
    expect([page.live(), page.notice()]).toEqual(['mic camera share', 'rec-1']);
    await page.turn('camera', false);
    await page.stay();
    expect(page.live()).toBe('mic share');
    page.stop();
  });

  it('leaves the page behind the notice in reach only while the devices may be used', () => {
    const ui = (leftOutUntilStay: boolean) => (
      <>
        <button type="button">Microphone</button>
        <RecordingConsentDialog
          prompt={{ recordingId: 'rec-1', reason: 'live_start', willEnableMic: false, willEnableCamera: false, screenShareStopped: false, leftOutUntilStay }}
          onStay={() => {}}
          onLeave={() => {}}
        />
      </>
    );
    const view = render(ui(true));
    expect(screen.queryByRole('button', { name: 'Microphone' }) === null).toBe(false);
    expect(screen.queryByRole('button', { name: 'Stay' }) === null).toBe(false);
    view.unmount();
    render(ui(false));
    expect(screen.queryByRole('button', { name: 'Microphone' }) === null).toBe(true);
    expect(screen.queryByRole('button', { name: 'Stay' }) === null).toBe(false);
  });

  for (const roomIsRecording of [true, false]) {
    it(`asks before the join of a running recording, and turns the chosen devices on with Stay (room flag ${roomIsRecording ? 'up' : 'down'})`, async () => {
      const page = await openPage(enforced(REC_1), roomIsRecording);
      await page.join();
      expect([page.connects(), page.notice(), page.state().phase]).toEqual([0, 'rec-1', 'consent']);
      await page.stay();
      expect([page.live(), page.notice(), page.state().phase]).toEqual(['mic camera', 'none', 'connected']);
      expect(page.rows()).toEqual([`rec-1 ${page.connectionId()} stay`]);
      page.stop();
    });
  }

  it('asks again after a withdrawal and leaves the devices as they are', async () => {
    const page = await openPage(enforced(REC_1), true);
    await page.join();
    await page.stay();
    await page.turn('camera', false);
    await page.turn('share', true);
    act(() => { page.state().consentControls.withdraw(); });
    await settle();
    expect([page.live(), page.notice()]).toEqual(['mic share', 'rec-1']);
    expect(page.rows().slice(-1)).toEqual([`rec-1 ${page.connectionId()} withdraw`]);
    page.stop();
  });
});

// The first word about a recording comes from the server when the host starts it, before anything records, and has the
// value. Here the page has missed that word, so the devices went off for this notice, and only Stay gives them back.
describe('a value that comes after the notice', () => {
  for (const how of ['frame', 'fetch'] as const) {
    for (const value of [true, false]) {
      it(`leaves the devices off until Stay when the first ${how} says ${value}`, async () => {
        const page = await unnamedNotice();
        await toldBy[how](page, value);
        expect([page.live(), page.sending(), page.notice(), saysOff(page)]).toEqual(['nothing', 'nothing', 'rec-1', [true, false]]);
        await page.stay();
        expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
        await page.turn('share', true);
        expect(page.live()).toBe('mic camera share');
        page.stop();
      });
    }
  }

  it('leaves them off when a frame has named the recording without the value and a fetch says true', async () => {
    const page = await allOn();
    await page.event('rec-1', 'recording', 1, null);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.serverSays(enforced({ ...REC_1!, updatedAt: '2026-12-14T10:01:00.000Z' }));
    await page.poll();
    await page.turn('mic', true);
    expect([page.live(), page.notice(), saysOff(page)]).toEqual(['nothing', 'rec-1', [true, false]]);
    await page.stay();
    expect(page.live()).toBe('mic camera');
    page.stop();
  });

  it('gives back with Stay only what the person had on', async () => {
    const page = await openPage(null, false);
    await page.join();
    await page.turn('camera', false);
    await page.flag(true);
    await toldBy.frame(page, true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect(page.live()).toBe('mic');
    page.stop();
  });

  it('leaves the devices off until Stay after joining a room that was recording before the page knew it', async () => {
    const page = await openPage(null, true);
    await page.join();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
    await toldBy.frame(page, true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('gives a device back with Stay that is still on its way off', async () => {
    const page = await allOn();
    let release = () => {};
    FakeRoom.cameraOff = new Promise((resolve) => { release = resolve; });
    await page.flag(true);
    await toldBy.frame(page, true);
    FakeRoom.cameraOff = null;
    release();
    await settle();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});

describe('the value of an earlier recording', () => {
  it('does not count for a recording that only the room reports', async () => {
    const page = await allOn();
    await page.event('rec-1', 'recording', 2, true);
    await page.flag(true);
    await page.stay();
    await page.event('rec-1', 'processing', 10, true);
    await page.flag(false);
    await page.poll();
    expect(page.live()).toBe('mic camera share');
    await page.flag(true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
    page.stop();
  });

  for (const [value, name] of [[false, 'false'], [null, 'missing']] as const) {
    it(`does not count for the next one whose value is ${name}, also while its own notice is open`, async () => {
      const page = await allOn();
      await page.event('rec-1', 'recording', 2, true);
      expect([page.live(), page.notice()]).toEqual(['mic camera share', 'rec-1']);
      await page.event('rec-2', 'recording', 20, value);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      expect(saysOff(page)).toEqual([true, false]);
      await page.turn('camera', true);
      expect(page.live()).toBe('nothing');
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  it('does not hold the devices for the next one either', async () => {
    const page = await allOn();
    await page.event('rec-1', 'recording', 2, false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 20, true);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-2']);
    page.stop();
  });

  it('gives them back when the next one has the value true while the notice of one with false is open', async () => {
    const page = await allOn();
    await page.event('rec-1', 'recording', 2, false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 20, true);
    expect([page.live(), page.notice(), saysOff(page)]).toEqual(['mic camera', 'rec-2', [false, true]]);
    page.stop();
  });

  it('holds them until Stay when the next one says false first and true later', async () => {
    const page = await agreedToRec1();
    await page.event('rec-2', 'recording', 20, false);
    expect(page.live()).toBe('nothing');
    page.serverSays(enforced(REC_2));
    await page.event('rec-2', 'recording', 21, true);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('the text of the notice', () => {
  it('says that the devices are off until Stay when the value is false or missing', async () => {
    for (const value of [false, null]) {
      const page = await allOn();
      await page.event('rec-1', 'recording', 2, value);
      expect(saysOff(page)).toEqual([true, false]);
      page.stop();
      cleanup();
      reset();
    }
  });

  it('says who hears and sees the person, and that they are not in the recording, when it is true', async () => {
    const page = await allOn();
    await page.event('rec-1', 'recording', 2, true);
    expect(saysOff(page)).toEqual([false, true]);
    expect(noticeText(page)).not.toMatch(/will turn on|screen share was stopped/);
    page.stop();
  });

  it('does not change with a value that comes late', async () => {
    const page = await unnamedNotice();
    expect(saysOff(page)).toEqual([true, false]);
    await toldBy.frame(page, true);
    expect(saysOff(page)).toEqual([true, false]);
    page.stop();
  });
});
