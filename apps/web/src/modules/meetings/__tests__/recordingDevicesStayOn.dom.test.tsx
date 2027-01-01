// Devices stay on while the recording notice is open, and the person is not in the recording until they choose Stay.
// Whoever joins is asked before a device is on. The recordings here are as the server sends them, without a way to take an answer back.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { buildConsentPrompt } from '../state/recordingConsentFlow';
import { fitNoticeToRecorder } from '../state/recordingNoticeDevices';
import { resetRecordingConsent } from '../state/recordingState';
import {
  clock, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const optIn = (says: ServerSays): ServerSays => says && { ...says, isOptIn: true };
const named = (page: Page, id: string, status: 'starting' | 'recording', at: number, isOptIn: boolean | null = true) =>
  page.event(id, status, at, isOptIn, isOptIn === null ? null : false);

async function allOn(): Promise<Page> {
  const page = await openPage(null, false);
  await page.join();
  await page.turn('share', true);
  return page;
}

/** In the meeting with every device on, and the notice of rec-1 is open. */
async function asked(): Promise<Page> {
  const page = await allOn();
  page.serverSays(optIn(REC_1));
  await named(page, 'rec-1', 'starting', 1);
  await page.flag(true);
  await named(page, 'rec-1', 'recording', 2);
  return page;
}

function notice(page: Page) {
  const view = render(<RecordingConsentDialog prompt={page.state().consentPrompt} onStay={() => {}} onLeave={() => {}} />);
  const text = screen.getByRole('alertdialog').textContent ?? '';
  view.unmount();
  return text;
}
const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent);
const connection = (page: Page) => [page.live(), page.sending(), page.notice()];
const ALL = 'mic camera share';

describe('a recording that starts while the person is in the meeting', () => {
  it('stops no device, not for a moment, and sends an answer only with Stay', async () => {
    const page = await asked();
    expect(connection(page)).toEqual([ALL, ALL, 'rec-1']);
    expect([FakeRoom.timesOff, page.sendingAtNotice(), page.rows()]).toEqual([0, ALL, []]);
    await page.pass(60_000);
    expect([...connection(page), page.rows()]).toEqual([ALL, ALL, 'rec-1', []]);
    await page.stay();
    expect([...connection(page), page.rows()]).toEqual([ALL, ALL, 'none', [`rec-1 ${page.connectionId()} stay`]]);
    expect([FakeRoom.timesOff, page.line()]).toEqual([0, '']);
    page.stop();
  });

  it('says that the person is not in the recording until Stay, and how long they are in it after that', async () => {
    const page = await asked();
    const text = notice(page);
    expect(text).toContain('You are not in the recording until you choose Stay.');
    expect(text).toContain('If you stay, you are recorded until you leave or the recording ends.');
    expect(text).not.toMatch(/are off until|will turn on|was stopped/);
    page.stop();
  });

  it('offers no way to take the answer back, before Stay and after it', async () => {
    const page = await asked();
    expect([page.state().consentControls.canWithdraw, buttons().filter((name) => /withdraw/i.test(name ?? ''))]).toEqual([false, []]);
    await page.stay();
    await page.pass(6_000);
    expect([page.state().consentControls.canWithdraw, buttons().filter((name) => /withdraw/i.test(name ?? ''))]).toEqual([false, []]);
    page.stop();
  });

  it('stops everything in the moment of Leave, also while the client is still turning the devices off', async () => {
    const page = await asked();
    const held = Promise.withResolvers<void>();
    FakeRoom.micOff = held.promise; FakeRoom.cameraOff = held.promise; FakeRoom.shareOff = held.promise;
    let leaving!: Promise<unknown>;
    await act(async () => { leaving = page.state().declineConsent(); await Promise.resolve(); });
    expect([page.sending(), page.rows()]).toEqual(['nothing', []]);
    await act(async () => { held.resolve(); await Promise.resolve(); });
    await page.pass(6_000);
    await act(async () => { await leaving; });
    expect([page.state().phase, page.sending(), page.rows()]).toEqual(['idle', 'nothing', []]);
    page.stop();
  });
});

