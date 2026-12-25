// What a fetched meeting tells about a recording, and how old the word that nothing runs may be.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ActiveRecordingResponse } from '../../../api/clients/meetingRecordings';
import { createLivekitRunTracker, isServerNoneTooOld } from '../state/recordingConsentRunTracker';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getMonotonicRecording, markDetailFetchStarted, markDetailFetchSucceeded,
  markDetailSetData, recordRecordingChange, resetRecordingConsent,
} from '../state/recordingState';

const MEETING_ID = 'meeting-1';
const minute = (n: number) => `2026-12-14T10:${String(n).padStart(2, '0')}:00.000Z`;
const REC_1: ActiveRecordingResponse = {
  id: 'rec-1', sessionNumber: 1, status: 'recording', startedBy: 'host-1', startedAt: minute(0), updatedAt: minute(0), isConsentEnforced: true,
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
const told = (status: 'recording' | 'processing', at: number) =>
  recordRecordingChange(0, {
    ...REC_1, meetingId: MEETING_ID, recordingId: REC_1.id, status, updatedAt: minute(at),
    endedAt: status === 'processing' ? minute(at) : null, endReason: status === 'processing' ? 'stopped' : null,
  });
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
