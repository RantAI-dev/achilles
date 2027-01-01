// What the page keeps about a withdrawal and its recording, asked from the functions that the page calls.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { QueryClient } from '@tanstack/react-query';
import type { ActiveRecordingResponse } from '../../../api/clients/meetingRecordings';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { buildConsentPrompt, createSessionConsentState, resetLiveSessionConsent } from '../state/recordingConsentFlow';
import { resetRecordingConsentSend, withdrawConsent } from '../state/recordingConsentSend';
import { createRoomAnswers, followedWithdrawal, handleConnectedSnapshotConsent, resumeAfterStay } from '../state/recordingRoomAnswer';
import {
  getDetailFetchedStamp, markDetailFetchStarted, markDetailFetchSucceeded, markDetailSetData, resetRecordingConsent,
} from '../state/recordingState';

const MEETING_ID = 'meeting-1';
const AT = '2026-12-14T10:00:00.000Z';
const REC_1: ActiveRecordingResponse = {
  id: 'rec-1', sessionNumber: 1, status: 'recording', startedBy: 'host-1', startedAt: AT, updatedAt: AT, isConsentEnforced: true, isOptIn: true,
};
const meetingWith = (activeRecording: ActiveRecordingResponse | null) =>
  ({ id: MEETING_ID, kind: 'instant', updatedAt: AT, participants: [], activeRecording }) as unknown as MeetingDetail;
/** A server that never answers. */
const silent: Transport = { request: () => new Promise<never>(() => {}) };

/** A media session of one person, whose devices go on and off as they are told. */
function fakeSession(isRecording = false) {
  const local = { isLocal: true, micOn: false, cameraOn: false, screenSharing: false };
  const snapshot = () =>
    ({ connection: 'connected', participants: [{ ...local }], reactions: [], mutedByHost: false, disconnectReason: null, isRecording, reconnectEpoch: 0, connectionId: 'PA_1' }) as unknown as MediaSessionSnapshot;
  const session = {
    getSnapshot: snapshot,
    subscribe: () => () => {},
    setMicrophone: async (on: boolean) => { local.micOn = on; },
    setCamera: async (on: boolean) => { local.cameraOn = on; },
    setScreenShare: async (on: boolean) => { local.screenSharing = on; },
  } as unknown as MediaSession;
  return {
    session,
    records(on: boolean) { isRecording = on; },
    live: () => [local.micOn && 'mic', local.cameraOn && 'camera'].filter(Boolean).join(' ') || 'nothing',
  };
}

/** The page in a meeting whose server names `says` at first. */
function inMeeting(says: ActiveRecordingResponse | null) {
  const queryClient = new QueryClient();
  const consent = createSessionConsentState();
  const queryKey = meetingKeys.detail(0, MEETING_ID);
  queryClient.setQueryData(queryKey, meetingWith(says));
  const meeting = () => queryClient.getQueryData<MeetingDetail>(queryKey)!;
  const answers = createRoomAnswers({
    transport: silent, queryClient, consent, meetingId: MEETING_ID, epoch: () => 0, meeting,
    detailFetched: () => getDetailFetchedStamp(0, MEETING_ID),
  });
  consent.roomCheck.answers = answers;
  const media = fakeSession();
  return {
    consent, answers, media,
    /** The page asks for the meeting and gets this answer. */
    serverSays(next: ActiveRecordingResponse | null) {
      markDetailFetchStarted(0, MEETING_ID);
      queryClient.setQueryData(queryKey, meetingWith(next));
      markDetailFetchSucceeded(0, MEETING_ID, undefined, next);
    },
    /** The page writes the meeting into its own copy, as after a change that the host made. */
    writes(next: ActiveRecordingResponse | null) {
      queryClient.setQueryData(queryKey, meetingWith(next));
      markDetailSetData(0, MEETING_ID);
    },
    /** The media room reports its state, as after every change of it. */
    roomReports() {
      handleConnectedSnapshotConsent({
        transport: silent, queryClient, session: media.session, snapshot: media.session.getSnapshot(), meeting: meeting(),
        epoch: 0, consent, detailFetched: null, isSessionActive: () => true, setPrompt: (next) => { consent.prompt = next; },
      });
    },
  };
}

const reset = () => { resetRecordingConsent(); resetRecordingConsentSend(); };
beforeEach(reset);
afterEach(reset);

