// A Stay holds for one visit to the meeting: the next join asks again.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock } from 'bun:test';
import { act, cleanup } from '@testing-library/react';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import {
  beginHostRecordingStart, completeHostRecordingStart, hasRecordingConsent, markRecordingConsented, resetRecordingConsent,
} from '../state/recordingState';
import { alsoBesideCall, makeMeeting, MEETING_ID, OTHER_ID } from './recordingConsentHarness';
import {
  clock, enforced, fakeLivekitClient, FakeRoom, openPage, realLivekitClient, REC_1, REC_2, settle, type Page, type ServerSays,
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

    it(`asks a person who ${name}, before connecting, also when the value is true`, async () => {
      const page = await openPage(enforced(REC_1), true);
      await page.join();
      await page.stay();
      const sent = page.rows();
      await end(page);
      const connects = page.connects();
      await page.join();
      await page.pass(3_000);
      expect([page.state().phase, page.notice(), page.rows(), page.connects() - connects]).toEqual(['consent', 'rec-1', sent, 0]);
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

type Before = 'pre_join' | 'post_join' | 'lobby';

/** Opens the page and brings it to the notice that comes before connecting. */
async function noticeBefore(reason: Before): Promise<Page> {
  const page = await openPage(reason === 'pre_join' ? REC_1 : null, true);
  if (reason === 'lobby') {
    page.admission('waiting');
    await page.poll();
    page.joinFails('meeting_not_admitted');
    await page.join();
    expect(page.state().phase).toBe('waiting');
    page.joinFails(false);
    page.admission('admitted');
  }
  page.serverSays(REC_1);
  await (reason === 'lobby' ? page.poll() : page.join());
  expect([page.state().consentPrompt?.reason, page.notice(), page.connects()]).toEqual([reason, 'rec-1', 0]);
  return page;
}

/** The notice is open, nothing was sent, and nothing connected since `connects`; then Stay lets the person in. */
async function isAskedAndLetIn(page: Page, connects = 0) {
  await page.pass(3_000);
  expect([page.state().phase, page.notice(), page.rows(), page.connects()]).toEqual(['consent', 'rec-1', [], connects]);
  await page.stay();
  await page.pass(3_000);
  expect([page.state().phase, page.live(), page.notice(), page.connects()]).toEqual(['connected', 'mic camera', 'none', connects + 1]);
  expect(page.rows()).toEqual([`rec-1 ${page.connectionId()} stay`]);
}

const isForgotten = (page: Page) => {
  expect([hasRecordingConsent('rec-1'), page.state().session, page.rows()]).toEqual([false, null, []]);
};

describe('forgets the answer when a join does not come about', () => {
  for (const reason of ['pre_join', 'post_join', 'lobby'] as const) {
    it(`keeps it for a join that does (${reason})`, async () => {
      const page = await noticeBefore(reason);
      await isAskedAndLetIn(page);
      page.stop();
    });

    it(`waiting room (${reason})`, async () => {
      const page = await noticeBefore(reason);
      page.admission('waiting');
      await page.poll();
      page.joinFails('meeting_not_admitted');
      await page.stay();
      expect(page.state().phase).toBe('waiting');
      isForgotten(page);
      page.joinFails(false);
      page.admission('admitted');
      await page.poll();
      expect(page.state().consentPrompt?.reason).toBe('lobby');
      await isAskedAndLetIn(page);
      page.stop();
    });

    for (const [name, fails, phase] of [
      ['no answer', true, 'idle'],
      ['locked meeting', 'meeting_locked', 'locked'],
      ['turned away', 'meeting_rejected', 'not_admitted'],
      ['meeting over', 'meeting_ended', 'idle'],
    ] as const) {
      it(`${name} (${reason})`, async () => {
        const page = await noticeBefore(reason);
        page.joinFails(fails);
        await page.stay();
        expect(page.state().phase).toBe(phase);
        isForgotten(page);
        page.joinFails(false);
        await page.join();
        await isAskedAndLetIn(page);
        page.stop();
      });
    }

    it(`no media room (${reason})`, async () => {
      const page = await noticeBefore(reason);
      const refusal = Promise.reject(new Error('no media room'));
      refusal.catch(() => {});
      FakeRoom.connecting = refusal;
      await page.stay();
      expect([page.state().phase, page.live(), page.connects()]).toEqual(['idle', 'nothing', 1]);
      isForgotten(page);
      FakeRoom.connecting = null;
      await page.join();
      await isAskedAndLetIn(page, 1);
      page.stop();
    });
  }

  it('view opened again', async () => {
    const first = await noticeBefore('pre_join');
    first.joinFails(true);
    await first.stay();
    first.stop();
    expect(hasRecordingConsent('rec-1')).toBe(false);
    const page = await openPage(REC_1, true);
    await page.join();
    await isAskedAndLetIn(page);
    page.stop();
  });

  it('declined notice of another recording', async () => {
    const page = await noticeBefore('pre_join');
    page.serverSays(REC_2);
    await page.stay();
    expect([page.state().phase, page.notice(), hasRecordingConsent('rec-1')]).toEqual(['consent', 'rec-2', true]);
    await page.leaveNotice();
    expect([page.state().phase, page.connects()]).toEqual(['idle', 0]);
    isForgotten(page);
    page.stop();
  });

  it('keeps the answer of another open meeting', async () => {
    const page = await noticeBefore('pre_join');
    await page.h.showOther('instant');
    await page.h.joinOther();
    markRecordingConsented('rec-other', OTHER_ID);
    page.joinFails(true);
    await page.stay();
    isForgotten(page);
    expect([page.h.other()!.phase, hasRecordingConsent('rec-other')]).toEqual(['connected', true]);
    page.stop();
  });
});

const endsOnTheWay: [string, (page: Page) => Promise<void> | void][] = [
  ['pressed Leave', (page) => page.leaveRoom()],
  ['went back', (page) => act(async () => { page.state().resetPhase(); })],
  ['opened another meeting', (page) => { page.h.rerenderMeeting(makeMeeting({ id: 'meeting-next' })); }],
  ['closed the view', (page) => page.stop()],
];

describe('forgets the answer when the person gives up the join', () => {
  for (const [name, end] of endsOnTheWay) {
    for (const step of ['answer', 'connection'] as const) {
      it(`${name} (${step})`, async () => {
        const page = await noticeBefore('pre_join');
        const release = page.holdJoin(step);
        await page.pressStay();
        expect([page.state().phase, hasRecordingConsent('rec-1')]).toEqual(['joining', true]);
        const connects = page.connects();
        await end(page);
        isForgotten(page);
        await release();
        await page.pass(3_000);
        expect([page.state().phase === 'connected', page.notice(), page.connects()]).toEqual([false, 'none', connects]);
        if (step === 'connection') expect([page.live(), FakeRoom.last.state]).toEqual(['nothing', 'disconnected']);
        isForgotten(page);
        if (name !== 'closed the view') page.stop();
      });
    }
  }

  it('keeps a late refusal out of the next visit', async () => {
    const page = await noticeBefore('pre_join');
    const release = page.holdJoin('answer');
    await page.pressStay();
    await page.leaveRoom();
    await page.join();
    page.joinFails('meeting_locked');
    await release();
    page.joinFails(false);
    await isAskedAndLetIn(page);
    page.stop();
  });

  it('asks for each join by itself', async () => {
    const page = await noticeBefore('pre_join');
    const release = page.holdJoin('answer');
    await page.pressStay();
    await act(async () => { void page.state().join(); });
    expect(page.state().phase).toBe('consent');
    isForgotten(page);
    await release();
    await isAskedAndLetIn(page);
    page.stop();
  });

  it('follows a connection that is already closed', async () => {
    const page = await noticeBefore('pre_join');
    let cameraIsOn = () => {};
    FakeRoom.cameraOn = new Promise((resolve) => { cameraIsOn = resolve; });
    await page.pressStay();
    await page.ended('PARTICIPANT_REMOVED');
    cameraIsOn();
    await settle();
    expect(page.state().phase).toBe('removed');
    isForgotten(page);
    page.stop();
  });
});

describe('an agreement without a recording id', () => {
  for (const [name, end] of ends) {
    it(`does not hold for the next visit of a person who ${name}`, async () => {
      const page = await openPage(null, false);
      await page.join();
      await page.flag(true);
      expect(page.notice()).toBe('unnamed');
      await page.stay();
      expect(page.notice()).toBe('none');
      await end(page);
      FakeRoom.recordingAtConnect = true;
      await page.join();
      expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
      page.stop();
    });
  }
});

describe('a person who waits in a meeting that is not recorded', () => {
  it('is let in without a press', async () => {
    const page = await openPage(null, false);
    page.admission('waiting');
    await page.poll();
    page.joinFails('meeting_not_admitted');
    await page.join();
    expect([page.state().phase, page.connects()]).toEqual(['waiting', 0]);
    page.joinFails(false);
    page.admission('admitted');
    await page.poll();
    expect([page.state().phase, page.live(), page.notice(), page.connects()]).toEqual(['connected', 'mic camera', 'none', 1]);
    expect(page.rows()).toEqual([]);
    page.stop();
  });

  it('stays out after going back', async () => {
    const page = await openPage(null, false);
    page.admission('waiting');
    await page.poll();
    page.joinFails('meeting_not_admitted');
    await page.join();
    page.joinFails(false);
    page.admission('admitted');
    const release = page.holdJoin('answer');
    await page.poll();
    await act(async () => { page.state().resetPhase(); });
    await release();
    expect([page.state().phase, page.connects()]).toEqual(['idle', 0]);
    page.stop();
  });
});
