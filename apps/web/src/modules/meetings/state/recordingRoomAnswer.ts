// Asks the server what is being recorded after a cut in the connection, and holds this page's devices
// until it has answered. The media session itself turns the devices off when it is back
// (MediaConnectOptions.isRecordingConsented); this file decides when they may come on again.
import type { QueryClient } from '@tanstack/react-query';
import { getActiveRecording } from '../../../api/clients/meetingRecordings';
import { getMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { disableLocalSessionTracks, restoreSessionTracks } from './consentSessionTracks';
import {
  buildConsentPrompt, evaluateReconnectConsent, resolveReconnectMediaBase,
  type LocalMediaFlags, type RecordingConsentPrompt, type SessionConsentState,
} from './recordingConsentFlow';
import {
  advanceLivekitRun, bindConsentedRecordingToRun, getRoomRecording, isRoomRecordingConsented, isUnconsentedRecording,
} from './recordingConsentRunTracker';
import {
  followHeldDevices, holdsDevices, noteShareStopped, notifyRoomCheck, startRoomCheck, type RoomCheck,
} from './recordingRoomCheck';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getMonotonicRecording, getTerminalRecordingSeq,
  isHostRecordingStartPending, markDetailFetchSucceeded, nextRecordingClockSeq, recordRecordingChange,
  type DetailFetchStamp,
} from './recordingState';

const ANSWER_TIMEOUT_MS = 10_000;
const RETRY_WAITS_MS = [1000, 2000, 5000];

export interface RoomSnapshotParams {
  transport: Transport;
  queryClient: QueryClient;
  session: MediaSession;
  snapshot: MediaSessionSnapshot;
  meeting: MeetingDetail;
  epoch: number;
  consent: SessionConsentState;
  detailFetched: { atMs: number | null; seq: number | null; fromFetchStart?: boolean | null } | null;
  isSessionActive: () => boolean;
  setPrompt: (next: RecordingConsentPrompt | null) => void;
}

type QuestionParams = Pick<RoomSnapshotParams, 'transport' | 'queryClient' | 'epoch'> & { meetingId: string };

function localFlags(snapshot: MediaSessionSnapshot): LocalMediaFlags | null {
  const local = snapshot.participants.find((p) => p.isLocal);
  if (!local) return null;
  return {
    micOn: local.micOn,
    cameraOn: local.cameraOn,
    screenSharing: Boolean(local.screenSharing || local.screenShareAudioOn),
  };
}

/** One question to the server. It counts as asked when it leaves, and as failed after ten seconds. */
async function askForMeeting(params: QuestionParams): Promise<{ fresh: MeetingDetail; asked: DetailFetchStamp }> {
  const { transport, queryClient, epoch, meetingId } = params;
  // A poll that left earlier must not land on top of this answer.
  void queryClient.cancelQueries({ queryKey: meetingKeys.detail(epoch, meetingId) });
  const asked = { atMs: Date.now(), seq: nextRecordingClockSeq() };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('No answer in time'));
    }, ANSWER_TIMEOUT_MS);
  });
  try {
    return { fresh: await Promise.race([getMeeting(transport, meetingId, controller.signal), late]), asked };
  } finally {
    clearTimeout(timer);
  }
}

/** Puts the answer where the page reads the meeting, stamped with the time it was asked for. */
function storeAnswer(
  { queryClient, epoch, meetingId }: QuestionParams,
  { fresh, asked }: Awaited<ReturnType<typeof askForMeeting>>
): { meeting: MeetingDetail; stamp: DetailFetchStamp } {
  const queryKey = meetingKeys.detail(epoch, meetingId);
  const stamped = getDetailFetchedStamp(epoch, meetingId);
  const cached = queryClient.getQueryData<MeetingDetail>(queryKey);
  // A poll that was asked later has already answered.
  if (cached && stamped?.fromFetchStart && stamped.seq > asked.seq) return { meeting: cached, stamp: stamped };
  queryClient.setQueryData(queryKey, fresh);
  markDetailFetchSucceeded(epoch, meetingId, asked);
  const active = getActiveRecording(fresh);
  // The answer confirms what the live socket said, so that is as new as the answer.
  if (active && getMonotonicRecording(epoch, meetingId)?.id === active.id) {
    recordRecordingChange(epoch, {
      ...active, meetingId, recordingId: active.id, endedAt: null, endReason: null,
    });
  }
  return { meeting: fresh, stamp: { ...asked, fromFetchStart: true } };
}

/** Turns on what the person had on, or asked for since, and the page is keeping off. */
export async function bringDevicesBack(
  session: MediaSession,
  consent: SessionConsentState,
  isSessionActive: () => boolean
): Promise<void> {
  const check = consent.roomCheck;
  const wanted = consent.preReconnectMedia;
  const now = localFlags(session.getSnapshot());
  if (!wanted || !now) return;
  // The browser starts a share only from a click.
  if (wanted.screenSharing && !now.screenSharing) {
    consent.preReconnectMedia = { ...wanted, screenSharing: false };
    noteShareStopped(check);
  }
  if (!(wanted.micOn && !now.micOn) && !(wanted.cameraOn && !now.cameraOn)) return;
  const question = check.question;
  check.isChangingDevices = true;
  await restoreSessionTracks(
    session,
    // Read when each device is due, because the person can turn one off meanwhile.
    {
      get micOn() { return !now.micOn && Boolean(consent.preReconnectMedia?.micOn); },
      get cameraOn() { return !now.cameraOn && Boolean(consent.preReconnectMedia?.cameraOn); },
    },
    () => isSessionActive() && check.question === question && consent.prompt === null
  );
  if (check.question === question) check.isChangingDevices = false;
}

