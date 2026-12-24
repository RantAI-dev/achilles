// Asks the server what is being recorded after a cut in the connection, and holds this page's devices
// until it has answered. The media session itself turns the devices off when it is back
// (MediaConnectOptions.isRecordingConsented); this file decides when they may come on again.
import type { QueryClient } from '@tanstack/react-query';
import { getActiveRecording, type ActiveRecordingResponse } from '../../../api/clients/meetingRecordings';
import { getMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { disableLocalSessionTracks, restoreSessionTracks } from './consentSessionTracks';
import { leavesOutUntilStay, turnDevicesOff } from './recordingNoticeDevices';
import {
  buildConsentPrompt, evaluateReconnectConsent, resolveReconnectMediaBase,
  type LocalMediaFlags, type RecordingConsentPrompt, type SessionConsentState,
} from './recordingConsentFlow';
import {
  advanceLivekitRun, bindConsentedRecordingToRun, getRoomRecording, isRoomRecordingConsented, isServerNoneTooOld,
  isUnconsentedRecording,
} from './recordingConsentRunTracker';
import {
  followHeldDevices, noteShareStopped, notifyRoomCheck, startRoomCheck, waitsForAnswer, type RoomAnswers, type RoomCheck,
} from './recordingRoomCheck';
import { holdsAfterReconnect, noteReconnectHold } from './recordingReconnectHold';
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
  detailFetched: { atMs: number | null; seq: number | null; fromFetchStart?: boolean | null; namesActive?: boolean } | null;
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

function recordActive(epoch: number, meetingId: string, active: ActiveRecordingResponse): void {
  recordRecordingChange(epoch, { ...active, meetingId, recordingId: active.id, endedAt: null, endReason: null });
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
  noteReconnectHold(epoch, meetingId, fresh);
  const active = getActiveRecording(fresh);
  markDetailFetchSucceeded(epoch, meetingId, asked, active !== null);
  // The answer confirms what the live socket said, so that is as new as the answer.
  if (active && getMonotonicRecording(epoch, meetingId)?.id === active.id) recordActive(epoch, meetingId, active);
  return { meeting: fresh, stamp: { ...asked, fromFetchStart: true } };
}

/** True at once while the last answer is recent; otherwise after one more question. */
async function isAnswerRecent(check: RoomCheck): Promise<boolean> {
  return !check.answers?.isTooOld() || check.answers.askAgain();
}

/** Turns on what the person had on, or asked for since, and the page is keeping off. */
export async function bringDevicesBack(
  session: MediaSession,
  consent: SessionConsentState,
  isSessionActive: () => boolean
): Promise<void> {
  const check = consent.roomCheck;
  const { question } = check;
  const isStillValid = () =>
    isSessionActive() && check.question === question && (consent.prompt === null || Boolean(consent.prompt.leftOutUntilStay));
  check.isChangingDevices = true;
  // A device on its way off still reads as on, and would then stay off.
  if (consent.turningOff) await consent.turningOff;
  if (isStillValid()) await turnWantedOn(session, consent, isStillValid);
  if (check.question === question) check.isChangingDevices = false;
}

async function turnWantedOn(session: MediaSession, consent: SessionConsentState, isStillValid: () => boolean): Promise<void> {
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
  if (!(await isAnswerRecent(check))) return;
  await restoreSessionTracks(
    session,
    // Read when each device is due, because the person can turn one off meanwhile.
    {
      get micOn() { return !now.micOn && Boolean(consent.preReconnectMedia?.micOn); },
      get cameraOn() { return !now.cameraOn && Boolean(consent.preReconnectMedia?.cameraOn); },
    },
    isStillValid
  );
}

/** The devices no longer wait for Stay: what it would have turned on is what the person wants on. */
export function keepWanted(consent: SessionConsentState, session: MediaSession): void {
  const local = session.getSnapshot().participants.find((p) => p.isLocal);
  consent.preReconnectMedia = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, local);
  consent.pendingConnectRestore = null;
  consent.pendingReconnectRestore = null;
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
  // A notice that waits for Stay has nothing left to ask when the recording is over.
  const isOver = !effective.isActive && (consent.prompt?.reason === 'reconnect' || consent.prompt?.reason === 'connect_race');
  if (isOver) {
    keepWanted(consent, session);
    params.setPrompt(null);
  }
  const isUnagreed =
    !leavesOutUntilStay(effective) &&
    !isHostRecordingStartPending(meeting.id) &&
    isUnconsentedRecording(effective, consent.livekitToken, meeting.id, epoch, runTracker.runId, runTracker.boundByRun);
  if (!isUnagreed) {
    if (roomIsRecording) bindConsentedRecordingToRun(runTracker, runTracker.runId, effective.recordingId);
    if (consent.prompt === null) void bringDevicesBack(session, consent, isSessionActive);
  } else if (roomIsRecording) {
    void askThePerson(params, effective.recordingId, isStillValid);
  } else if (effective.activeRecording) {
    // Its notice opens with the next render. Until then a snapshot must not read the held devices as the person's choice.
    recordActive(epoch, meeting.id, effective.activeRecording);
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
        const askNow = () => {
          if (check.retryTimer !== null) clearTimeout(check.retryTimer);
          check.retryTimer = null;
          check.askNow = null;
          if (isStillValid()) ask(failures + 1);
        };
        check.isRetrying = true;
        check.askNow = askNow;
        check.retryTimer = setTimeout(askNow, RETRY_WAITS_MS[Math.min(failures, RETRY_WAITS_MS.length - 1)]);
        notifyRoomCheck(check);
      }
    );
  };
  ask(0);
}

