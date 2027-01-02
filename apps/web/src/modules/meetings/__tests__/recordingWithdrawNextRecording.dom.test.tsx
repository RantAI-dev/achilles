// The devices when a recording ends around a withdrawal from it: with or without an answer, a cut and a next recording.
import { afterAll, afterEach, beforeEach, describe, expect, it as test, jest, mock, setSystemTime } from 'bun:test';
import { cleanup } from '@testing-library/react';
import { ApiError } from '../../../api/errors';
import { resetRecordingConsentSend } from '../state/recordingConsentSend';
import { resetRecordingConsent } from '../state/recordingState';
import { alsoBesideCall, makeActiveRec } from './recordingConsentHarness';
import { clock, enforced, fakeLivekitClient, openPage, realLivekitClient, REC_1, REC_2, settle, type Page } from './recordingRoomHarness';

mock.module('livekit-client', fakeLivekitClient);
afterAll(() => { mock.module('livekit-client', () => realLivekitClient); });

const it = alsoBesideCall(test);
const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(() => { jest.useFakeTimers(); clock.advance = (ms) => { jest.advanceTimersByTime(ms); }; reset(); });
afterEach(() => { cleanup(); reset(); jest.useRealTimers(); setSystemTime(); });

const ALL = 'mic camera share';
const UNTIL_ANSWER = 'Your microphone, camera and screen share stay off until your withdrawal or your Stay has reached the server.';
const UNTIL_END =
  'Your microphone, camera and screen share stay off until your withdrawal has reached the server or the recording has ended.';
const COULD_NOT_ASK = 'Could not check whether this meeting is being recorded, so your device stays off. Please try again.';
const SHARE_STOPPED = 'Your screen share was stopped and will need to be started again.';
const refused = () => { throw new ApiError({ status: 409, code: 'conflict', message: 'refused' }); };
const unreachable = () => { throw new Error('offline'); };

/** Where the withdrawal from the first recording stands when that recording ends. */
type Withdrawal = 'has no answer' | 'waits for its next try' | 'was not stored' | 'is stored';
type Next = 'no recording' | 'a recording with the value true' | 'a recording with the value false';

/** From here the server keeps each withdrawal until the returned function is called for its recording. */
function keepWithdrawals(page: Page) {
  const kept: Array<{ id: string; answer: (how?: () => never) => void }> = [];
  page.withdrawalAnswer((call) => new Promise((resolve, reject) => {
    kept.push({
      id: call.path.split('/')[5]!,
      answer: (how) => {
        try { how?.(); resolve({ ...call, decidedAt: '2026-12-14T10:00:00.000Z' }); } catch (err) { reject(err); }
      },
    });
  }));
  return async (id: string, how?: () => never) => {
    for (const one of kept.filter((k) => k.id === id)) {
      kept.splice(kept.indexOf(one), 1);
      one.answer(how);
    }
    await settle();
  };
}

/** Agreed to rec-1, whose value is true, with every device on; then the withdrawal as the row says. */
async function withdrawnFromFirst(withdrawal: Withdrawal) {
  const page = await openPage(enforced(REC_1), true);
  await page.join();
  await page.stay();
  await page.turn('share', true);
  expect([page.live(), page.notice()]).toEqual([ALL, 'none']);
  if (withdrawal === 'waits for its next try') page.withdrawalAnswer(unreachable);
  if (withdrawal === 'was not stored') page.withdrawalAnswer(refused);
  const answer = withdrawal === 'has no answer' ? keepWithdrawals(page) : null;
  await page.withdraw();
  return { page, answer: answer ?? keepWithdrawals(page) };
}

async function cut(page: Page, recording: boolean) {
  await page.cut('resume');
  await page.back({ recording });
  await page.pass(1_000);
}

async function firstEnds(page: Page, next: Next) {
  if (next === 'no recording') {
    page.serverSays(null);
    await page.event('rec-1', 'processing', 30, true);
    await page.flag(false);
    await page.poll();
  } else {
    const isTrue = next === 'a recording with the value true';
    page.serverSays(isTrue ? enforced(REC_2) : REC_2);
    await page.event('rec-2', 'recording', 31, isTrue);
  }
  await page.pass(1_000);
}

const withoutShare = (live: string) => live.replace(/ ?share/, '') || 'nothing';

interface Row {
  withdrawal: Withdrawal;
  wasCut: boolean;
  next: Next;
  /** What goes out once the first recording is over. */
  atEnd: string;
  /** What goes out after Stay for the next recording. */
  afterStay?: string;
}

const row = (withdrawal: Withdrawal, wasCut: boolean, next: Next, atEnd: string, afterStay?: string): Row =>
  ({ withdrawal, wasCut, next, atEnd, afterStay });