async function askThePerson(params: RoomSnapshotParams, recordingId: string | null, isStillValid: () => boolean): Promise<void> {
  const { session, epoch, meeting, consent, setPrompt } = params;
  const check = consent.roomCheck;
  const local = session.getSnapshot().participants.find((p) => p.isLocal);
  const base = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, local);
  check.isChangingDevices = true;
  await disableLocalSessionTracks(session);
  if (!isStillValid()) return;
  const willEnableMic = base.micOn && !session.getSnapshot().mutedByHost;
  const willEnableCamera = base.cameraOn;
  consent.preReconnectMedia = base;
  consent.pendingReconnectRestore = { micOn: willEnableMic, cameraOn: willEnableCamera };
  if (consent.prompt?.reason !== 'reconnect' || consent.prompt.recordingId !== recordingId) {
    setPrompt(
      buildConsentPrompt(recordingId, 'reconnect', {
        willEnableMic,
        willEnableCamera,
        screenShareStopped: base.screenSharing,
        openedAtTerminalSeq: consent.prompt?.openedAtTerminalSeq ?? getTerminalRecordingSeq(epoch, meeting.id),
      })
    );
  }
  check.isChangingDevices = false;
  const after = localFlags(session.getSnapshot());
  if (after && (after.micOn || after.cameraOn || after.screenSharing)) {
    void disableLocalSessionTracks(session, { mic: after.micOn, camera: after.cameraOn, screenShare: after.screenSharing });
  }
}

function settle(params: RoomSnapshotParams, answer: Awaited<ReturnType<typeof askForMeeting>>, before: string | null, isStillValid: () => boolean): void {
  const { queryClient, transport, session, epoch, consent, isSessionActive } = params;
  const check = consent.roomCheck;
  check.awaitingAnswer = false;
  check.isAsking = false;
  check.isHolding = false;
  check.lastLocal = null;
  const { meeting, stamp } = storeAnswer({ queryClient, transport, epoch, meetingId: params.meeting.id }, answer);
  const roomIsRecording = Boolean(session.getSnapshot().isRecording);
  const { runTracker } = consent;
  const effective = getRoomRecording(meeting, epoch, roomIsRecording, stamp, runTracker);
  check.replacedRecordingId = before === effective.recordingId ? null : before;
  const isUnagreed =
    !isHostRecordingStartPending(meeting.id) &&
    isUnconsentedRecording(effective, consent.livekitToken, meeting.id, epoch, runTracker.runId, runTracker.boundByRun);
  if (!isUnagreed) {
    if (roomIsRecording) bindConsentedRecordingToRun(runTracker, runTracker.runId, effective.recordingId);
    if (consent.prompt === null) void bringDevicesBack(session, consent, isSessionActive);
  } else if (roomIsRecording) {
    void askThePerson(params, effective.recordingId, isStillValid);
  }
  notifyRoomCheck(check);
}

function askAfterReconnect(params: RoomSnapshotParams, before: string | null): void {
  const check = params.consent.roomCheck;
  const question = check.question;
  const isStillValid = () => params.isSessionActive() && check.question === question;
  const ask = (failures: number): void => {
    askForMeeting({ ...params, meetingId: params.meeting.id }).then(
      (answer) => {
        if (isStillValid()) settle(params, answer, before, isStillValid);
      },
      () => {
        if (!isStillValid()) return;
        check.isRetrying = true;
        check.retryTimer = setTimeout(() => {
          check.retryTimer = null;
          if (isStillValid()) ask(failures + 1);
        }, RETRY_WAITS_MS[Math.min(failures, RETRY_WAITS_MS.length - 1)]);
        notifyRoomCheck(check);
      }
    );
  };
  ask(0);
}

/** The check before a track is published. `afterReconnect`: asked by the media session as it comes back. */
export function mayPublish(params: {
  consent: SessionConsentState;
  meeting: MeetingDetail | undefined;
  meetingId: string;
  epoch: number;
  roomIsRecording: boolean;
  afterReconnect: boolean;
  detailFetched: RoomSnapshotParams['detailFetched'];
}): boolean {
  const { consent, meeting, roomIsRecording, afterReconnect } = params;
  if (meeting?.kind === 'call') return true;
  if (consent.prompt?.reason === 'reconnect' || consent.prompt?.reason === 'connect_race') return false;
  // Whatever the page knows at that moment is from before the cut.
  if (afterReconnect && roomIsRecording) return false;
  if (holdsDevices(consent.roomCheck, roomIsRecording)) return false;
  return isRoomRecordingConsented({ ...params, livekitToken: consent.livekitToken, tracker: consent.runTracker });
}