describe('an event without the value, as another program sends it, while the notice is open', () => {
  for (const status of ['recording', 'stopping'] as const) {
    it(`turns no device off (${status})`, async () => {
      const page = await asked();
      await page.event('rec-1', status, 3, null);
      expect([...connection(page), FakeRoom.timesOff]).toEqual([ALL, ALL, 'rec-1', 0]);
      page.stop();
    });
  }

  it('turns no device on', async () => {
    const page = await allOn();
    await named(page, 'rec-1', 'recording', 2, false);
    expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-1']);
    await page.event('rec-1', 'recording', 3, null);
    expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-1']);
    page.stop();
  });

  it('turns the devices off when it is the first word about a recording, and a yes after it does not turn them on', async () => {
    const page = await allOn();
    await named(page, 'rec-1', 'recording', 2, null);
    page.serverSays(optIn(REC_1));
    await named(page, 'rec-1', 'recording', 3);
    await page.pass(6_000);
    await page.poll();
    const tracks = () => (['microphone', 'camera', 'screen_share'] as const).map((source) => page.history(source).filter(Boolean).length);
    const before = tracks();
    for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
    expect([...connection(page), tracks()]).toEqual(['nothing', 'nothing', 'rec-1', before]);
    await page.stay();
    expect(connection(page)).toEqual(['mic camera', 'mic camera', 'none']);
    page.stop();
  });
});

describe('a person who joins during a recording', () => {
  for (const flag of [true, false]) {
    it(`is asked before a device is on, and again after leaving without an answer (room flag ${flag ? 'up' : 'down'})`, async () => {
      const page = await openPage(optIn(REC_1), flag);
      for (const isFirst of [true, false]) {
        await page.join();
        expect([page.connects(), page.state().phase, page.notice()]).toEqual([0, 'consent', 'rec-1']);
        // Not even the server knows yet of somebody who has not answered.
        expect(page.state().consentPrompt?.reason).toBe('pre_join');
        expect(notice(page)).toContain('Your microphone, camera and screen share are off until you choose Stay.');
        if (isFirst) await page.leaveNotice();
      }
      await page.stay();
      expect([...connection(page), page.rows()]).toEqual(['mic camera', 'mic camera', 'none', [`rec-1 ${page.connectionId()} stay`]]);
      page.stop();
    });
  }

  it('is asked when only the answer to the join names the recording', async () => {
    const page = await openPage(null, false);
    page.serverSays(optIn(REC_1));
    await page.join();
    expect([page.connects(), page.state().phase, page.notice()]).toEqual([0, 'consent', 'rec-1']);
    page.stop();
  });

  it('is asked again on coming back into the meeting after leaving it during the notice', async () => {
    const page = await asked();
    await page.leaveNotice();
    const before = page.connects();
    await page.join();
    expect([page.connects() - before, page.state().phase, page.notice()]).toEqual([0, 'consent', 'rec-1']);
    page.stop();
  });

  /** The recording starts between Join and the room. */
  async function startedMeanwhile(): Promise<Page> {
    const page = await openPage(null, true);
    const connected = page.holdJoin('connection');
    let joining!: Promise<void>;
    await act(async () => { joining = page.state().join({ micOn: true, cameraOn: true }); await Promise.resolve(); });
    await settle();
    page.serverSays(optIn(REC_1));
    await named(page, 'rec-1', 'starting', 1);
    await connected();
    await act(async () => { await joining; });
    return page;
  }

  it('is asked before a device is on when the recording starts while the connection is being made', async () => {
    const page = await startedMeanwhile();
    expect([...connection(page), page.history('microphone').filter(Boolean)]).toEqual(['nothing', 'nothing', 'rec-1', []]);
    await named(page, 'rec-1', 'recording', 2);
    await page.poll();
    expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-1']);
    await page.stay();
    expect(connection(page)).toEqual(['mic camera', 'mic camera', 'none']);
    page.stop();
  });

  for (const how of ['resume', 'restart'] as const) {
    it(`keeps the devices off until Stay when the connection is cut before the answer (${how})`, async () => {
      const page = await startedMeanwhile();
      await page.cut(how);
      await page.back({ recording: true, newConnection: how === 'restart' });
      await page.pass(6_000);
      expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-1']);
      await page.stay();
      await page.pass(2_000);
      expect(connection(page)).toEqual(['mic camera', 'mic camera', 'none']);
      page.stop();
    });
  }
});