const NONE: Next = 'no recording';
const TRUE: Next = 'a recording with the value true';
const FALSE: Next = 'a recording with the value false';

const ROWS: Row[] = [
  // No device went off for it, so none has to come back.
  row('has no answer', false, NONE, ALL),
  row('has no answer', false, TRUE, ALL, ALL),
  row('has no answer', false, FALSE, 'nothing', 'mic camera'),
  // The cut turned the devices off: they come back as after any cut, unless a notice for the next recording is there.
  row('has no answer', true, NONE, 'mic camera'),
  row('has no answer', true, TRUE, 'nothing', 'nothing'),
  row('has no answer', true, FALSE, 'nothing', 'mic camera'),
  // The first try turned the devices off, and no line said that the end gives them back.
  row('waits for its next try', false, NONE, 'nothing'),
  row('waits for its next try', false, TRUE, 'nothing', 'nothing'),
  row('waits for its next try', false, FALSE, 'nothing', 'mic camera'),
  row('waits for its next try', true, NONE, 'mic camera'),
  row('waits for its next try', true, TRUE, 'nothing', 'nothing'),
  row('waits for its next try', true, FALSE, 'nothing', 'mic camera'),
  row('was not stored', false, NONE, 'nothing'),
  row('was not stored', false, TRUE, 'nothing', 'nothing'),
  row('was not stored', false, FALSE, 'nothing', 'mic camera'),
  row('was not stored', true, NONE, 'mic camera'),
  row('was not stored', true, TRUE, 'nothing', 'nothing'),
  row('was not stored', true, FALSE, 'nothing', 'mic camera'),
  // The answer has dealt with the withdrawal, so the end of the recording changes nothing.
  row('is stored', false, NONE, ALL),
  row('is stored', false, TRUE, ALL, ALL),
  row('is stored', false, FALSE, 'nothing', 'mic camera'),
  row('is stored', true, NONE, 'mic camera'),
  row('is stored', true, TRUE, 'mic camera', 'mic camera'),
  row('is stored', true, FALSE, 'nothing', 'mic camera'),
];

describe('when a recording ends and the withdrawal from it', () => {
  for (const { withdrawal, wasCut, next, atEnd, afterStay } of ROWS) {
    const name = `${withdrawal}, ${wasCut ? 'after a cut' : 'with no cut'}, and ${next} follows`;
    it(`${name}: ${atEnd} goes out${afterStay ? `, and ${afterStay} after Stay` : ''}`, async () => {
      const { page, answer } = await withdrawnFromFirst(withdrawal);
      const isOpen = withdrawal !== 'is stored';
      if (wasCut) {
        await cut(page, true);
        expect(page.live()).toBe(isOpen ? 'nothing' : 'mic camera');
      }
      await firstEnds(page, next);
      expect([page.live(), page.notice()]).toEqual([atEnd, next === NONE ? 'none' : 'rec-2']);
      let live = atEnd;
      if (afterStay) {
        await page.stay();
        await page.pass(1_000);
        expect([page.live(), page.notice()]).toEqual([afterStay, 'none']);
        live = afterStay;
      }

      if (next === TRUE) {
        // A withdrawal from the next recording holds the buttons, whatever became of the one before it.
        if (live.includes('camera')) await page.turn('camera', false);
        if (live.includes('share')) await page.turn('share', false);
        live = live.includes('mic') ? 'mic' : 'nothing';
        await page.withdraw();
        await page.turn('camera', true);
        await page.turn('share', true);
        expect(page.live()).toBe(live);
      }
      // What the server says about the first withdrawal after the end changes nothing.
      await answer('rec-1', withdrawal === 'has no answer' ? refused : undefined);
      await page.pass(1_000);
      expect(page.live()).toBe(live);
      if (next === TRUE) {
        await cut(page, true);
        expect(page.live()).toBe('nothing');
        await answer('rec-2');
        await page.pass(1_000);
        expect([page.live(), page.notice()]).toEqual([live, 'rec-2']);
      } else {
        // A later cut brings back what was on, and nothing that an earlier one turned off.
        await cut(page, next !== NONE);
        await page.pass(1_000);
        expect(page.live()).toBe(withoutShare(live));
      }
      page.stop();
    });
  }
});

/** How the page learns that the first recording is over. */
type End = 'an event said that it ended' | 'a poll named no recording' | 'another recording took its place';
const ENDS: End[] = ['an event said that it ended', 'a poll named no recording', 'another recording took its place'];
const OPEN: Withdrawal[] = ['has no answer', 'waits for its next try', 'was not stored'];
const LATER_AT = '2026-12-14T10:40:00.000Z';

