import type { QueryClient } from '@tanstack/react-query';
import type { MeetingDetail } from '../../../api/clients/meetings';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import type { WithActiveRecording } from '../../../api/clients/meetingRecordings';
import {
  advanceLivekitRun,
  bindConsentedRecordingToRun,
  bindLivekitConsentIfReady,
  createLivekitRunTracker,
  getRoomRecording,
  isServerNoneTooOld,
  isUnconsentedRecording,
  type LivekitConsentToken,
  type LivekitRunTracker,
  type ServerAnswer,
} from './recordingConsentRunTracker';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getTerminalRecordingSeq, hasRecordingConsent, hasRecordingEnded,
  isHostRecordingStartPending, markRecordingConsented, nextRecordingClockSeq,
  type DetailFetchStamp, type EffectiveActiveRecording,
} from './recordingState';
import { disableLocalSessionTracks } from './consentSessionTracks';
import { fitNoticeToRecorder, leavesOutInRoom } from './recordingNoticeDevices';
import { createRoomCheck, resetRoomCheck, waitsForAnswer, type RoomCheck } from './recordingRoomCheck';
import type { SendingHold } from './recordingSendingWait';

export {
  advanceLivekitRun,
  bindConsentedRecordingToRun,
  bindLivekitConsentIfReady,
  createLivekitRunTracker,
  isLivekitTokenActive,
  isRoomRecordingConsented,
  isUnconsentedRecording,
  type LivekitConsentToken,
  type LivekitRunTracker,
} from './recordingConsentRunTracker';
export { disableLocalSessionTracks, restoreSessionTracks } from './consentSessionTracks';

export type RecordingConsentReason =
  | 'pre_join'
  | 'lobby'
  | 'post_join'
  | 'connect_race'
  | 'live_start'
  | 'reconnect';

export interface RecordingConsentPrompt {
  recordingId: string | null;
  reason: RecordingConsentReason;
  willEnableMic: boolean;
  willEnableCamera: boolean;
  screenShareStopped: boolean;
  openedAtTerminalSeq?: number;
  /** The recorder leaves the person out until Stay, so this notice keeps no device off. */
  leftOutUntilStay?: boolean;
  /** The devices went off for this notice, or were never on. They come with Stay, whatever the page learns meanwhile. */
  isOffUntilStay?: boolean;
  /** The person has not answered since they joined, so a recording that follows leaves the devices off too. */
  isJoining?: boolean;
}

export interface LocalMediaFlags {
  micOn: boolean;
  cameraOn: boolean;
  screenSharing: boolean;
}

export interface ReconnectConsentDecision {
  prompt: RecordingConsentPrompt | null;
  restore: { micOn: boolean; cameraOn: boolean } | null;
  nextPreReconnect: LocalMediaFlags | null;
  shouldDisableLocal: { mic: boolean; camera: boolean; screenShare: boolean } | null;
}

export interface PropDetailTracker<T> {
  key: string;
  meeting: T | undefined;
  stamp: DetailFetchStamp | null;
}

export interface SessionConsentState {
  /** The connection is made and its first check is done. Until then the person is joining, and is asked before a device is on. */
  isInMeeting: boolean;
  /** Leave was pressed on the notice: no device comes on any more, also while another is still on its way off. */
  isLeaving: boolean;
  prompt: RecordingConsentPrompt | null;
  livekitToken: LivekitConsentToken | null;
  pendingConnectRestore: { micOn: boolean; cameraOn: boolean } | null;
  pendingReconnectRestore: { micOn: boolean; cameraOn: boolean } | null;
  preReconnectMedia: LocalMediaFlags | null;
  lastReconnectEpoch: number;
  runTracker: LivekitRunTracker;
  propDetail: PropDetailTracker<MeetingDetail>;
  roomCheck: RoomCheck;
  /** Pending while the page's own turning off has not reached the media session. */
  turningOff: Promise<void> | null;
  /** The withdrawal that the person pressed last, until the page has dealt with its answer, a Stay or the end of its recording. */
  withdrawal: FollowedWithdrawal | null;
  /** The recording that the page last saw stopping. */
  stoppingRecordingId: string | null;
  /** Set from a press on Withdraw on, also after a refusal: nothing of the person goes out meanwhile. */
  sendingHold: SendingHold | null;
}

