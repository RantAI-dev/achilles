// Which word about a recording counts for the devices: the one that came after the join, after the last cut and
// after the room last said that it stopped recording.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { RecordingConsentDialog } from '../RecordingConsentDialog';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent, subscribeRecordingState } from '../state/recordingState';
import {
  clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page, type ServerSays,
} from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const HOWS = ['resume', 'restart'] as const;
const FLAGS = [true, false] as const;
const flagName = (up: boolean) => `room flag ${up ? 'up' : 'down'}`;

/** In the meeting with the notice of rec-1 open and the devices on. */
async function noticeOpen(hold?: boolean): Promise<Page> {
  const page = await openPage(null, false, hold);
  await page.join();
  page.serverSays(enforced(REC_1));
  await page.event('rec-1', 'recording', 1, true);
  await page.flag(true);
  expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-1']);
  return page;
}

async function cutAndBack(page: Page, how: (typeof HOWS)[number], recording: boolean) {
  await page.cut(how);
  await page.back({ recording, newConnection: how === 'restart' });
}

function saysDevicesAreOff(page: Page): boolean {
  const view = render(<RecordingConsentDialog prompt={page.state().consentPrompt} onStay={() => {}} onLeave={() => {}} />);
  const text = screen.getByRole('alertdialog').textContent ?? '';
  view.unmount();
  return text.includes('Your microphone, camera and screen share are off until you choose Stay.');
}

