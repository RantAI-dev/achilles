// Asks the server what is being recorded after a cut in the connection, and holds this page's devices
// until it has answered. The media session itself turns the devices off, as a full reconnect begins and when the
// connection is back (MediaConnectOptions.isRecordingConsented); this file decides when they may come on again.
import type { QueryClient } from '@tanstack/react-query';
import { getActiveRecording, type ActiveRecordingResponse } from '../../../api/clients/meetingRecordings';
import { getMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { DevicesNotBack, MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import { withAnswerTimeout } from './answerTimeout';
import { restoreSessionTracks } from './consentSessionTracks';
import { leavesOutInRoom, turnDevicesOff } from './recordingNoticeDevices';
import {
  buildConsentPrompt, evaluateReconnectConsent, resolveReconnectMediaBase,
  type FollowedWithdrawal, type LocalMediaFlags, type RecordingConsentPrompt, type SessionConsentState,
} from './recordingConsentFlow';
import {
  advanceLivekitRun, bindConsentedRecordingToRun, getRoomRecording, isRoomRecordingConsented, isServerNoneTooOld,
  isUnconsentedRecording,
} from './recordingConsentRunTracker';
import {
  clearDevicesBack, endHold, followHeldDevices, forgetDevicesThatAreOn, noteDevicesBack, noteDevicesNotBack, noteShareStopped, notifyRoomCheck, startRoomCheck, waitsForAnswer, type RoomAnswers, type RoomCheck,
} from './recordingRoomCheck';
import { hasOpenWithdrawal, openWithdrawals } from './recordingConsentSend';
import { namedAt, noteJoin, noteNamed } from './recordingNaming';
import { holdsAfterReconnect, noteReconnectHold } from './recordingReconnectHold';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getTerminalRecordingSeq,
  hasRecordingEnded, isEndedSince, isHostRecordingStartPending, markDetailFetchSucceeded, nextRecordingClockSeq, noteIsOptIn, recordRecordingChange,
  type DetailFetchStamp,
} from './recordingState';

const QUESTION_RETRY_WAITS_MS = [1000, 2000, 5000];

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
  const fresh = await withAnswerTimeout((signal) => getMeeting(transport, meetingId, signal));
  const active = getActiveRecording(fresh);
  if (active) noteIsOptIn(epoch, meetingId, active.id, active.isOptIn);
  return { fresh, asked };
}

/** Keeps a recording that an answer of the server names, as of when that answer was asked for. */
function recordActive(epoch: number, meetingId: string, active: ActiveRecordingResponse, asked: DetailFetchStamp): void {
  recordRecordingChange(epoch, { ...active, meetingId, recordingId: active.id, endedAt: null, endReason: null }, asked);
}

/** Takes in what the join answer says about the recording. Answers with the one that it names, unless that has ended since. */
export function noteJoinAnswer(epoch: number, meetingId: string, joined: object, asked: DetailFetchStamp): ActiveRecordingResponse | null {
  noteReconnectHold(epoch, meetingId, joined);
  const active = getActiveRecording(joined);
  // A server that does not send the field has said nothing.
  noteJoin(epoch, meetingId, asked.seq, (joined as { activeRecording?: unknown }).activeRecording === null);
  if (!active || isEndedSince(epoch, meetingId, active.id, asked.seq)) return null;
  recordActive(epoch, meetingId, active, asked);
  noteNamed(epoch, meetingId, active, asked.seq);
  return active;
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
  markDetailFetchSucceeded(epoch, meetingId, asked, getActiveRecording(fresh));
  return { meeting: fresh, stamp: { ...asked, fromFetchStart: true } };
}

/**
 * "Your device stays off" is said for as long as the page cannot tell what is recorded. After that a device can be on.
 * The page can tell again by a fetched meeting or an event about a recording, never by a meeting that it wrote itself.
 * True when the line ends now.
 */
export function endFailedCheck(check: RoomCheck): boolean {
  if (!check.hasFailed || check.answers?.isTooOld()) return false;
  check.hasFailed = false;
  return true;
}

/** True at once while the last answer is recent; otherwise after one more question. */
async function isAnswerRecent(check: RoomCheck): Promise<boolean> {
  return !check.answers?.isTooOld() || check.answers.askAgain();
}

