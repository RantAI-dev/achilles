// What a fetched meeting tells about a recording, and how old the word that nothing runs may be.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { ActiveRecordingResponse } from '../../../api/clients/meetingRecordings';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { createSessionConsentState } from '../state/recordingConsentFlow';
import { createLivekitRunTracker, isServerNoneTooOld } from '../state/recordingConsentRunTracker';
import { createRoomAnswers, noteJoinAnswer } from '../state/recordingRoomAnswer';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getMonotonicRecording, markDetailFetchStarted, markDetailFetchSucceeded,
  markDetailSetData, nextRecordingClockSeq, recordRecordingChange, resetRecordingConsent,
} from '../state/recordingState';

const MEETING_ID = 'meeting-1';
const minute = (n: number) => `2026-12-14T10:${String(n).padStart(2, '0')}:00.000Z`;
const REC_1: ActiveRecordingResponse = {
  id: 'rec-1', sessionNumber: 1, status: 'recording', startedBy: 'host-1', startedAt: minute(0), updatedAt: minute(0), isConsentEnforced: true, isOptIn: true,
};

beforeEach(resetRecordingConsent);
afterEach(resetRecordingConsent);

/** The page asks for the meeting and gets this answer. Answers with the stamp of that question. */
function fetched(says: ActiveRecordingResponse | null) {
  markDetailFetchStarted(0, MEETING_ID);
  markDetailFetchSucceeded(0, MEETING_ID, undefined, says);
  return getDetailFetchedStamp(0, MEETING_ID)!;
}
/** An event about the recording arrives. */
const told = (status: 'recording' | 'processing', at: number, recording = REC_1) =>
  recordRecordingChange(0, {
    ...recording, meetingId: MEETING_ID, recordingId: recording.id, status, updatedAt: minute(at),
    endedAt: status === 'processing' ? minute(at) : null, endReason: status === 'processing' ? 'stopped' : null,
  });
/** The recording before rec-1, and the one after it. */
const REC_0: ActiveRecordingResponse = { ...REC_1, id: 'rec-0', startedAt: '2026-12-14T09:00:00.000Z', updatedAt: '2026-12-14T09:00:00.000Z' };
const REC_2: ActiveRecordingResponse = { ...REC_1, id: 'rec-2', sessionNumber: 2, startedAt: minute(20), updatedAt: minute(20) };
const kept = () => getMonotonicRecording(0, MEETING_ID);
/** The recording that the page shows when its copy of the meeting names `named`. */
const shown = (named: ActiveRecordingResponse | null) =>
  getEffectiveActiveRecording(
    { id: MEETING_ID, kind: 'instant', updatedAt: minute(0), activeRecording: named }, 0, false, null, getDetailFetchedStamp(0, MEETING_ID)
  ).recordingId;

describe('a fetched meeting that names a recording', () => {
  it('is kept as an event about that recording is, from the time it was asked for', () => {
    const stamp = fetched(REC_1);
    expect([kept()?.id, kept()?.receivedSeq]).toEqual(['rec-1', stamp.seq]);
    // A meeting that names none and was put into the copy by hand ends nothing.
    markDetailSetData(0, MEETING_ID);
    expect(shown(null)).toBe('rec-1');
  });

  it('ends with a meeting that was asked for later and names none', () => {
    fetched(REC_1);
    fetched(null);
    expect(shown(null)).toBe(null);
  });

  it('leaves alone what an event said after the question had left', () => {
    markDetailFetchStarted(0, MEETING_ID);
    told('recording', 0);
    const receivedSeq = kept()?.receivedSeq;
    markDetailFetchSucceeded(0, MEETING_ID, undefined, REC_1);
    expect(kept()?.receivedSeq).toBe(receivedSeq);
  });

  it('does not bring back a recording that an event has ended since the question left', () => {
    markDetailFetchStarted(0, MEETING_ID);
    told('processing', 5);
    markDetailFetchSucceeded(0, MEETING_ID, undefined, REC_1);
    expect([kept()?.status, shown(REC_1)]).toEqual(['processing', null]);
  });

  it('is kept when an event about a recording that is over came after the question had left', () => {
    markDetailFetchStarted(0, MEETING_ID);
    told('processing', 1, REC_0);
    markDetailFetchSucceeded(0, MEETING_ID, undefined, REC_1);
    expect([kept()?.id, shown(null)]).toEqual(['rec-1', 'rec-1']);
  });

  it('does not replace a later recording that an event has named since the question left', () => {
    markDetailFetchStarted(0, MEETING_ID);
    told('recording', 20, REC_2);
    markDetailFetchSucceeded(0, MEETING_ID, undefined, REC_1);
    expect([kept()?.id, shown(REC_1)]).toEqual(['rec-2', 'rec-2']);
  });

  // The times come from the server's clock, which can stand still for two of them or go back.
  it.each([['the same start', minute(0)], ['an earlier start', '2026-12-14T09:59:00.000Z']])(
    'does not replace a recording with %s that an event has named since the question left',
    (_start, startedAt) => {
      const other = { ...REC_2, startedAt, updatedAt: startedAt };
      markDetailFetchStarted(0, MEETING_ID);
      recordRecordingChange(0, { ...other, meetingId: MEETING_ID, recordingId: other.id, endedAt: null, endReason: null });
      markDetailFetchSucceeded(0, MEETING_ID, undefined, REC_1);
      expect(kept()?.id).toBe('rec-2');
    }
  );

  it('does not bring back a recording that an event has ended a second time since the question left', () => {
    told('processing', 5);
    const again = { ...REC_1, updatedAt: minute(6) };
    fetched(again);
    expect(shown(again)).toBe('rec-1');
    told('processing', 7);
    told('recording', 20, REC_2);
    told('processing', 25, REC_2);
    expect(shown(again)).toBe(null);
  });

  describe('when events have ended that recording and the one after it since the question left', () => {
    beforeEach(() => {
      markDetailFetchStarted(0, MEETING_ID);
      told('processing', 5);
      told('recording', 20, REC_2);
      told('processing', 25, REC_2);
      markDetailFetchSucceeded(0, MEETING_ID, undefined, REC_1);
    });

    it('does not bring it back', () => {
      expect([kept()?.id, shown(REC_1)]).toEqual(['rec-2', null]);
    });

    it('does not bring it back from a copy of the meeting that was written by hand', () => {
      markDetailSetData(0, MEETING_ID);
      expect(shown(REC_1)).toBe(null);
    });

    it('shows it again when a meeting that was asked for after those events names it', () => {
      fetched(REC_1);
      expect(shown(REC_1)).toBe('rec-1');
    });
  });
});