/** After Stay on a notice inside the room. Answers with the devices it turned on, or null. */
export async function resumeAfterStay(params: {
  reason: 'connect_race' | 'reconnect' | 'live_start';
  session: MediaSession;
  consent: SessionConsentState;
  isSessionActive: () => boolean;
}): Promise<{ micOn: boolean; cameraOn: boolean } | null> {
  const { reason, session, consent, isSessionActive } = params;
  if (reason === 'live_start') {
    // The notice has said already that the share was stopped.
    if (consent.preReconnectMedia) consent.preReconnectMedia = { ...consent.preReconnectMedia, screenSharing: false };
    if (!consent.roomCheck.isHolding) await bringDevicesBack(session, consent, isSessionActive);
    return null;
  }
  const restore = reason === 'connect_race' ? consent.pendingConnectRestore : consent.pendingReconnectRestore;
  consent.pendingConnectRestore = null;
  if (reason === 'reconnect') consent.pendingReconnectRestore = null;
  if (!restore) return null;
  if (consent.roomCheck.isHolding) {
    // The answer from the server turns them on.
    consent.preReconnectMedia = { ...restore, screenSharing: false };
    return null;
  }
  return (await restoreSessionTracks(session, restore, isSessionActive)) ? restore : null;
}

function followCheck(check: RoomCheck, params: { cut: boolean; reconnected: boolean; roomIsRecording: boolean; roomWasRecording: boolean }): boolean {
  const { cut, reconnected, roomIsRecording, roomWasRecording } = params;
  // A reconnect whose cut the page did not see is a cut too.
  if (cut || (reconnected && (!check.awaitingAnswer || check.isAsking))) startRoomCheck(check, roomWasRecording);
  if (reconnected) check.isAsking = true;
  const risesNow = !cut && !reconnected && check.awaitingAnswer && roomIsRecording && !check.isHolding;
  if (cut || reconnected) check.isHolding = roomIsRecording;
  else if (risesNow) check.isHolding = true;
  return risesNow;
}

export function handleConnectedSnapshotConsent(params: RoomSnapshotParams): void {
  const { session, snapshot, meeting, epoch, consent, detailFetched, isSessionActive, setPrompt } = params;
  const { runTracker, roomCheck: check } = consent;
  const roomIsRecording = Boolean(snapshot.isRecording);
  const roomWasRecording = runTracker.prevRecording;
  const cut = snapshot.connection === 'reconnecting' && !runTracker.prevReconnecting;
  const runId = advanceLivekitRun(runTracker, snapshot);
  const reconnectEpoch = snapshot.reconnectEpoch ?? 0;
  const reconnected = reconnectEpoch > consent.lastReconnectEpoch;
  if (reconnected) consent.lastReconnectEpoch = reconnectEpoch;
  const risesWhileAsking = followCheck(check, { cut, reconnected, roomIsRecording, roomWasRecording });

  if (roomIsRecording && !check.isHolding) {
    const effective = getEffectiveActiveRecording(meeting, epoch, true, null, detailFetched);
    bindConsentedRecordingToRun(runTracker, runId, effective.recordingId);
  }

  const decision = evaluateReconnectConsent({
    meeting,
    epoch,
    snapshot,
    livekitToken: consent.livekitToken,
    tracker: runTracker,
    reconnectIncremented: reconnected,
    hasOpenPrompt: consent.prompt !== null,
    openPromptReason: consent.prompt?.reason ?? null,
    prevMedia: consent.preReconnectMedia,
    pendingConnectRestore: consent.pendingConnectRestore,
    detailFetched,
  });
  const wasChangingDevices = check.isChangingDevices;
  if (check.isHolding && !cut && !reconnected && !wasChangingDevices) {
    consent.preReconnectMedia = followHeldDevices(check, consent.preReconnectMedia, localFlags(snapshot));
  } else if (!check.isHolding && !wasChangingDevices) {
    consent.preReconnectMedia = decision.nextPreReconnect;
  }
  const turnOff = decision.shouldDisableLocal ?? (risesWhileAsking ? { mic: true, camera: true, screenShare: true } : null);
  check.lastLocal = check.isHolding && !turnOff && (reconnected || check.lastLocal) ? localFlags(snapshot) : null;
  if (turnOff) void disableLocalSessionTracks(session, turnOff);
  // A flag that was up before the cut can be left over from a recording that ended: the answer tells.
  const waitsForAnswer = reconnected && check.roomWasRecording && !decision.prompt?.recordingId && consent.prompt === null;
  if (decision.prompt && !waitsForAnswer) {
    consent.pendingReconnectRestore = decision.restore;
    setPrompt(decision.prompt);
  }

  if (!cut && !reconnected && !risesWhileAsking) return;
  if (reconnected) {
    const known = getEffectiveActiveRecording(meeting, epoch, false, null, detailFetched).recordingId;
    if (!check.isHolding && check.refusedDevice) void bringDevicesBack(session, consent, isSessionActive);
    askAfterReconnect(params, known);
  }
  notifyRoomCheck(check);
}
