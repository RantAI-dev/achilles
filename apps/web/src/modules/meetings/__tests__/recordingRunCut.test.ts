import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { advanceLivekitRun, createLivekitRunTracker, isRoomRecordingConsented, type LivekitConsentToken } from '../state/recordingConsentRunTracker';
import { getTerminalRecordingSeq, nextRecordingClockSeq, resetRecordingConsent } from '../state/recordingState';
import { makeMeeting, MEETING_ID } from './recordingConsentHarness';

describe('an agreement without a recording id and a cut in the connection', () => {
  beforeEach(() => { resetRecordingConsent(); });
  afterEach(() => { resetRecordingConsent(); });

  const connected = () => {
    const tracker = createLivekitRunTracker();
    advanceLivekitRun(tracker, { isRecording: true, reconnectEpoch: 0, connection: 'connected' });
    const answered = { atMs: Date.now(), seq: nextRecordingClockSeq(), fromFetchStart: true };
    const allowed = (livekitToken?: LivekitConsentToken) =>
      isRoomRecordingConsented({
        meeting: makeMeeting(), meetingId: MEETING_ID, epoch: 0, roomIsRecording: true, detailFetched: answered, livekitToken, tracker,
      });
    return { tracker, allowed };
  };

  it('lasts for a run bound to an ended recording only until the cut', () => {
    const { tracker, allowed } = connected();
    tracker.boundByRun.set(tracker.runId, '__terminal__');
    expect(allowed()).toBe(true);
    advanceLivekitRun(tracker, { isRecording: true, reconnectEpoch: 0, connection: 'reconnecting' });
    expect(allowed()).toBe(false);
  });

  it('lasts for a token only until the cut', () => {
    const { tracker, allowed } = connected();
    const token = {
      meetingId: MEETING_ID, epoch: 0, livekitRunId: tracker.runId, bound: false,
      createdAtTerminalSeq: getTerminalRecordingSeq(0, MEETING_ID),
    };
    expect(allowed(token)).toBe(true);
    advanceLivekitRun(tracker, { isRecording: true, reconnectEpoch: 0, connection: 'reconnecting' });
    expect(allowed(token)).toBe(false);
  });
});