/** Nothing records any more, and the person has microphone and camera on. */
async function firstIsOver(page: Page, end: End) {
  if (end === 'an event said that it ended') await firstEnds(page, NONE);
  if (end === 'another recording took its place') {
    await firstEnds(page, TRUE);
    await page.stay();
    await page.pass(1_000);
  }
  if (end !== 'an event said that it ended') {
    page.serverSays(null);
    await page.flag(false);
    await page.poll();
    await page.pass(1_000);
  }
  await page.turn('share', false);
  await page.turn('mic', true);
  await page.turn('camera', true);
  expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', '']);
}

describe('when a later recording runs before the server has named it', () => {
  for (const withdrawal of OPEN) {
    for (const end of ENDS) {
      const name = `and the withdrawal from the first ${withdrawal}, after ${end}`;
      it(`${name}: Stay turns on what was on, the buttons work and no line stands`, async () => {
        const { page, answer } = await withdrawnFromFirst(withdrawal);
        await firstIsOver(page, end);

        await page.flag(true);
        await page.pass(1_000);
        expect([page.live(), page.notice()]).toEqual(['nothing', 'unnamed']);
        await page.stay();
        await page.pass(1_000);
        expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', '']);
        await page.turn('camera', false);
        await page.turn('camera', true);
        expect(page.live()).toBe('mic camera');

        // What the server says about the first withdrawal is about a recording that is over.
        await answer('rec-1', withdrawal === 'has no answer' ? refused : undefined);
        await page.pass(1_000);
        expect([page.live(), page.line()]).toEqual(['mic camera', '']);

        const later = end === 'another recording took its place' ? 'rec-3' : 'rec-2';
        page.serverSays({ ...makeActiveRec(later, 'recording', LATER_AT), sessionNumber: 3, startedAt: LATER_AT });
        await page.poll();
        await page.pass(1_000);
        // The Stay was given before the recording had a name, so the page asks about this one.
        expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', later, '']);
        await page.stay();
        await page.pass(1_000);
        await page.turn('camera', false);
        await page.turn('camera', true);
        expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', '']);
        page.stop();
      });
    }
  }
});

describe('when the page hears of the end before the media room does, and the withdrawal has no answer', () => {
  it('a cut right after it brings back what was on', async () => {
    const { page } = await withdrawnFromFirst('has no answer');
    page.serverSays(null);
    await page.event('rec-1', 'processing', 30, true);
    expect([page.live(), page.notice()]).toEqual([ALL, 'none']);
    await cut(page, false);
    expect(page.live()).toBe('mic camera');
    page.stop();
  });
});

describe('when the server cannot be asked as the end of the recording is about to give the devices back', () => {
  it('they stay off as the line says, also after a later cut, until the person turns them on', async () => {
    const { page } = await withdrawnFromFirst('has no answer');
    await cut(page, true);
    expect(page.live()).toBe('nothing');
    page.serverFails(true);
    await page.event('rec-1', 'processing', 30, true);
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['nothing', COULD_NOT_ASK]);
    // A meeting that the page writes into its own copy is no answer of the server.
    await page.hostChange(enforced(REC_1));
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['nothing', COULD_NOT_ASK]);
    // Another event about the recording that is over does not tell what is recorded now.
    await page.event('rec-1', 'processing', 31, true);
    expect([page.live(), page.line()]).toEqual(['nothing', COULD_NOT_ASK]);

    page.serverFails(false);
    page.serverSays(null);
    await cut(page, false);
    expect(page.live()).toBe('nothing');
    await page.turn('mic', true);
    expect(page.live()).toBe('mic');
    page.stop();
  });
});

describe('when the page asks the server as the end of the recording is about to give the devices back', () => {
  /** A withdrawal with no answer, and a cut that turned the devices off. */
  async function withdrawnAndCut() {
    const { page } = await withdrawnFromFirst('has no answer');
    await cut(page, true);
    expect(page.live()).toBe('nothing');
    return page;
  }

  it('and the answer names a next recording, the Stay of its notice turns on what was on', async () => {
    const page = await withdrawnAndCut();
    // The notice opens with the answer that names the next recording, before the page draws the meeting of that answer.
    const draw = page.drawsLate();
    page.serverSays(REC_2);
    await page.event('rec-1', 'processing', 30, true);
    await page.pass(1_000);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await draw();
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'rec-2', '']);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('and a notice for a next recording opens before that question fails, its Stay turns on what was on', async () => {
    const page = await withdrawnAndCut();
    const answer = page.holdAnswers();
    page.serverFails(true);
    await page.event('rec-1', 'processing', 30, true);
    page.serverFails(false);
    page.serverSays(REC_2);
    await page.event('rec-2', 'recording', 31, false);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await answer();
    await page.pass(1_000);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['mic camera', 'none', SHARE_STOPPED]);
    page.stop();
  });
});