describe('a withdrawal that has no answer, from a recording that nobody asks about when it ends', () => {
  it('no longer counts once the media room records again before the server has named that recording', () => {
    const page = inMeeting(REC_1);
    void withdrawConsent({ transport: silent, meetingId: MEETING_ID, recordingId: 'rec-1', connectionId: 'PA_1' }, async () => {});
    expect(page.answers.isWithdrawalOpen()).toBe(true);

    page.serverSays(null);
    page.media.records(true);
    page.roomReports();
    expect(page.answers.isWithdrawalOpen()).toBe(false);
  });

  it('counts on when the page writes a meeting that names no recording into its own copy', () => {
    const page = inMeeting(REC_1);
    void withdrawConsent({ transport: silent, meetingId: MEETING_ID, recordingId: 'rec-1', connectionId: 'PA_1' }, async () => {});
    page.writes(null);
    page.roomReports();
    expect(page.answers.isWithdrawalOpen()).toBe(true);
    page.media.records(true);
    page.roomReports();
    expect(page.answers.isWithdrawalOpen()).toBe(true);
  });

  it('counts again once the server names that recording after an answer that named none', () => {
    const page = inMeeting(REC_1);
    void withdrawConsent({ transport: silent, meetingId: MEETING_ID, recordingId: 'rec-1', connectionId: 'PA_1' }, async () => {});
    page.serverSays(null);
    expect(page.answers.isWithdrawalOpen()).toBe(false);
    page.serverSays(REC_1);
    expect(page.answers.isWithdrawalOpen()).toBe(true);
    expect([page.answers.namedAgain(), page.answers.namedAgain()]).toEqual([['rec-1'], []]);
  });

  it('counts for as long as the server names that recording', () => {
    const page = inMeeting(REC_1);
    void withdrawConsent({ transport: silent, meetingId: MEETING_ID, recordingId: 'rec-1', connectionId: 'PA_1' }, async () => {});
    page.media.records(true);
    page.roomReports();
    expect(page.answers.isWithdrawalOpen()).toBe(true);
  });
});

describe('the withdrawal that the page follows, when its connection has ended and nobody asks about its recording', () => {
  it('is over once the media room records again before the server has named that recording', () => {
    const page = inMeeting(REC_1);
    page.consent.withdrawal = { recordingId: 'rec-1', atReconnect: 0, isOff: true };
    expect(followedWithdrawal(page.consent)?.isOver).toBe(false);

    page.serverSays(null);
    page.media.records(true);
    page.roomReports();
    expect(followedWithdrawal(page.consent)?.isOver).toBe(true);
  });
});

describe('Stay on a notice that keeps no device off, after a withdrawal with no answer and a cut', () => {
  it('turns on what the cut turned off', async () => {
    const page = inMeeting(null);
    const { consent, media } = page;
    consent.preReconnectMedia = { micOn: true, cameraOn: true, screenSharing: false };
    consent.withdrawal = { recordingId: 'rec-1', atReconnect: 0, isOff: false };
    consent.lastReconnectEpoch = 1;
    const prompt = buildConsentPrompt('rec-2', 'live_start', { leftOutUntilStay: true });
    await resumeAfterStay({ prompt, session: media.session, consent, isSessionActive: () => true });
    expect(media.live()).toBe('mic camera');
  });

  it('turns nothing on when no cut and no failed try turned a device off', async () => {
    const page = inMeeting(null);
    const { consent, media } = page;
    consent.preReconnectMedia = { micOn: true, cameraOn: true, screenSharing: false };
    consent.withdrawal = { recordingId: 'rec-1', atReconnect: 0, isOff: false };
    const prompt = buildConsentPrompt('rec-2', 'live_start', { leftOutUntilStay: true });
    await resumeAfterStay({ prompt, session: media.session, consent, isSessionActive: () => true });
    expect(media.live()).toBe('nothing');
  });
});

describe('a new visit to the meeting', () => {
  it('starts without the recording that was stopping in the visit before it', () => {
    const consent = createSessionConsentState();
    consent.stoppingRecordingId = 'rec-1';
    resetLiveSessionConsent(consent);
    expect(consent.stoppingRecordingId === null).toBe(true);
  });

  it('starts without the wait of sending from the visit before it, and leaves that session as it is', () => {
    const consent = createSessionConsentState();
    let timesEnded = 0;
    consent.sendingHold = { connectionId: 'PA_1', recordingId: 'rec-1', release: async () => { timesEnded += 1; } };
    resetLiveSessionConsent(consent);
    expect([consent.sendingHold === null, timesEnded]).toEqual([true, 0]);
  });
});