/** What this page may publish in one meeting. The media session and the page's buttons ask the same object. */
export function createRoomAnswers(params: {
  transport: Transport;
  queryClient: QueryClient;
  consent: SessionConsentState;
  meetingId: string;
  epoch: () => number;
  meeting: () => MeetingDetail | undefined;
  detailFetched: (meeting: MeetingDetail | undefined, epoch: number) => RoomSnapshotParams['detailFetched'];
}): RoomAnswers {
  const { transport, queryClient, consent, meetingId } = params;
  const check = consent.roomCheck;
  const known = () => {
    const epoch = params.epoch();
    // The cache has an answer before the page has rendered it.
    const meeting = queryClient.getQueryData<MeetingDetail>(meetingKeys.detail(epoch, meetingId)) ?? params.meeting();
    return { epoch, meeting, detailFetched: params.detailFetched(meeting, epoch) };
  };
  const isAllowed = (roomIsRecording: boolean, afterReconnect: boolean): boolean => {
    const now = known();
    if (now.meeting?.kind === 'call') return true;
    // Whatever the page knows at that moment is from before the cut.
    if (afterReconnect) check.isHolding = holdsAfterReconnect(now.epoch, meetingId);
    if (check.isHolding) return false;
    if (consent.prompt?.reason === 'reconnect' || consent.prompt?.reason === 'connect_race') return false;
    const running = getRoomRecording(now.meeting, now.epoch, roomIsRecording, now.detailFetched, consent.runTracker);
    return leavesOutUntilStay(running) || isRoomRecordingConsented({
      ...now, meetingId, roomIsRecording, livekitToken: consent.livekitToken, tracker: consent.runTracker,
    });
  };
  const mayPublish: RoomAnswers['mayPublish'] = (
    roomIsRecording = consent.runTracker.prevRecording,
    afterReconnect = false
  ) => {
    const isYes = isAllowed(roomIsRecording, afterReconnect);
    // The media session now turns the devices off, and reports the reconnect after that.
    if (afterReconnect && !isYes) check.isChangingDevices = true;
    return isYes;
  };
  const isTooOld = () => {
    const { epoch, meeting, detailFetched } = known();
    const effective = getRoomRecording(meeting, epoch, consent.runTracker.prevRecording, detailFetched, consent.runTracker);
    return !isHostRecordingStartPending(meetingId) && isServerNoneTooOld(effective, detailFetched, consent.runTracker);
  };
  const noteFailed = () => {
    check.failedAtMs = Date.now();
    notifyRoomCheck(check);
  };
  const askOnce = async (): Promise<boolean> => {
    const { question } = check;
    const epoch = params.epoch();
    const asking = { transport, queryClient, epoch, meetingId };
    const answer = await askForMeeting(asking).catch(() => null);
    // After a cut or on leaving, this answer is no longer the one to go by.
    if (check.question !== question || params.epoch() !== epoch) return false;
    check.renewal = null;
    check.failedAtMs = null;
    if (answer) storeAnswer(asking, answer);
    if (!answer || isTooOld()) noteFailed();
    else notifyRoomCheck(check);
    return answer !== null && mayPublish();
  };
  const askAgain = () => {
    if (check.renewal) return check.renewal;
    check.renewal = askOnce();
    notifyRoomCheck(check);
    return check.renewal;
  };
  return { mayPublish, isTooOld, askAgain, noteFailed };
}