export interface FollowedWithdrawal {
  recordingId: string;
  /** `lastReconnectEpoch` at the press, to tell whether the connection was cut since. */
  atReconnect: number;
  /** A try could not be sent, so the page turned the devices off. */
  isOff: boolean;
}

export function createSessionConsentState(): SessionConsentState {
  return {
    isInMeeting: false,
    isLeaving: false,
    prompt: null,
    livekitToken: null,
    pendingConnectRestore: null,
    pendingReconnectRestore: null,
    preReconnectMedia: null,
    lastReconnectEpoch: 0,
    runTracker: createLivekitRunTracker(),
    propDetail: { key: '', meeting: undefined, stamp: null },
    roomCheck: createRoomCheck(),
    turningOff: null,
    withdrawal: null,
    stoppingRecordingId: null,
    sendingHold: null,
  };
}

export function resetLiveSessionConsent(state: SessionConsentState): void {
  state.isInMeeting = false;
  state.isLeaving = false;
  state.livekitToken = null;
  state.preReconnectMedia = null;
  state.lastReconnectEpoch = 0;
  state.turningOff = null;
  state.withdrawal = null;
  state.stoppingRecordingId = null;
  // Not released: the session is on its way out, and sends nothing more until it is gone.
  clearTimeout(state.sendingHold?.namedTimer);
  state.sendingHold = null;
  resetRoomCheck(state.roomCheck);
  state.runTracker = createLivekitRunTracker();
}

export function resetSessionConsentState(state: SessionConsentState): void {
  resetLiveSessionConsent(state);
  state.pendingConnectRestore = null;
  state.pendingReconnectRestore = null;
  state.prompt = null;
}

export function buildConsentPrompt(
  recordingId: string | null,
  reason: RecordingConsentReason,
  opts?: Partial<Omit<RecordingConsentPrompt, 'recordingId' | 'reason'>>
): RecordingConsentPrompt {
  return {
    recordingId,
    reason,
    willEnableMic: opts?.willEnableMic ?? false,
    willEnableCamera: opts?.willEnableCamera ?? false,
    screenShareStopped: opts?.screenShareStopped ?? false,
    ...(opts?.openedAtTerminalSeq !== undefined ? { openedAtTerminalSeq: opts.openedAtTerminalSeq } : {}),
    ...(opts?.leftOutUntilStay ? { leftOutUntilStay: true } : {}),
    ...(opts?.isOffUntilStay ? { isOffUntilStay: true } : {}),
    ...(opts?.isJoining ? { isJoining: true } : {}),
  };
}

export function resolveReconnectMediaBase(
  prevMedia: LocalMediaFlags | null,
  pendingConnectRestore: { micOn: boolean; cameraOn: boolean } | null | undefined,
  local?: { micOn: boolean; cameraOn: boolean; screenSharing: boolean; screenShareAudioOn?: boolean }
): LocalMediaFlags {
  return (
    prevMedia ??
    (pendingConnectRestore ? { ...pendingConnectRestore, screenSharing: false } : null) ??
    (local
      ? {
          micOn: local.micOn,
          cameraOn: local.cameraOn,
          screenSharing: Boolean(local.screenSharing || local.screenShareAudioOn),
        }
      : null) ??
    { micOn: false, cameraOn: false, screenSharing: false }
  );
}