const NOT_ENFORCED = { ...REC_1, isConsentEnforced: false, isOptIn: false };

describe('a meeting that the page asked for by itself and that names a recording', () => {
  /** The page asks for the meeting now. The answer arrives when the returned function is called. */
  function asks() {
    let arrive: (meeting: MeetingDetail) => void = () => {};
    const transport = { request: () => new Promise((resolve) => { arrive = resolve; }) } as unknown as Transport;
    const queryClient = new QueryClient();
    const consent = createSessionConsentState();
    const meeting = () => queryClient.getQueryData<MeetingDetail>(meetingKeys.detail(0, MEETING_ID));
    const answers = createRoomAnswers({
      transport, queryClient, consent, meetingId: MEETING_ID, epoch: () => 0, meeting,
      detailFetched: () => getDetailFetchedStamp(0, MEETING_ID),
    });
    consent.roomCheck.answers = answers;
    const asking = answers.askAgain();
    return async (says: ActiveRecordingResponse) => {
      arrive({ id: MEETING_ID, kind: 'instant', updatedAt: minute(0), participants: [], activeRecording: says } as unknown as MeetingDetail);
      await asking;
    };
  }

  it('ends with a poll that left after that question and names none, also when the poll arrives after the answer', async () => {
    const answer = asks();
    markDetailFetchStarted(0, MEETING_ID);
    await answer(REC_1);
    expect(shown(REC_1)).toBe('rec-1');
    markDetailFetchSucceeded(0, MEETING_ID, undefined, null);
    expect(shown(null)).toBe(null);
  });

  it('leaves alone what an event said about that recording after the question had left', async () => {
    const answer = asks();
    told('recording', 0);
    await answer(NOT_ENFORCED);
    expect(kept()?.isConsentEnforced).toBe(true);
  });
});

describe('a join answer that names a recording', () => {
  const asks = () => ({ atMs: Date.now(), seq: nextRecordingClockSeq() });

  it('is kept from the time it was asked for', () => {
    const asked = asks();
    nextRecordingClockSeq();
    noteJoinAnswer(0, MEETING_ID, { activeRecording: REC_1 }, asked);
    expect([kept()?.id, kept()?.receivedSeq]).toEqual(['rec-1', asked.seq]);
  });

  it('leaves alone what an event said about that recording after the question had left', () => {
    const asked = asks();
    told('recording', 0);
    noteJoinAnswer(0, MEETING_ID, { activeRecording: NOT_ENFORCED }, asked);
    expect(kept()?.isConsentEnforced).toBe(true);
  });

  it('is kept when an event about a recording that is over came after the question had left', () => {
    const asked = asks();
    told('processing', 1, REC_0);
    noteJoinAnswer(0, MEETING_ID, { activeRecording: REC_1 }, asked);
    expect(kept()?.id).toBe('rec-1');
  });

  it('does not bring back a recording that events have ended, with the one after it, since the question left', () => {
    const asked = asks();
    told('processing', 5);
    told('recording', 20, REC_2);
    told('processing', 25, REC_2);
    noteJoinAnswer(0, MEETING_ID, { activeRecording: REC_1 }, asked);
    expect([kept()?.id, shown(null)]).toEqual(['rec-2', null]);
  });

  it('has nothing to ask about when an event has ended that recording since the question left', () => {
    const asked = asks();
    told('processing', 5);
    expect(noteJoinAnswer(0, MEETING_ID, { activeRecording: REC_1 }, asked)).toBe(null);
  });

  it('is asked about when that recording ended before the question left', () => {
    told('processing', 5);
    expect(noteJoinAnswer(0, MEETING_ID, { activeRecording: REC_1 }, asks())?.id).toBe('rec-1');
  });
});

describe('a fetched meeting that names no recording, while the media room still says that it records', () => {
  const finishing = { isActive: false, recordingId: null, status: null, startedAt: null, activeRecording: null, finishing: true };
  const tracker = { ...createLivekitRunTracker(), roseSeq: 1, roseAtMs: 0 };
  const answeredAt = (atMs: number) => ({ atMs, seq: 2, fromFetchStart: true, namesActive: false });

  it('is the word that nothing runs for ten seconds', () => {
    expect(isServerNoneTooOld(finishing, answeredAt(Date.now() - 1_000), tracker)).toBe(false);
    expect(isServerNoneTooOld(finishing, answeredAt(Date.now() - 11_000), tracker)).toBe(true);
  });

  it('is too old when the clock of the computer has gone back since', () => {
    expect(isServerNoneTooOld(finishing, answeredAt(Date.now() + 30_000), tracker)).toBe(true);
  });
});