describe('the line that a device stays off because the server could not be asked', () => {
  it('goes when the media room no longer says that it records and the person turns a device on', async () => {
    const { page } = await withdrawnFromFirst('has no answer');
    await cut(page, true);
    page.serverFails(true);
    await page.event('rec-1', 'processing', 30, true);
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['nothing', COULD_NOT_ASK]);

    await page.flag(false);
    await page.turn('mic', true);
    expect([page.live(), page.line()]).toEqual(['mic', SHARE_STOPPED]);
    page.stop();
  });

  it('goes when the media room stops saying that it records and says it again before the page draws', async () => {
    const { page } = await withdrawnFromFirst('has no answer');
    await cut(page, true);
    page.serverFails(true);
    await page.event('rec-1', 'processing', 30, true);
    await page.pass(1_000);
    expect([page.live(), page.line()]).toEqual(['nothing', COULD_NOT_ASK]);

    // The room records anew, so the page asks, as it does when it draws between the two.
    await page.flag(false, true);
    expect([page.live(), page.line(), page.notice()]).toEqual(['nothing', '', 'unnamed']);
    page.stop();
  });

  it('goes with the next answer of the server, also when the clock of the computer has gone back since', async () => {
    const { page } = await withdrawnFromFirst('has no answer');
    await cut(page, true);
    page.serverFails(true);
    await page.event('rec-1', 'processing', 30, true);
    await page.pass(1_000);
    expect(page.line()).toBe(COULD_NOT_ASK);

    setSystemTime(new Date(Date.now() - 60_000));
    page.serverFails(false);
    page.serverSays(null);
    await page.poll();
    expect([page.live(), page.line()]).toEqual(['nothing', SHARE_STOPPED]);
    page.stop();
  });
});

describe('Stay on a notice from the moment the page connected, when the server cannot be asked', () => {
  it('leaves the devices off as the line says, also after a later cut', async () => {
    const page = await openPage(null, true);
    await page.join();
    expect(page.notice()).toBe('unnamed');
    await page.event('rec-1', 'recording', 5);
    await page.event('rec-1', 'processing', 30);
    page.serverFails(true);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', COULD_NOT_ASK]);

    page.serverFails(false);
    await cut(page, false);
    expect(page.live()).toBe('nothing');
    page.stop();
  });

  it('ends that line when an event names a next recording', async () => {
    const page = await openPage(null, true);
    await page.join();
    await page.event('rec-1', 'recording', 5);
    await page.event('rec-1', 'processing', 30);
    page.serverFails(true);
    await page.stay();
    await page.pass(1_000);
    expect(page.line()).toBe(COULD_NOT_ASK);

    await page.event('rec-2', 'recording', 31, true);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'rec-2', '']);
    page.stop();
  });
});

describe('when the page has said that the devices wait for the end of the recording', () => {
  /** A withdrawal that was not stored, and then the host stops the recording. */
  async function waitsForTheEnd() {
    const { page } = await withdrawnFromFirst('was not stored');
    page.serverSays({ ...makeActiveRec('rec-1', 'stopping', '2026-12-14T10:09:00.000Z'), isConsentEnforced: true, isOptIn: true });
    await page.event('rec-1', 'stopping', 9, true);
    await page.poll();
    expect([page.live(), page.line()]).toEqual(['nothing', UNTIL_END]);
    return page;
  }

  it('the end gives microphone and camera back when no recording follows', async () => {
    const page = await waitsForTheEnd();
    await firstEnds(page, NONE);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });

  it('a recording with the value true that follows at once keeps them off, and its Stay turns none on', async () => {
    const page = await waitsForTheEnd();
    await firstEnds(page, TRUE);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice(), page.line()]).toEqual(['nothing', 'none', '']);
    await cut(page, true);
    expect(page.live()).toBe('nothing');
    page.stop();
  });

  it('a recording with the value false that follows at once names them, and its Stay turns them on', async () => {
    const page = await waitsForTheEnd();
    await firstEnds(page, FALSE);
    expect([page.live(), page.notice()]).toEqual(['nothing', 'rec-2']);
    await page.stay();
    await page.pass(1_000);
    expect([page.live(), page.notice()]).toEqual(['mic camera', 'none']);
    page.stop();
  });
});

describe('an answer about the withdrawal from a recording that is over', () => {
  it('leaves alone the devices and the line of a withdrawal from the recording that runs now', async () => {
    const { page, answer } = await withdrawnFromFirst('has no answer');
    await firstEnds(page, TRUE);
    await page.stay();
    await page.withdraw();
    await answer('rec-2', unreachable);
    expect([page.live(), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);
    await answer('rec-1');
    expect([page.live(), page.line()]).toEqual(['nothing', UNTIL_ANSWER]);
    await page.turn('camera', true);
    expect(page.live()).toBe('nothing');
    page.stop();
  });
});