export function evaluateReconnectConsent(params: {
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }>;
  epoch: number;
  snapshot: MediaSessionSnapshot;
  livekitToken: LivekitConsentToken | null;
  tracker: LivekitRunTracker;
  reconnectIncremented: boolean;
  hasOpenPrompt: boolean;
  openPromptReason?: RecordingConsentReason | null;
  isOffUntilStay?: boolean;
  isJoining?: boolean;
  /** The open notice keeps no device off. */
  isLeftOut?: boolean;
  /** The devices wait for the server's answer after a cut. */
  isWaiting?: boolean;
  prevMedia: LocalMediaFlags | null;
  pendingConnectRestore?: { micOn: boolean; cameraOn: boolean } | null;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
}): ReconnectConsentDecision {
  const {
    meeting, epoch, snapshot, livekitToken, tracker, reconnectIncremented,
    hasOpenPrompt, openPromptReason, isOffUntilStay, isJoining, isLeftOut, isWaiting, prevMedia, pendingConnectRestore, detailFetched,
  } = params;
  const effective = getEffectiveActiveRecording(meeting, epoch, Boolean(snapshot.isRecording), null, detailFetched);
  const unconsented = isUnconsentedRecording(effective, livekitToken, meeting.id, epoch, tracker.runId, tracker.boundByRun);
  const holdsDevices = unconsented && (isWaiting || isOffUntilStay || !leavesOutInRoom(effective, { epoch, meetingId: meeting.id, tracker }));
  const local = snapshot.participants.find((p) => p.isLocal);

  if (reconnectIncremented) {
    if (holdsDevices && !isHostRecordingStartPending(meeting.id)) {
      const prev = resolveReconnectMediaBase(prevMedia, pendingConnectRestore, local);
      const willEnableMic = prev.micOn && !snapshot.mutedByHost;
      const willEnableCamera = prev.cameraOn;
      return {
        prompt: buildConsentPrompt(effective.recordingId, 'reconnect', {
          willEnableMic,
          willEnableCamera,
          screenShareStopped: prev.screenSharing,
          isOffUntilStay,
          isJoining,
          openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meeting.id),
        }),
        restore: { micOn: willEnableMic, cameraOn: willEnableCamera },
        nextPreReconnect: prevMedia,
        shouldDisableLocal: {
          mic: Boolean(local?.micOn),
          camera: Boolean(local?.cameraOn),
          screenShare: Boolean(local?.screenSharing || local?.screenShareAudioOn),
        },
      };
    }
    return { prompt: null, restore: null, nextPreReconnect: prevMedia, shouldDisableLocal: null };
  }

  const promptReason = openPromptReason ?? null;
  if (
    (promptReason === 'reconnect' || promptReason === 'connect_race' || (promptReason === 'live_start' && holdsDevices)) &&
    local &&
    (local.micOn || local.cameraOn || local.screenSharing || local.screenShareAudioOn)
  ) {
    return {
      prompt: null,
      restore: null,
      nextPreReconnect: prevMedia,
      shouldDisableLocal: {
        mic: local.micOn,
        camera: local.cameraOn,
        screenShare: Boolean(local.screenSharing || local.screenShareAudioOn),
      },
    };
  }

  if (snapshot.connection === 'connected' && (!hasOpenPrompt || isLeftOut) && !holdsDevices && local) {
    return {
      prompt: null,
      restore: null,
      nextPreReconnect: {
        micOn: local.micOn,
        cameraOn: local.cameraOn,
        screenSharing: Boolean(local.screenSharing || local.screenShareAudioOn),
      },
      shouldDisableLocal: null,
    };
  }
  return { prompt: null, restore: null, nextPreReconnect: prevMedia, shouldDisableLocal: null };
}

/** A notice that keeps the devices off since the page connected, or came back after a cut. */
const waitsSinceConnection = (prompt: RecordingConsentPrompt): boolean =>
  prompt.reason === 'reconnect' || prompt.reason === 'connect_race';

/**
 * Nothing is being recorded any more, as far as such a notice may go by it: the server has said so, or the room has
 * stopped while no recording had a name. A word that another recording ended is not enough, and the page can draw the
 * meeting from before the answer that opened the notice.
 */