describe('a reconnect with a notice open or a recording known', () => {
  for (const how of HOWS) {
    for (const up of FLAGS) {
      it(`waits for the answer although the server asks for no hold (${how}, ${flagName(up)})`, async () => {
        const page = await noticeOpen(false);
        page.serverSays(REC_2);
        const answer = page.holdAnswers();
        await cutAndBack(page, how, up);
        await page.pass(3_000);
        for (const device of ['mic', 'camera', 'share'] as const) await page.turn(device, true);
        expect([page.liveAtReport(), page.live()]).toEqual(['nothing', 'nothing']);
        expect(saysDevicesAreOff(page)).toBe(true);
        await answer();
        expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
        await page.stay();
        expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
        page.stop();
      });
    }

    it(`waits when a recording that was known has ended during the cut (${how})`, async () => {
      const page = await openPage(REC_1, true, false);
      await page.join();
      await page.stay();
      const answer = page.holdAnswers();
      await page.cut(how);
      await page.event('rec-1', 'processing', 10, false);
      page.serverSays(null);
      await page.back({ recording: false, newConnection: how === 'restart' });
      expect([page.liveAtReport(), page.live()]).toEqual(['nothing', 'nothing']);
      await answer();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('the answer to the join', () => {
  it('counts more than what an earlier fetch named', async () => {
    const page = await openPage(enforced(REC_1), true);
    page.serverSays(null);
    await page.join();
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
    page.serverSays(REC_2);
    await page.poll();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('opens no notice for a recording that it does not name while the room is not recording', async () => {
    const page = await openPage(enforced(REC_1), false);
    page.serverSays(null);
    await page.join();
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('leaves the devices off until Stay when a later fetch names the recording with the value true', async () => {
    const page = await openPage(null, true);
    await page.join();
    page.serverSays(enforced(REC_1));
    await page.poll();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('a room that stops and starts recording again', () => {
  for (const how of ['frame', 'fetch'] as const) {
    it(`turns the devices off until Stay, also when a new ${how} names the recording`, async () => {
      const page = await noticeOpen();
      await page.flag(false);
      expect(page.live()).toBe('mic camera');
      await page.flag(true);
      expect(page.live()).toBe('nothing');
      expect(saysDevicesAreOff(page)).toBe(true);
      await page.turn('camera', true);
      expect(page.live()).toBe('nothing');
      if (how === 'frame') await page.event('rec-1', 'recording', 5, true);
      else await page.poll();
      expect([page.live(), page.notice(), saysDevicesAreOff(page)]).toEqual(['nothing', 'rec-1', true]);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }
});

describe('a word without the value after the room stopped and records again', () => {
  for (const [name, value] of [['missing', null], ['false', false]] as const) {
    it(`keeps the devices off until Stay, also when a later one says true (frame, value ${name})`, async () => {
      const page = await noticeOpen();
      await page.flag(false);
      await page.flag(true);
      await page.event('rec-1', 'recording', 5, value);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
      expect(saysDevicesAreOff(page)).toBe(true);
      await page.turn('camera', true);
      expect(page.live()).toBe('nothing');
      await page.event('rec-1', 'recording', 6, true);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });
  }

  it('keeps the devices off until Stay, also when a later one says true (fetch, value missing)', async () => {
    const page = await noticeOpen();
    await page.flag(false);
    await page.flag(true);
    page.serverSays({ ...REC_1!, isConsentEnforced: undefined as unknown as boolean, isOptIn: undefined as unknown as boolean });
    await page.poll();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    page.serverSays(enforced(REC_1));
    await page.poll();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('changes nothing while the word before it still counts', async () => {
    const page = await noticeOpen();
    await page.event('rec-1', 'recording', 5, null);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'rec-1']);
    expect(saysDevicesAreOff(page)).toBe(false);
    page.stop();
  });
});

describe('a room that stops recording while the notice is open', () => {
  /** The room has stopped, and the server has not said anything about it yet. */
  async function stopped() {
    const page = await noticeOpen();
    await page.turn('share', true);
    const before = FakeRoom.timesOff;
    await page.flag(false);
    await page.pass(3_000);
    return { page, seen: () => [page.live(), page.notice(), page.line(), FakeRoom.timesOff - before] };
  }

  it('leaves every device on, also a running screen share', async () => {
    const { page, seen } = await stopped();
    expect(seen()).toEqual(['mic camera share', 'rec-1', '', 0]);
    expect(saysDevicesAreOff(page)).toBe(false);
    page.stop();
  });

  for (const how of ['frame', 'fetch'] as const) {
    it(`closes the notice and leaves every device on when a ${how} says that the recording ended`, async () => {
      const { page, seen } = await stopped();
      page.serverSays(null);
      if (how === 'frame') await page.event('rec-1', 'processing', 5, true);
      else await page.poll();
      await page.pass(3_000);
      expect(seen()).toEqual(['mic camera share', 'none', '', 0]);
      page.stop();
    });
  }

  it('leaves every device on in the next recording when a frame names it before the room records', async () => {
    const { page, seen } = await stopped();
    await page.event('rec-1', 'processing', 5, true);
    await page.event('rec-2', 'starting', 20, true);
    await page.flag(true);
    expect(seen()).toEqual(['mic camera share', 'rec-2', '', 0]);
    page.stop();
  });

  it('turns the devices off when the room records again, and keeps them off when it stops again', async () => {
    const { page } = await stopped();
    await page.flag(true);
    expect(page.live()).toBe('nothing');
    await page.flag(false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    expect(saysDevicesAreOff(page)).toBe(true);
    page.stop();
  });
});

describe('a room that starts recording after the recording was named', () => {
  it('leaves every device on, also a running screen share', async () => {
    const page = await openPage(null, false);
    await page.join();
    await page.turn('share', true);
    const before = FakeRoom.timesOff;
    await page.event('rec-1', 'starting', 2, true);
    await page.flag(true);
    await page.pass(3_000);
    expect([page.live(), page.notice(), FakeRoom.timesOff - before]).toEqual(['mic camera share', 'rec-1', 0]);
    page.stop();
  });
});

describe('the answer after a reconnect', () => {
  it('opens the notice for its own recording while the page still draws the meeting from before', async () => {
    const page = await openPage(REC_1, true);
    await page.join();
    await page.stay();
    page.serverSays(REC_2);
    const drawn = page.drawsLate();
    await cutAndBack(page, 'resume', false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await drawn();
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    expect(page.rows().at(-1)).toContain('rec-2');
    page.stop();
  });

  const others: [string, ServerSays, string][] = [
    ['another recording that leaves the person out until Stay', enforced(REC_2), 'rec-2'],
    ['no recording', null, 'none'],
  ];
  for (const [name, says, notice] of others) {
    it(`sends no Stay for the recording before the cut while the page still draws it: ${name}`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      const before = page.rows();
      expect(before).toHaveLength(1);
      page.serverSays(says);
      const drawn = page.drawsLate();
      await page.cut('restart');
      await page.back({ recording: says !== null, newConnection: true });
      expect(page.rows()).toEqual(before);
      await drawn();
      expect([page.rows(), page.notice()]).toEqual([before, notice]);
      page.stop();
    });
  }

  for (const up of FLAGS) {
    it(`replaces the open notice, and one Stay is enough (${flagName(up)})`, async () => {
      const page = await noticeOpen();
      page.serverSays(REC_2);
      await cutAndBack(page, 'resume', up);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      await page.stay();
      expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
      page.stop();
    });

    it(`leaves no moment in which a device can be turned on before its notice is open (${flagName(up)})`, async () => {
      const page = await openPage(REC_1, true);
      await page.join();
      await page.stay();
      await page.turn('camera', false);
      page.serverSays(REC_2);
      const answer = page.holdAnswers();
      await cutAndBack(page, 'resume', up);
      const session = page.state().session!;
      const seen: string[] = [];
      const stopSession = session.subscribe(() => { seen.push(page.live()); });
      let presses = 0;
      // The store reports the answer while the page is still taking it in, before anything is drawn.
      const stopStore = subscribeRecordingState(() => {
        presses += 1;
        if (presses <= 3) void session.setCamera(true);
      });
      await answer();
      stopStore();
      stopSession();
      expect(presses > 0).toBe(true);
      expect(seen.filter((live) => live !== 'nothing')).toEqual([]);
      expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
      await page.stay();
      expect(page.live()).toBe('mic camera');
      page.stop();
    });
  }
});

describe('the notice while the page waits for the answer', () => {
  for (const what of ['poll', 'flag'] as const) {
    it(`says that the devices are off, also after a ${what}`, async () => {
      const page = await noticeOpen();
      const answer = page.holdAnswers();
      await cutAndBack(page, 'resume', true);
      if (what === 'poll') await page.poll();
      else for (const up of [false, true]) await page.flag(up);
      await settle();
      expect([page.live(), page.notice(), saysDevicesAreOff(page)]).toEqual(['nothing', 'rec-1', true]);
      await answer();
      // The room has stopped and records again since that answer left, so it says nothing any more.
      if (what === 'flag') {
        await page.poll();
        expect([page.live(), page.notice(), saysDevicesAreOff(page)]).toEqual(['nothing', 'rec-1', true]);
      } else expect([page.live(), page.notice(), saysDevicesAreOff(page)]).toEqual(['mic camera', 'rec-1', false]);
      page.stop();
    });
  }
});