describe('a reconnect in the same page', () => {
  for (const how of ['resume', 'restart'] as const) {
    it(`before the answer: microphone and camera go on after the check, and the notice is still open (${how})`, async () => {
      const page = await asked();
      const answer = page.holdAnswers();
      await page.cut(how);
      await page.back({ recording: true, newConnection: how === 'restart' });
      await page.pass(1_000);
      await answer();
      await page.pass(3_000);
      expect([page.live(), page.notice(), page.rows()]).toEqual(['mic camera', 'rec-1', []]);
      expect(notice(page)).toContain('You are not in the recording until you choose Stay.');
      await page.stay();
      expect([page.live(), ...page.rows()]).toEqual(['mic camera', `rec-1 ${page.connectionId()} stay`]);
      page.stop();
    });
  }

  it('an open notice gets its devices back from the answer after a cut, and from nothing when they went off for the notice', () => {
    const open = buildConsentPrompt('rec-1', 'live_start', { leftOutUntilStay: true });
    const afterNo = (isWaiting: boolean) => fitNoticeToRecorder(fitNoticeToRecorder(open, 'rec-1', false, isWaiting), 'rec-1', true, false);
    expect([afterNo(true).leftOutUntilStay, afterNo(false).leftOutUntilStay]).toEqual([true, false]);
  });

  it('before the answer to a notice that turned the devices off: they stay off', async () => {
    const page = await allOn();
    await named(page, 'rec-1', 'recording', 2, null);
    page.serverSays(optIn(REC_1));
    await page.cut();
    await page.back({ recording: true, newConnection: true });
    await page.pass(6_000);
    expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-1']);
    page.stop();
  });

  it('after Stay: the answer goes out again for the new connection', async () => {
    const page = await asked();
    await page.stay();
    const first = page.connectionId();
    await page.cut();
    await page.back({ recording: true, newConnection: true });
    await page.pass(3_000);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    expect(page.rows()).toEqual([`rec-1 ${first} stay`, `rec-1 ${page.connectionId()} stay`]);
    page.stop();
  });

  it('with a recording that started during the cut: the person is in the meeting, so the devices go on beside the notice', async () => {
    const page = await allOn();
    page.serverSays(optIn(REC_1));
    await page.cut();
    await page.back({ recording: true, newConnection: true });
    await page.pass(3_000);
    expect([page.live(), page.notice(), page.rows()]).toEqual(['mic camera', 'rec-1', []]);
    page.stop();
  });
});

describe('two recordings behind each other', () => {
  it('asks for the second one too, and stops nothing at either', async () => {
    const page = await asked();
    await page.stay();
    page.serverSays(optIn(REC_2));
    await named(page, 'rec-2', 'starting', 20);
    expect([...connection(page), FakeRoom.timesOff]).toEqual([ALL, ALL, 'rec-2', 0]);
    await page.stay();
    expect(page.rows()).toEqual(['rec-1', 'rec-2'].map((id) => `${id} ${page.connectionId()} stay`));
    page.stop();
  });

  it('takes nothing from the first when that one turned the devices off: beside the notice of the second they are on', async () => {
    const page = await allOn();
    await named(page, 'rec-1', 'recording', 2, false);
    expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-1']);
    page.serverSays(optIn(REC_2));
    await named(page, 'rec-2', 'starting', 20);
    await page.pass(3_000);
    expect([...connection(page), page.rows()]).toEqual(['mic camera', 'mic camera', 'rec-2', []]);
    expect(notice(page)).toContain('You are not in the recording until you choose Stay.');
    page.stop();
  });

  it('takes nothing from the yes of the first when the second has no value', async () => {
    const page = await asked();
    await named(page, 'rec-2', 'starting', 20, null);
    expect(connection(page)).toEqual(['nothing', 'nothing', 'rec-2']);
    page.stop();
  });
});