function isSaidToBeOver(
  prompt: RecordingConsentPrompt,
  effective: EffectiveActiveRecording,
  livekitRecording: boolean,
  detailFetched: ServerAnswer | null | undefined,
  tracker: LivekitRunTracker
): boolean {
  if (effective.isActive) return false;
  if (prompt.recordingId === null && !livekitRecording && tracker.fellSeq !== null) return true;
  return Boolean(detailFetched?.fromFetchStart) && !detailFetched?.namesActive && !isServerNoneTooOld(effective, detailFetched, tracker);
}

export function evaluateConnectedRecording(params: {
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }>;
  epoch: number;
  livekitRecording: boolean;
  livekitToken: LivekitConsentToken | null;
  tracker: LivekitRunTracker;
  openPrompt: RecordingConsentPrompt | null;
  detailFetched?: ServerAnswer | null;
  roomCheck?: RoomCheck;
}): { nextLivekitToken: LivekitConsentToken | null; nextPrompt: RecordingConsentPrompt | null } {
  const { meeting, epoch, livekitRecording, livekitToken, tracker, openPrompt, detailFetched, roomCheck } = params;
  const effective = getRoomRecording(meeting, epoch, livekitRecording, detailFetched, tracker);
  // What the page knew before a cut says nothing about the recording that runs after it.
  const isWaiting = roomCheck !== undefined && waitsForAnswer(roomCheck);
  const leavesOut = !isWaiting && leavesOutInRoom(effective, { epoch, meetingId: meeting.id, tracker });
  const nextLivekitToken = bindLivekitConsentIfReady({ effective, livekitToken, meetingId: meeting.id, epoch, livekitRecording, tracker });

  // A prompt inside the room asks about one recording. Once the server reports that recording ended, the prompt closes
  // even while LiveKit still reports isRecording. LiveKit-only activity right after that is the same recording, so it
  // opens nothing; a different recording opens its own prompt below. The rise stamp makes a terminal state received
  // after LiveKit rose end the LiveKit fallback too, so a prompt with no id closes and nothing reopens it.
  // Known limit, as for REC (recordingState.ts:408-411): a late terminal frame of the previous recording after a new LiveKit rise, before that recording's starting frame, delays the new prompt to the next frame or poll; a hidden tab does not poll.
  // While the room still records, the prompt of a person who is joining waits for the server's next word, and moves to the next recording with it.
  const isInRoom = openPrompt !== null && (openPrompt.reason === 'live_start' || waitsSinceConnection(openPrompt));
  const waitsForNext = Boolean(openPrompt?.isJoining) && livekitRecording;
  const isAboutOne = isInRoom && !waitsForNext;
  const promptRecordingId = isAboutOne ? openPrompt.recordingId : null;
  const promptRecordingEnded = promptRecordingId !== null && hasRecordingEnded(epoch, meeting.id, promptRecordingId);
  if (promptRecordingEnded && (effective.recordingId === null || effective.recordingId === promptRecordingId)) {
    return { nextLivekitToken, nextPrompt: null };
  }
  const livePrompt = promptRecordingEnded && !openPrompt?.isJoining ? null : openPrompt;

  // A live_start prompt consents to a running recording; once it ends there is nothing left to consent to.
  if (!effective.isActive) {
    const isOver =
      (livePrompt?.reason === 'live_start' && !waitsForNext) ||
      (livePrompt !== null && (waitsForNext || waitsSinceConnection(livePrompt)) && isSaidToBeOver(livePrompt, effective, livekitRecording, detailFetched, tracker));
    return { nextLivekitToken, nextPrompt: isOver ? null : livePrompt };
  }
  if (livePrompt !== null) {
    // A prompt in the meeting follows the recording that is live now, so the person reads about the one that Stay is for.
    const named =
      effective.recordingId !== null && livePrompt.recordingId !== effective.recordingId && (livePrompt.recordingId === null || isInRoom)
        ? // What the page did for one recording says nothing about the next one. Whoever still joins has the devices off for any.
          { ...livePrompt, recordingId: effective.recordingId, isOffUntilStay: livePrompt.isOffUntilStay && (livePrompt.recordingId === null || livePrompt.isJoining) }
        : livePrompt;
    return { nextLivekitToken, nextPrompt: fitNoticeToRecorder(named, effective.recordingId, leavesOut, isWaiting) };
  }
  if (
    isHostRecordingStartPending(meeting.id) ||
    // The server is being asked, so a flag that was up before the cut opens no notice.
    (roomCheck?.isHolding && roomCheck.roomWasRecording && effective.recordingId === null) ||
    !isUnconsentedRecording(effective, nextLivekitToken, meeting.id, epoch, tracker.runId, tracker.boundByRun)
  ) {
    return { nextLivekitToken, nextPrompt: null };
  }
  return {
    nextLivekitToken,
    nextPrompt: buildConsentPrompt(effective.recordingId, 'live_start', {
      openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meeting.id),
      leftOutUntilStay: leavesOut,
      isOffUntilStay: !leavesOut && !isWaiting,
    }),
  };
}

