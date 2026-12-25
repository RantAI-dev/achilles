// Everything that can change what the page takes to be recorded, while a withdrawal has no answer of the server:
// what goes out then, and what a press on a device does. A new source gets a row here.
import { afterAll, afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { cleanup, screen } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { getDetailFetchedStamp, resetRecordingConsent } from '../state/recordingState';
import { makeActiveRec, MEETING_ID } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); });

const UNTIL_ANSWER = 'Your microphone, camera and screen share stay off until your withdrawal or your Stay has reached the server.';
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const minute = (n: number) => `2026-12-14T10:${String(n).padStart(2, '0')}:00.000Z`;
const event = (type: string, data: object) => ({
  type: 'event',
  event: { id: `ev-${type}-${JSON.stringify(data).length}`, type, occurredAt: minute(40), tenantId: 'org-1', data: { meetingId: MEETING_ID, ...data } },
});
const chatSetting = (isChatEnabled: boolean) => event('meeting.settings_changed', { isChatEnabled });
const meetingStatus = (at: number) =>
  event('meeting.status_changed', { status: 'live', startedAt: minute(0), endedAt: null, endReason: null, updatedAt: minute(at) });

/** The recording that the person agrees to and withdraws from. Its value is true, so the page offers the withdrawal. */
const FIRST = enforced(REC_1);

