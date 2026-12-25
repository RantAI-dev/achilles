import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { MeetingDetail } from '../../../api/clients/meetings';
import { advanceLivekitRun, createLivekitRunTracker, isRoomRecordingConsented, type LivekitConsentToken } from '../state/recordingConsentRunTracker';
import { getTerminalRecordingSeq, nextRecordingClockSeq, resetRecordingConsent } from '../state/recordingState';

const MEETING_ID = 'meeting-1';
const AT = '2026-12-14T10:00:00.000Z';
const meeting: MeetingDetail = {
  id: MEETING_ID, kind: 'instant', status: 'live', title: 'Weekly Sync', hostId: 'host-1',
  calendarEventId: null, conversationId: null, isChatEnabled: true, isLobbyEnabled: false,
  isLocked: false, startedAt: AT, endedAt: null, endReason: null, createdAt: AT, updatedAt: AT, participants: [],
};

describe('an agreement without a recording id and the next recording of the room', () => {
  beforeEach(() => { resetRecordingConsent(); });
  afterEach(() => { resetRecordingConsent(); });

  for (const how of ['a run', 'a token'] as const) {
    it(`does not last for a recording that the page has not counted yet (${how})`, () => {
      const tracker = createLivekitRunTracker();
      const snapshot = (isRecording: boolean) => advanceLivekitRun(tracker, { isRecording, reconnectEpoch: 0, connection: 'connected' });
      snapshot(true);
      if (how === 'a run') tracker.boundByRun.set(tracker.runId, 'rec-1');
      const livekitToken = how === 'a run' ? null : {
        meetingId: MEETING_ID, epoch: 0, livekitRunId: tracker.runId, bound: false,
        createdAtTerminalSeq: getTerminalRecordingSeq(0, MEETING_ID),
      };
      const allowed = () => isRoomRecordingConsented({ meeting, meetingId: MEETING_ID, epoch: 0, roomIsRecording: true, livekitToken, tracker });
      expect(allowed()).toBe(true);
      snapshot(false);
      expect(allowed()).toBe(false);
    });
  }
});

describe('an agreement without a recording id and a cut in the connection', () => {
  beforeEach(() => { resetRecordingConsent(); });
  afterEach(() => { resetRecordingConsent(); });

  const connected = () => {
    const tracker = createLivekitRunTracker();
    advanceLivekitRun(tracker, { isRecording: true, reconnectEpoch: 0, connection: 'connected' });
    const answered = { atMs: Date.now(), seq: nextRecordingClockSeq(), fromFetchStart: true };
    const allowed = (livekitToken?: LivekitConsentToken) =>
      isRoomRecordingConsented({
        meeting, meetingId: MEETING_ID, epoch: 0, roomIsRecording: true, detailFetched: answered, livekitToken, tracker,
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