export function resolveDetailFetchedStamp<T extends { id: string }>(
  queryClient: QueryClient,
  epoch: number,
  meeting: T | undefined,
  propTracker: PropDetailTracker<T>
): { atMs: number | null; seq: number | null; fromFetchStart?: boolean | null; namesActive?: boolean } | null {
  if (!meeting) return null;
  const stamped = getDetailFetchedStamp(epoch, meeting.id);
  if (stamped) return stamped;

  const queryState = queryClient.getQueryState(meetingKeys.detail(epoch, meeting.id));
  if (queryState && queryState.dataUpdatedAt > 0) return { atMs: queryState.dataUpdatedAt, seq: null, fromFetchStart: false };

  const key = `${epoch}:${meeting.id}`;
  if (propTracker.key !== key) {
    propTracker.key = key;
    propTracker.meeting = meeting;
    propTracker.stamp = null;
    return null;
  }
  if (propTracker.meeting !== meeting) {
    propTracker.meeting = meeting;
    propTracker.stamp = { atMs: Date.now(), seq: nextRecordingClockSeq(), fromFetchStart: false };
  }
  return propTracker.stamp;
}

export function findUnconsentedPreConnectPrompt(params: {
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }> | null | undefined;
  epoch: number;
  reason: 'pre_join' | 'lobby' | 'post_join';
  livekitToken: LivekitConsentToken | null;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
}): RecordingConsentPrompt | null {
  const { meeting, epoch, reason, livekitToken, detailFetched } = params;
  if (!meeting || meeting.kind === 'call') return null;
  const effective = getEffectiveActiveRecording(meeting, epoch, false, null, detailFetched);
  if (!isUnconsentedRecording(effective, livekitToken, meeting.id, epoch)) return null;
  return buildConsentPrompt(effective.recordingId, reason, {
    openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meeting.id),
  });
}