/** A recording that ran before it. */
const EARLIER = enforced({ ...makeActiveRec('rec-0'), startedAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T09:00:00.000Z' });

/** How the page came to know the recording that the person withdraws from. */
type Known = 'the meeting it fetched names it' | 'only the join answer names it' | 'only a poll names it';
const KNOWN: Known[] = ['the meeting it fetched names it', 'only the join answer names it', 'only a poll names it'];

/** Agreed to rec-1 with microphone and camera on, then a withdrawal that the server did not store. */
async function withdrawalOpen(known: Known): Promise<Page> {
  const fetched = known === 'the meeting it fetched names it';
  // Otherwise the page fetched the meeting before the recording began, and the media room does not say that it records.
  const page = await openPage(fetched ? FIRST : null, fetched);
  // With a poll alone the person was in the meeting before the recording began, and no event about it came.
  if (known === 'only a poll names it') await page.join();
  page.serverSays(FIRST);
  if (known === 'only a poll names it') await page.poll();
  else await page.join();
  await page.stay();
  // A visible page has asked for the meeting again since the join.
  if (fetched) await page.poll();
  expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
  page.withdrawalAnswer(refused);
  await page.withdraw();
  expect([page.live(), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);
  return page;
}

async function cut(page: Page, recording: boolean) {
  await page.cut('resume');
  await page.back({ recording });
  await page.pass(1_000);
}

async function press(page: Page): Promise<string> {
  await page.turn('mic', true);
  await page.turn('camera', true);
  await page.pass(1_000);
  return page.live();
}

/** What the source tells about the recording of the withdrawal. */
type Tells = 'nothing' | 'that it runs' | 'that it is over' | 'that another one runs';

interface Source {
  source: string;
  tells: Tells;
  act: (page: Page) => Promise<void>;
  /** The end comes with the answer after a cut, which gives back what was on as after any cut. */
  givesBack?: true;
}
const BACK = 'Your microphone and camera are on again.';

const SOURCES: Source[] = [
  // What the page writes into its own copy of the meeting.
  { source: 'an event about the chat setting', tells: 'nothing', act: (page) => page.frame(chatSetting(false)) },
  { source: 'an event about the status of the meeting', tells: 'nothing', act: (page) => page.frame(meetingStatus(40)) },
  { source: 'a change by the host whose answer names no recording', tells: 'nothing', act: (page) => page.hostChange(null) },
  { source: 'a change by the host whose answer leaves the recording out', tells: 'nothing', act: (page) => page.hostChange(undefined) },
  { source: 'a change by the host whose answer names it', tells: 'nothing', act: (page) => page.hostChange(FIRST) },
  { source: 'a change by the host whose answer names the recording before it', tells: 'nothing', act: (page) => page.hostChange(EARLIER) },
  { source: 'a change by the host whose answer names a later recording', tells: 'nothing', act: (page) => page.hostChange(REC_2) },
  // The media room.
  { source: 'the media room no longer saying that it records', tells: 'nothing', act: (page) => page.flag(false) },
  {
    source: 'the media room saying again that it records',
    tells: 'nothing',
    act: async (page) => { await page.flag(false); await page.flag(true); },
  },
  // The server.
  { source: 'a poll that names it', tells: 'that it runs', act: (page) => page.poll() },
  { source: 'an event that names it', tells: 'that it runs', act: (page) => page.event('rec-1', 'recording', 5, true) },
  { source: 'a reconnect whose answer names it', tells: 'that it runs', act: (page) => cut(page, true) },
  {
    source: 'a poll that names none',
    tells: 'that it is over',
    act: async (page) => { page.serverSays(null); await page.poll(); },
  },
  {
    source: 'an event that ends it',
    tells: 'that it is over',
    act: async (page) => { page.serverSays(null); await page.event('rec-1', 'processing', 30, true); },
  },
  {
    source: 'a reconnect whose answer names none',
    tells: 'that it is over',
    act: async (page) => { page.serverSays(null); await cut(page, false); },
    givesBack: true,
  },
  {
    source: 'a poll that names none, and then an event about the chat setting',
    tells: 'that it is over',
    act: async (page) => { page.serverSays(null); await page.poll(); await page.frame(chatSetting(false)); },
  },
  {
    source: 'a poll that names none, and then one that names it again',
    tells: 'that it runs',
    act: async (page) => { page.serverSays(null); await page.poll(); page.serverSays(FIRST); await page.poll(); },
  },
  {
    source: 'a poll that names none, and then an event that names it again',
    tells: 'that it runs',
    act: async (page) => { page.serverSays(null); await page.poll(); page.serverSays(FIRST); await page.event('rec-1', 'recording', 6, true); },
  },
  {
    source: 'a reconnect whose answer names it, and a poll that left after that question, names none and arrives last',
    tells: 'that it is over',
    act: async (page) => {
      const answer = page.holdAnswers();
      await page.cut('resume');
      await page.back({ recording: false });
      page.serverSays(null);
      const arrive = await page.pollLeaves();
      await answer();
      await arrive();
    },
    givesBack: true,
  },
  {
    source: 'a poll that names it and arrives after events have ended it and the recording after it',
    tells: 'that it is over',
    act: async (page) => {
      const arrive = await page.pollLeaves();
      page.serverSays(null);
      await page.event('rec-1', 'processing', 30, true);
      await page.event('rec-2', 'recording', 31, true);
      await page.event('rec-2', 'processing', 32, true);
      await arrive();
    },
  },
  {
    source: 'a poll that names another recording',
    tells: 'that another one runs',
    act: async (page) => { page.serverSays(REC_2); await page.poll(); },
  },
  {
    source: 'an event that names another recording',
    tells: 'that another one runs',
    act: async (page) => { page.serverSays(REC_2); await page.event('rec-2', 'recording', 31); },
  },
];

describe('while a withdrawal has no answer of the server', () => {
  for (const known of KNOWN) {
    for (const { source, tells, act, givesBack } of SOURCES) {
      const stillRuns = tells === 'nothing' || tells === 'that it runs';
      const outcome = stillRuns ? 'nothing goes out, also after a press' : tells === 'that it is over' ? 'a press turns a device on' : 'the next notice asks';
      it(`and ${known}, ${source} tells ${tells}: ${outcome}`, async () => {
        const page = await withdrawalOpen(known);
        await act(page);
        await page.pass(1_000);
        if (stillRuns) {
          expect([page.live(), page.notice()]).toEqual(['nothing', 'none']);
          expect([await press(page), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);
          expect(screen.getByTestId('effective-id').textContent).toBe('rec-1');
        } else if (tells === 'that it is over') {
          expect([page.live(), page.notice()]).toEqual([givesBack ? 'mic camera' : 'nothing', 'none']);
          expect([await press(page), page.line()]).toEqual(['mic camera', givesBack ? BACK : '']);
          expect(screen.getByTestId('effective-active').textContent).toBe('false');
        } else {
          expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
          expect(await press(page)).toBe('nothing');
          await page.stay();
          await page.pass(1_000);
          expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
        }
        page.stop();
      });
    }
  }
});

describe('a meeting that the page fetched before the recording began', () => {
  it('ends no recording when it arrives after the events that named it, nor when the page writes into it later', async () => {
    const page = await openPage(null, false);
    await page.join();
    const arrive = await page.pollLeaves();
    page.serverSays(FIRST);
    await page.event('rec-1', 'recording', 5, true);
    expect(page.notice()).toBe('rec-1');
    await page.stay();
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.withdrawalAnswer(refused);
    await page.withdraw();
    expect(page.live()).toBe('nothing');

    // The host stops the recording, and the page says that the devices wait for its end.
    page.serverSays(enforced(makeActiveRec('rec-1', 'stopping', minute(9))));
    await page.event('rec-1', 'stopping', 9, true);
    await arrive();
    expect(page.live()).toBe('nothing');
    await page.frame(chatSetting(false));
    await page.frame(meetingStatus(41));
    await page.pass(1_000);
    expect([page.live(), await press(page)]).toEqual(['nothing', 'nothing']);
    expect(screen.getByTestId('effective-id').textContent).toBe('rec-1');
    page.stop();
  });

  it('keeps the devices off when the server and the media room name the recording after such a write', async () => {
    const page = await withdrawalOpen('only the join answer names it');
    await page.frame(chatSetting(false));
    await page.poll();
    await page.flag(true);
    await page.pass(1_000);
    await page.turn('share', true);
    expect([await press(page), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);
    page.stop();
  });
});

describe('a recording that the server names again after an answer that named none', () => {
  it('turns off what came back at that answer, and brings it back when the Stay is stored', async () => {
    const page = await withdrawalOpen('the meeting it fetched names it');
    await cut(page, true);
    page.serverSays(null);
    await page.poll();
    await page.flag(false);
    await page.pass(1_000);
    expect(page.live()).toBe('mic camera');

    page.serverSays(FIRST);
    await page.poll();
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);
    expect([await press(page), page.state().consentControls.canStay]).toEqual(['nothing', true]);
    page.stop();
  });

  it('turns the devices off while the withdrawal has no answer, and the answer brings them back', async () => {
    const page = await openPage(FIRST, true);
    await page.join();
    await page.stay();
    const answer = page.holdWithdrawal();
    await page.withdraw();
    page.serverSays(null);
    await page.poll();
    expect(page.live()).toBe('mic camera');

    page.serverSays(FIRST);
    await page.poll();
    await page.pass(1_000);
    expect([page.live(), await press(page), page.line()]).toEqual(['nothing', 'nothing', UNTIL_ANSWER]);
    await answer();
    await page.pass(1_000);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});

describe('a recording that only a poll has named', () => {
  /** In the meeting with microphone and camera on before rec-1 began. A poll names it, and its notice turns the devices off. */
  async function noticeOpen(): Promise<Page> {
    const page = await openPage(null, false);
    await page.join();
    expect(page.live()).toBe('mic camera');
    page.serverSays(REC_1);
    await page.poll();
    await page.pass(1_000);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-1']);
    return page;
  }
  const shown = () => screen.getByTestId('effective-id').textContent;

  it('keeps its notice and the devices off when a change by the host has an answer that names none', async () => {
    const page = await noticeOpen();
    await page.hostChange(null);
    await page.pass(1_000);
    expect([page.live(), page.notice(), shown()]).toEqual(['nothing', 'rec-1', 'rec-1']);
    // The page's copy names the recording as before, and the last fetched meeting is still its last answer.
    const copy = page.h.qc.getQueryData<{ activeRecording?: { id: string } | null }>(meetingKeys.detail(0, MEETING_ID));
    expect([copy?.activeRecording?.id, getDetailFetchedStamp(0, MEETING_ID)?.fromFetchStart]).toEqual(['rec-1', true]);
    expect(await press(page)).toBe('nothing');
    page.stop();
  });

  it('keeps a withdrawal open when a change by the host has an answer that names the recording before it', async () => {
    const page = await openPage(null, false);
    await page.join();
    page.serverSays(FIRST);
    await page.poll();
    await page.stay();
    page.serverSays(enforced(REC_2));
    await page.poll();
    expect(page.notice()).toBe('rec-2');
    await page.stay();
    page.withdrawalAnswer(refused);
    await page.withdraw();
    expect([page.live(), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);

    await cut(page, true);
    await page.hostChange(FIRST);
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', UNTIL_ANSWER]);
    expect([await press(page), shown()]).toEqual(['nothing', 'rec-2']);
    page.stop();
  });

  it('stays shown when a meeting that names none is put into the copy by hand, until a poll names none', async () => {
    const page = await noticeOpen();
    await page.copyWritten(null);
    await page.pass(1_000);
    expect([page.live(), page.notice(), shown()]).toEqual(['nothing', 'rec-1', 'rec-1']);

    page.serverSays(null);
    await page.poll();
    await page.pass(1_000);
    expect([page.live(), page.notice(), screen.getByTestId('effective-active').textContent]).toEqual(['mic camera', 'none', 'false']);
    page.stop();
  });
});

describe('when the media room begins to say that it records between a question of the page and its answer', () => {
  const ANSWERS: [string, typeof REC_1 | null, string][] = [['names the recording', REC_1, 'rec-1'], ['names none', null, 'unnamed']];
  for (const [what, says, notice] of ANSWERS) {
    it(`the notice opens and the devices go off, when the answer ${what}`, async () => {
      const page = await openPage(null, false);
      await page.join();
      expect(page.live()).toBe('mic camera');
      page.serverSays(says);
      const answer = page.holdAnswers();
      await page.cut('resume');
      await page.back({ recording: false });
      await page.flag(true);
      await answer();
      await page.pass(1_000);
      expect([page.live(), page.notice()]).toEqual(['nothing', notice]);
      expect(await press(page)).toBe('nothing');
      page.stop();
    });
  }
});

describe('a change by the host, when the page has no copy of the meeting', () => {
  it('leaves out what its answer tells about a recording', async () => {
    const page = await openPage(null, false);
    const key = meetingKeys.detail(0, MEETING_ID);
    page.h.qc.removeQueries({ queryKey: key });
    await page.hostChange(REC_2);
    const copy = page.h.qc.getQueryData<object>(key);
    expect([copy !== undefined, copy && 'activeRecording' in copy]).toEqual([true, false]);
    page.stop();
  });
});