/** Turns on what the person had on, or asked for since, and the page is keeping off. Says so unless they pressed Stay. */
export async function bringDevicesBack(
  session: MediaSession,
  consent: SessionConsentState,
  isSessionActive: () => boolean,
  isPress = false
): Promise<void> {
  const check = consent.roomCheck;
  const followed = followedWithdrawal(consent);
  // The answer to the withdrawal brings them back, or a Stay does.
  if ((followed?.isOff && !followed.isOver) || check.answers?.isWithdrawalOpen()) return;
  consent.withdrawal = null;
  const { question } = check;
  const isStillValid = () =>
    isSessionActive() && check.question === question && (consent.prompt === null || Boolean(consent.prompt.leftOutUntilStay));
  check.isChangingDevices = true;
  // A device on its way off still reads as on, and would then stay off.
  if (consent.turningOff) await consent.turningOff;
  if (isStillValid()) await turnWantedOn(session, consent, isStillValid, isPress);
  if (check.question === question) check.isChangingDevices = false;
}

/** The line asks the person to try again, so nothing turns microphone or camera on later without a press. */
function forgetWantedAfterFailure(consent: SessionConsentState): void {
  if (!consent.roomCheck.hasFailed || !consent.preReconnectMedia) return;
  consent.preReconnectMedia = { ...consent.preReconnectMedia, micOn: false, cameraOn: false };
}

async function turnWantedOn(
  session: MediaSession, consent: SessionConsentState, isStillValid: () => boolean, isPress: boolean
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
  if (!(await isAnswerRecent(check))) {
    if (isStillValid()) forgetWantedAfterFailure(consent);
    return;
  }
  await restoreSessionTracks(
    session,
    // Read when each device is due, because the person can turn one off meanwhile.
    {
      get micOn() { return !now.micOn && Boolean(consent.preReconnectMedia?.micOn); },
      get cameraOn() { return !now.cameraOn && Boolean(consent.preReconnectMedia?.cameraOn); },
    },
    isStillValid,
    (notBack) => {
      // The line asks for a press, so nothing turns them on later without one.
      const { micOn, cameraOn } = consent.preReconnectMedia ?? wanted;
      consent.preReconnectMedia = { ...wanted, ...consent.preReconnectMedia, micOn: micOn && !notBack.mic, cameraOn: cameraOn && !notBack.camera };
      noteDevicesNotBack(check, notBack);
    }
  );
  // After the next cut the line would speak of devices that are checked again.
  if (!isStillValid()) return;
  const after = localFlags(session.getSnapshot());
  if (after && !isPress) noteDevicesBack(check, { mic: !now.micOn && after.micOn, camera: !now.cameraOn && after.cameraOn });
}

/** The devices no longer wait for Stay: what it would have turned on is what the person wants on. */
export function keepWanted(consent: SessionConsentState, session: MediaSession): void {
  const local = session.getSnapshot().participants.find((p) => p.isLocal);
  consent.preReconnectMedia = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, local);
  consent.pendingConnectRestore = null;
  consent.pendingReconnectRestore = null;
}

/** Called at the press, and by a try that could not be sent. The page follows one withdrawal, the one pressed last. */
export function followWithdrawal(consent: SessionConsentState, recordingId: string): FollowedWithdrawal {
  if (consent.withdrawal?.recordingId !== recordingId) {
    consent.withdrawal = { recordingId, atReconnect: consent.lastReconnectEpoch, isOff: false };
  }
  return consent.withdrawal;
}

/**
 * Where the withdrawal that the page follows stands for the devices, worked out from the press, the cuts since and what
 * is known of its recording. Every place that asks reads it here.
 */
export function followedWithdrawal(consent: SessionConsentState) {
  const followed = consent.withdrawal;
  if (!followed) return null;
  const { recordingId, isOff } = followed;
  const wasCut = consent.lastReconnectEpoch > followed.atReconnect;
  return {
    recordingId,
    isOff,
    isOver: consent.roomCheck.answers?.isOver(recordingId) ?? false,
    /** A try that could not be sent turned the devices off, or a cut before the answer did. */
    areOff: isOff || wasCut,
    /** The end of the recording gives them back: as after any cut, or because the page said that they wait for it. */
    isDueAtEnd: wasCut || (isOff && consent.stoppingRecordingId === recordingId),
  };
}