/** After Stay on a notice inside the room. Answers with the devices it turned on, or null. */
export async function resumeAfterStay(params: {
  prompt: RecordingConsentPrompt;
  session: MediaSession;
  consent: SessionConsentState;
  isSessionActive: () => boolean;
}): Promise<{ micOn: boolean; cameraOn: boolean } | null> {
  const { prompt, session, consent, isSessionActive } = params;
  const { reason } = prompt;
  const check = consent.roomCheck;
  if (prompt.leftOutUntilStay) return null;
  if (reason === 'live_start') {
    // The notice has said already that the share was stopped.
    if (consent.preReconnectMedia) consent.preReconnectMedia = { ...consent.preReconnectMedia, screenSharing: false };
    if (!check.isHolding) await bringDevicesBack(session, consent, isSessionActive);
    return null;
  }
  const restore = reason === 'connect_race' ? consent.pendingConnectRestore : consent.pendingReconnectRestore;
  consent.pendingConnectRestore = null;
  if (reason === 'reconnect') consent.pendingReconnectRestore = null;
  if (!restore) return null;
  if (check.isHolding) {
    // The answer from the server turns them on.
    consent.preReconnectMedia = { ...restore, screenSharing: false };
    return null;
  }
  if (check.answers?.isTooOld()) {
    // A notice that opens with the answer turns these on after its own Stay.
    consent.preReconnectMedia = { ...restore, screenSharing: false };
    if (!(await check.answers.askAgain())) return null;
  }
  return (await restoreSessionTracks(session, restore, isSessionActive)) ? restore : null;
}

function followCheck(check: RoomCheck, params: { cut: boolean; reconnected: boolean; holds: boolean; roomWasRecording: boolean }): void {
  const { cut, reconnected, holds, roomWasRecording } = params;
  // A reconnect whose cut the page did not see is a cut too.
  if (cut || (reconnected && (!check.awaitingAnswer || check.isAsking))) startRoomCheck(check, roomWasRecording);
  if (reconnected) check.isAsking = true;
  if (cut || reconnected) check.isHolding = holds;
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
  followCheck(check, { cut, reconnected, holds: holdsAfterReconnect(epoch, meeting.id), roomWasRecording });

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
    isLeftOut: consent.prompt?.leftOutUntilStay,
    isWaiting: waitsForAnswer(check),
    prevMedia: consent.preReconnectMedia,
    pendingConnectRestore: consent.pendingConnectRestore,
    detailFetched,
  });
  const wasChangingDevices = check.isChangingDevices || check.renewal !== null;
  if (check.isHolding && !cut && !reconnected && !wasChangingDevices) {
    consent.preReconnectMedia = followHeldDevices(check, consent.preReconnectMedia, localFlags(snapshot));
  } else if (!check.isHolding && !wasChangingDevices) {
    consent.preReconnectMedia = decision.nextPreReconnect;
  }
  if (reconnected) check.isChangingDevices = false;
  const turnOff = decision.shouldDisableLocal;
  check.lastLocal = check.isHolding && !turnOff && (reconnected || check.lastLocal) ? localFlags(snapshot) : null;
  if (turnOff) turnDevicesOff(session, consent, turnOff);
  // A flag that was up before the cut can be left over from a recording that ended: the answer tells.
  const isLeftToAnswer = check.isHolding && reconnected && check.roomWasRecording && !decision.prompt?.recordingId && consent.prompt === null;
  if (decision.prompt && !isLeftToAnswer) {
    consent.pendingReconnectRestore = decision.restore;
    setPrompt(decision.prompt);
  }

  if (!cut && !reconnected) return;
  if (reconnected) {
    const known = getEffectiveActiveRecording(meeting, epoch, false, null, detailFetched).recordingId;
    if (!check.isHolding && check.refusedDevice) void bringDevicesBack(session, consent, isSessionActive);
    askAfterReconnect(params, known);
  }
  notifyRoomCheck(check);
}