export function resolveConsentAcceptance(params: {
  prompt: RecordingConsentPrompt;
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }>;
  epoch: number;
  isRecordingNow: boolean;
  tracker: LivekitRunTracker;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
}):
  | { kind: 'reprompt'; nextPrompt: RecordingConsentPrompt }
  | { kind: 'accepted'; nextLivekitToken: LivekitConsentToken | null } {
  const { prompt, meeting, epoch, isRecordingNow, tracker, detailFetched } = params;
  const currentEffective =
    meeting.kind === 'call' ? null : getEffectiveActiveRecording(meeting, epoch, isRecordingNow, null, detailFetched);

  // The press is for the recording that the notice showed. One that had no name then is not the one that has a name now.
  if (
    currentEffective?.isActive &&
    currentEffective.recordingId &&
    currentEffective.recordingId !== prompt.recordingId &&
    !hasRecordingConsent(currentEffective.recordingId)
  ) {
    return { kind: 'reprompt', nextPrompt: { ...prompt, recordingId: currentEffective.recordingId } };
  }

  // The prompt's recording already ended, so Stay must not consent to it. Consent binds to the live recording only
  // when it is consented already; an unconsented live recording was reprompted above.
  if (prompt.recordingId !== null && hasRecordingEnded(epoch, meeting.id, prompt.recordingId)) {
    const liveId = currentEffective?.isActive ? currentEffective.recordingId : null;
    if (isRecordingNow && liveId && !hasRecordingEnded(epoch, meeting.id, liveId)) {
      bindConsentedRecordingToRun(tracker, tracker.runId, liveId);
    }
    return { kind: 'accepted', nextLivekitToken: null };
  }

  const consentedId = prompt.recordingId ?? currentEffective?.recordingId ?? null;
  if (consentedId) {
    markRecordingConsented(consentedId, meeting.id);
    if (isRecordingNow) bindConsentedRecordingToRun(tracker, tracker.runId, consentedId);
    return { kind: 'accepted', nextLivekitToken: null };
  }

  const currentTerminalSeq = getTerminalRecordingSeq(epoch, meeting.id);
  const openedAtTerminalSeq = prompt.openedAtTerminalSeq ?? currentTerminalSeq;
  if (isRecordingNow && tracker.runId > 0) {
    if (currentTerminalSeq === openedAtTerminalSeq) {
      return {
        kind: 'accepted',
        nextLivekitToken: {
          meetingId: meeting.id,
          epoch,
          livekitRunId: tracker.runId,
          bound: false,
          createdAtTerminalSeq: openedAtTerminalSeq,
        },
      };
    }
    if (!tracker.boundByRun.has(tracker.runId)) tracker.boundByRun.set(tracker.runId, '__terminal__');
  }
  return { kind: 'accepted', nextLivekitToken: null };
}

export async function applyInitialConnectRecordingGate(params: {
  session: MediaSession;
  meeting: MeetingDetail | undefined;
  meetingId: string;
  epoch: number;
  prefs: { micOn: boolean; cameraOn: boolean };
  consent: SessionConsentState;
  detailFetched: { atMs: number | null; seq: number | null } | null;
  isStale?: () => boolean;
}): Promise<RecordingConsentPrompt | null> {
  const { session, meeting, meetingId, epoch, prefs, consent, detailFetched, isStale } = params;
  const initialSnap = session.getSnapshot();
  const initialRunId = advanceLivekitRun(consent.runTracker, initialSnap);
  const isCall = meeting?.kind === 'call';
  const connectEffective = isCall
    ? null
    : getEffectiveActiveRecording(meeting, epoch, Boolean(initialSnap.isRecording), null, detailFetched);
  if (connectEffective?.recordingId) {
    bindConsentedRecordingToRun(consent.runTracker, initialRunId, connectEffective.recordingId);
  }
  const needsConnectRace = Boolean(
    connectEffective &&
      isUnconsentedRecording(connectEffective, consent.livekitToken, meetingId, epoch, initialRunId, consent.runTracker.boundByRun)
  );
  consent.isInMeeting = true;
  if (needsConnectRace && connectEffective) {
    const snapLocal = initialSnap.participants.find((p) => p.isLocal);
    const screenShareStopped = Boolean(snapLocal?.screenSharing || snapLocal?.screenShareAudioOn);
    await disableLocalSessionTracks(session);
    if (isStale?.()) return null;
    consent.pendingConnectRestore = { micOn: prefs.micOn, cameraOn: prefs.cameraOn };
    return buildConsentPrompt(connectEffective.recordingId, 'connect_race', {
      willEnableMic: prefs.micOn,
      willEnableCamera: prefs.cameraOn,
      screenShareStopped,
      isOffUntilStay: true,
      isJoining: true,
      openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meetingId),
    });
  }
  if (isStale?.()) return null;
  const current = session.getSnapshot();
  const local = current.participants.find((p) => p.isLocal);
  if (current.connection !== 'connected' || current.reconnectEpoch) {
    // Cut while it was still connecting: the devices say nothing about what the person chose.
    consent.preReconnectMedia = { ...prefs, screenSharing: false };
  } else if (local) {
    consent.preReconnectMedia = {
      micOn: local.micOn,
      cameraOn: local.cameraOn,
      screenSharing: Boolean(local.screenSharing || local.screenShareAudioOn),
    };
  }
  return null;
}