/** The withdrawal could not be sent: the devices go off, and what the person had on is kept for later. */
export async function turnOffForWithdrawal(session: MediaSession, consent: SessionConsentState, recordingId: string): Promise<void> {
  // A try that fails after the recording has ended keeps nobody out of anything.
  if (consent.roomCheck.answers?.isOver(recordingId)) return;
  keepWanted(consent, session);
  followWithdrawal(consent, recordingId).isOff = true;
  turnDevicesOff(session, consent, true);
  notifyRoomCheck(consent.roomCheck);
  await consent.turningOff;
}

/** That recording ended and no line told the person: the devices stay off, and from here the buttons say what is on. */
export function leaveDevicesOff(consent: SessionConsentState): void {
  consent.withdrawal = null;
  consent.preReconnectMedia = { micOn: false, cameraOn: false, screenSharing: false };
  notifyRoomCheck(consent.roomCheck);
}

/** The withdrawal from that recording, or a Stay after it, has its answer: only the recording that runs now can still keep a device off. */
export function bringBackAfterWithdrawal(
  session: MediaSession, consent: SessionConsentState, isSessionActive: () => boolean, recordingId: string, isPress = false
): void {
  const followed = followedWithdrawal(consent);
  // An answer about a recording before it says nothing about the withdrawal that the page follows now.
  if (followed?.recordingId !== recordingId) return;
  consent.withdrawal = null;
  notifyRoomCheck(consent.roomCheck);
  if (!followed.areOff) return;
  if (!consent.roomCheck.isHolding && consent.roomCheck.answers?.mayPublish()) void bringDevicesBack(session, consent, isSessionActive, isPress);
}

/** Opens the notice of the answer's recording. The hold ends in the same step, so no device can go on in between. */
function askThePerson(params: RoomSnapshotParams, recordingId: string | null): void {
  const { session, epoch, meeting, consent, setPrompt } = params;
  const check = consent.roomCheck;
  const { participants, mutedByHost, isRecording } = session.getSnapshot();
  const base = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, participants.find((p) => p.isLocal));
  // The media session has turned them off already, unless it failed to. A share can have begun since.
  check.isChangingDevices = true;
  turnDevicesOff(session, consent, true);
  const willEnableMic = base.micOn && !mutedByHost;
  const willEnableCamera = base.cameraOn;
  // Without the room's flag it is a notice like any other in the meeting, which closes when the recording ends.
  const reason = isRecording ? 'reconnect' : 'live_start';
  consent.preReconnectMedia = base;
  consent.pendingReconnectRestore = isRecording ? { micOn: willEnableMic, cameraOn: willEnableCamera } : null;
  if (consent.prompt?.reason !== reason || consent.prompt.recordingId !== recordingId) {
    setPrompt(
      buildConsentPrompt(recordingId, reason, {
        willEnableMic,
        willEnableCamera,
        screenShareStopped: base.screenSharing,
        openedAtTerminalSeq: consent.prompt?.openedAtTerminalSeq ?? getTerminalRecordingSeq(epoch, meeting.id),
        isOffUntilStay: true,
        isJoining: consent.prompt?.isJoining,
      })
    );
  }
  endHold(check);
  check.isChangingDevices = false;
  notifyRoomCheck(check);
}

function settle(params: RoomSnapshotParams, answer: Awaited<ReturnType<typeof askForMeeting>>, before: string | null): void {
  const { queryClient, transport, session, epoch, consent, isSessionActive } = params;
  const check = consent.roomCheck;
  const { meeting, stamp } = storeAnswer({ queryClient, transport, epoch, meetingId: params.meeting.id }, answer);
  const roomIsRecording = Boolean(session.getSnapshot().isRecording);
  const { runTracker } = consent;
  const effective = getRoomRecording(meeting, epoch, roomIsRecording, stamp, runTracker);
  check.replacedRecordingId = before === effective.recordingId ? null : before;
  const isUnagreed =
    !leavesOutInRoom(effective, { epoch, meetingId: meeting.id, tracker: runTracker }) &&
    !isHostRecordingStartPending(meeting.id) &&
    isUnconsentedRecording(effective, consent.livekitToken, meeting.id, epoch, runTracker.runId, runTracker.boundByRun);
  if (isUnagreed) {
    askThePerson(params, effective.recordingId);
    return;
  }
  // A notice that waits for Stay has nothing left to ask when the recording is over.
  if (!effective.isActive && (consent.prompt?.reason === 'reconnect' || consent.prompt?.reason === 'connect_race')) {
    keepWanted(consent, session);
    params.setPrompt(null);
  }
  endHold(check);
  if (roomIsRecording) bindConsentedRecordingToRun(runTracker, runTracker.runId, effective.recordingId);
  if (consent.prompt === null) void bringDevicesBack(session, consent, isSessionActive);
  notifyRoomCheck(check);
}

function askAfterReconnect(params: RoomSnapshotParams, before: string | null): void {
  const check = params.consent.roomCheck;
  const question = check.question;
  const isStillValid = () => params.isSessionActive() && check.question === question;
  const ask = (failures: number): void => {
    askForMeeting({ ...params, meetingId: params.meeting.id }).then(
      (answer) => {
        if (isStillValid()) settle(params, answer, before);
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
        check.retryTimer = setTimeout(askNow, QUESTION_RETRY_WAITS_MS[Math.min(failures, QUESTION_RETRY_WAITS_MS.length - 1)]);
        notifyRoomCheck(check);
      }
    );
  };
  ask(0);
}

/** The page has a reason to think that a recording runs, from before or after a cut. */
function knowsRecording(
  consent: SessionConsentState,
  room: { epoch: number; meeting: MeetingDetail | undefined; detailFetched: RoomSnapshotParams['detailFetched']; roomIsRecording: boolean }
): boolean {
  const { runTracker } = consent;
  return (
    consent.prompt !== null || room.roomIsRecording || runTracker.prevRecording ||
    getRoomRecording(room.meeting, room.epoch, false, room.detailFetched, runTracker).isActive
  );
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
  // An end is written down on a word of the server: an event that ends the recording, another recording by name, or
  // an answer that was asked after this one was last named and does not name it. The room and the page's own writes
  // are no such word.
  // It holds until the server names the recording again: a later one can run before the server has named it.
  const seenOver = new Map<string, number>();
  const runsAgain = new Set<string>();
  const isOver = (recordingId: string) => {
    const { epoch, meeting, detailFetched } = known();
    if (hasRecordingEnded(epoch, meetingId, recordingId)) return true;
    const named = namedAt(epoch, meetingId, recordingId);
    if (seenOver.get(recordingId) === named) return true;
    if (seenOver.delete(recordingId)) runsAgain.add(recordingId);
    const running = getRoomRecording(meeting, epoch, false, detailFetched, consent.runTracker);
    const isSaidOver =
      (running.recordingId !== null && running.recordingId !== recordingId) ||
      (detailFetched?.fromFetchStart === true && (detailFetched.seq ?? 0) > named);
    if (isSaidOver) seenOver.set(recordingId, named);
    return isSaidOver;
  };
  const namedAgain = () => {
    const open = openWithdrawals(meetingId);
    const again = open.filter((recordingId) => !isOver(recordingId) && runsAgain.has(recordingId));
    runsAgain.clear();
    return again;
  };
  // From the press on, and for any recording that still runs, whatever became of a withdrawal from one before it.
  const isWithdrawalOpen = () => openWithdrawals(meetingId).some((recordingId) => !isOver(recordingId));
  const isOffForWithdrawal = () => {
    const followed = consent.withdrawal;
    return followed !== null && followed.isOff && hasOpenWithdrawal(followed.recordingId) && !isOver(followed.recordingId);
  };
  const isAllowed = (roomIsRecording: boolean, afterReconnect: boolean): boolean => {
    const now = known();
    if (now.meeting?.kind === 'call') return true;
    if (consent.isLeaving) return false;
    // Whatever the page knows at that moment is from before the cut.
    if (afterReconnect) {
      check.isHolding ||= holdsAfterReconnect(now.epoch, meetingId) || check.knewRecording || knowsRecording(consent, { ...now, roomIsRecording });
    }
    if (check.isHolding || isWithdrawalOpen()) return false;
    if (consent.prompt?.reason === 'reconnect' || consent.prompt?.isOffUntilStay) return false;
    const running = getRoomRecording(now.meeting, now.epoch, roomIsRecording, now.detailFetched, consent.runTracker);
    return (consent.isInMeeting && leavesOutInRoom(running, { epoch: now.epoch, meetingId, tracker: consent.runTracker })) || isRoomRecordingConsented({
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
    check.hasFailed = true;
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
    check.hasFailed = false;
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
  return { mayPublish, isWithdrawalOpen, isOffForWithdrawal, isOver, namedAgain, isTooOld, askAgain, noteFailed };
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
  const wasOff = Boolean(followedWithdrawal(consent)?.areOff);
  consent.withdrawal = null;
  if (prompt.leftOutUntilStay) {
    if (wasOff && !check.isHolding) await bringDevicesBack(session, consent, isSessionActive, true);
    return null;
  }
  if (reason === 'live_start') {
    // The notice has said already that the share was stopped.
    if (consent.preReconnectMedia) consent.preReconnectMedia = { ...consent.preReconnectMedia, screenSharing: false };
    if (!check.isHolding) await bringDevicesBack(session, consent, isSessionActive, true);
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
    if (!(await check.answers.askAgain())) {
      if (isSessionActive()) forgetWantedAfterFailure(consent);
      return null;
    }
  }
  // Right after the join the page names them itself.
  const onFailed = reason === 'connect_race' ? undefined : (notBack: DevicesNotBack) => noteDevicesNotBack(check, notBack);
  return (await restoreSessionTracks(session, restore, isSessionActive, onFailed)) ? restore : null;
}

function followCheck(check: RoomCheck, params: { cut: boolean; reconnected: boolean; holds: boolean; knows: boolean; roomWasRecording: boolean }): void {
  const { cut, reconnected, holds, knows, roomWasRecording } = params;
  // A hold ends only with an answer: a poll in between, or one more cut, does not end it.
  const wasHolding = check.isHolding;
  // A reconnect whose cut the page did not see is a cut too.
  if (cut || (reconnected && (!check.awaitingAnswer || check.isAsking))) startRoomCheck(check, roomWasRecording);
  if (reconnected) check.isAsking = true;
  if (cut || reconnected) {
    check.knewRecording ||= knows;
    check.isHolding = wasHolding || holds || check.knewRecording;
  }
}

export function handleConnectedSnapshotConsent(params: RoomSnapshotParams): void {
  const { session, snapshot, meeting, epoch, consent, detailFetched, isSessionActive, setPrompt } = params;
  const { runTracker, roomCheck: check } = consent;
  const roomIsRecording = Boolean(snapshot.isRecording);
  const roomWasRecording = runTracker.prevRecording;
  const cut = snapshot.connection === 'reconnecting' && !runTracker.prevReconnecting;
  const knows = knowsRecording(consent, { epoch, meeting, detailFetched, roomIsRecording });
  const runId = advanceLivekitRun(runTracker, snapshot);
  const reconnectEpoch = snapshot.reconnectEpoch ?? 0;
  const reconnected = reconnectEpoch > consent.lastReconnectEpoch;
  if (reconnected) consent.lastReconnectEpoch = reconnectEpoch;
  followCheck(check, { cut, reconnected, holds: holdsAfterReconnect(epoch, meeting.id), knows, roomWasRecording });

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
    isOffUntilStay: consent.prompt?.isOffUntilStay,
    isJoining: consent.prompt?.isJoining,
    isLeftOut: consent.prompt?.leftOutUntilStay,
    isWaiting: waitsForAnswer(check),
    prevMedia: consent.preReconnectMedia,
    pendingConnectRestore: consent.pendingConnectRestore,
    detailFetched,
  });
  const wasChangingDevices = check.isChangingDevices || check.renewal !== null;
  if (check.isHolding && !cut && !reconnected && !wasChangingDevices) {
    consent.preReconnectMedia = followHeldDevices(check, consent.preReconnectMedia, localFlags(snapshot));
  } else if (!check.isHolding && !wasChangingDevices && !consent.withdrawal && !(check.awaitingAnswer && !check.isAsking)) {
    // Not while the page follows a withdrawal, nor between a cut and its report: a device can be off then without a
    // press. Presses are noted by themselves.
    consent.preReconnectMedia = decision.nextPreReconnect;
  }
  if (reconnected) check.isChangingDevices = false;
  endFailedCheck(check);
  const back = check.devicesBack;
  const now = localFlags(snapshot);
  if (back && ((back.mic && !now?.micOn) || (back.camera && !now?.cameraOn))) clearDevicesBack(check);
  if (now) forgetDevicesThatAreOn(check, now);
  const turnOff = decision.shouldDisableLocal;
  check.lastLocal = check.isHolding && !turnOff && (reconnected || check.lastLocal) ? localFlags(snapshot) : null;
  if (turnOff) turnDevicesOff(session, consent);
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
