import type { QueryClient } from '@tanstack/react-query';
import { getMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import type { WithActiveRecording } from '../../../api/clients/meetingRecordings';
import {
  advanceLivekitRun,
  bindConsentedRecordingToRun,
  bindLivekitConsentIfReady,
  createLivekitRunTracker,
  isUnconsentedRecording,
  type LivekitConsentToken,
  type LivekitRunTracker,
} from './recordingConsentRunTracker';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getTerminalRecordingSeq, hasRecordingConsent, hasRecordingEnded,
  isHostRecordingStartPending, markRecordingConsented, nextRecordingClockSeq,
  type DetailFetchStamp,
} from './recordingState';
import { disableLocalSessionTracks } from './consentSessionTracks';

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
  prompt: RecordingConsentPrompt | null;
  livekitToken: LivekitConsentToken | null;
  pendingConnectRestore: { micOn: boolean; cameraOn: boolean } | null;
  pendingReconnectRestore: { micOn: boolean; cameraOn: boolean } | null;
  preReconnectMedia: LocalMediaFlags | null;
  lastReconnectEpoch: number;
  runTracker: LivekitRunTracker;
  propDetail: PropDetailTracker<MeetingDetail>;
  reconnectVerifySeq: number;
  reconnectVerifyInFlight: boolean;
}

export function createSessionConsentState(): SessionConsentState {
  return {
    prompt: null,
    livekitToken: null,
    pendingConnectRestore: null,
    pendingReconnectRestore: null,
    preReconnectMedia: null,
    lastReconnectEpoch: 0,
    runTracker: createLivekitRunTracker(),
    propDetail: { key: '', meeting: undefined, stamp: null },
    reconnectVerifySeq: 0,
    reconnectVerifyInFlight: false,
  };
}

export function resetLiveSessionConsent(state: SessionConsentState): void {
  state.livekitToken = null;
  state.preReconnectMedia = null;
  state.lastReconnectEpoch = 0;
  state.reconnectVerifySeq += 1;
  state.reconnectVerifyInFlight = false;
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
  opts?: { willEnableMic?: boolean; willEnableCamera?: boolean; screenShareStopped?: boolean; openedAtTerminalSeq?: number }
): RecordingConsentPrompt {
  return {
    recordingId,
    reason,
    willEnableMic: opts?.willEnableMic ?? false,
    willEnableCamera: opts?.willEnableCamera ?? false,
    screenShareStopped: opts?.screenShareStopped ?? false,
    ...(opts?.openedAtTerminalSeq !== undefined ? { openedAtTerminalSeq: opts.openedAtTerminalSeq } : {}),
  };
}

function resolveReconnectMediaBase(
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
  prevMedia: LocalMediaFlags | null;
  pendingConnectRestore?: { micOn: boolean; cameraOn: boolean } | null;
  reconnectVerifying?: boolean;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
}): ReconnectConsentDecision {
  const {
    meeting, epoch, snapshot, livekitToken, tracker, reconnectIncremented,
    hasOpenPrompt, openPromptReason, prevMedia, pendingConnectRestore, detailFetched,
  } = params;
  const effective = getEffectiveActiveRecording(meeting, epoch, Boolean(snapshot.isRecording), null, detailFetched);
  const unconsented = isUnconsentedRecording(effective, livekitToken, meeting.id, epoch, tracker.runId, tracker.boundByRun);
  const local = snapshot.participants.find((p) => p.isLocal);

  if (reconnectIncremented) {
    if (unconsented && !isHostRecordingStartPending(meeting.id)) {
      const prev = resolveReconnectMediaBase(prevMedia, pendingConnectRestore, local);
      const willEnableMic = prev.micOn && !snapshot.mutedByHost;
      const willEnableCamera = prev.cameraOn;
      return {
        prompt: buildConsentPrompt(effective.recordingId, 'reconnect', {
          willEnableMic,
          willEnableCamera,
          screenShareStopped: prev.screenSharing,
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
    (promptReason === 'reconnect' || promptReason === 'connect_race') &&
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

  if (snapshot.connection === 'connected' && !hasOpenPrompt && !unconsented && local) {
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

export function evaluateConnectedRecording(params: {
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }>;
  epoch: number;
  livekitRecording: boolean;
  livekitToken: LivekitConsentToken | null;
  tracker: LivekitRunTracker;
  openPrompt: RecordingConsentPrompt | null;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
  livekitRose?: { atMs?: number | null; seq?: number | null } | null;
}): { nextLivekitToken: LivekitConsentToken | null; nextPrompt: RecordingConsentPrompt | null } {
  const { meeting, epoch, livekitRecording, livekitToken, tracker, openPrompt, detailFetched, livekitRose } = params;
  const effective = getEffectiveActiveRecording(meeting, epoch, livekitRecording, null, detailFetched, livekitRose);
  const nextLivekitToken = bindLivekitConsentIfReady({ effective, livekitToken, meetingId: meeting.id, epoch, livekitRecording, tracker });

  // A live_start prompt asks about one recording. Once the server reports that recording ended, the prompt closes
  // even while LiveKit still reports isRecording. LiveKit-only activity right after that is the same recording, so it
  // opens nothing; a different recording opens its own prompt below. The rise stamp makes a terminal state received
  // after LiveKit rose end the LiveKit fallback too, so a prompt with no id closes and nothing reopens it.
  // Known limit, as for REC (recordingState.ts:408-411): a late terminal frame of the previous recording after a new LiveKit rise, before that recording's starting frame, delays the new prompt to the next frame or poll; a hidden tab does not poll.
  const promptRecordingId = openPrompt?.reason === 'live_start' ? openPrompt.recordingId : null;
  const promptRecordingEnded = promptRecordingId !== null && hasRecordingEnded(epoch, meeting.id, promptRecordingId);
  if (promptRecordingEnded && (effective.recordingId === null || effective.recordingId === promptRecordingId)) {
    return { nextLivekitToken, nextPrompt: null };
  }
  const livePrompt = promptRecordingEnded ? null : openPrompt;

  // A live_start prompt consents to a running recording; once it ends there is nothing left to consent to.
  if (!effective.isActive) {
    return { nextLivekitToken, nextPrompt: livePrompt?.reason === 'live_start' ? null : livePrompt };
  }
  if (livePrompt !== null) {
    // A live_start prompt follows the recording that is live now, so Stay consents to that recording.
    const nextPrompt =
      effective.recordingId !== null &&
      (livePrompt.recordingId === null || (livePrompt.reason === 'live_start' && livePrompt.recordingId !== effective.recordingId))
        ? { ...livePrompt, recordingId: effective.recordingId }
        : livePrompt;
    return { nextLivekitToken, nextPrompt };
  }
  if (
    isHostRecordingStartPending(meeting.id) ||
    !isUnconsentedRecording(effective, nextLivekitToken, meeting.id, epoch, tracker.runId, tracker.boundByRun)
  ) {
    return { nextLivekitToken, nextPrompt: null };
  }
  return {
    nextLivekitToken,
    nextPrompt: buildConsentPrompt(effective.recordingId, 'live_start', {
      openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meeting.id),
    }),
  };
}

export function resolveDetailFetchedStamp<T extends { id: string }>(
  queryClient: QueryClient,
  epoch: number,
  meeting: T | undefined,
  propTracker: PropDetailTracker<T>
): { atMs: number | null; seq: number | null; fromFetchStart?: boolean | null } | null {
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

  if (
    prompt.recordingId !== null &&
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
    markRecordingConsented(consentedId);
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

export function wrapSessionMediaControls(
  rawSession: MediaSession,
  consent: SessionConsentState,
  isSessionActive: () => boolean
): MediaSession {
  const recordIntent = (track: 'mic' | 'camera' | 'screenShare', on: boolean): void => {
    if (!isSessionActive()) return;
    const snap = rawSession.getSnapshot();
    if (snap.connection !== 'connected' && snap.connection !== 'reconnecting') return;
    const local = snap.participants.find((p) => p.isLocal);
    const base = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, local);
    consent.preReconnectMedia = {
      ...base,
      ...(track === 'mic' ? { micOn: on } : track === 'camera' ? { cameraOn: on } : { screenSharing: on }),
    };
  };
  const toggle = (
    track: 'mic' | 'camera' | 'screenShare',
    invoke: (on: boolean) => Promise<void>,
    isOn: (p: MediaSessionSnapshot['participants'][0]) => boolean
  ) => async (on: boolean): Promise<void> => {
    if (!on) recordIntent(track, false);
    await invoke(on);
    if (on && isSessionActive() && consent.prompt?.reason !== 'reconnect' && consent.prompt?.reason !== 'connect_race') {
      const local = rawSession.getSnapshot().participants.find((p) => p.isLocal);
      if (local && isOn(local)) recordIntent(track, true);
    }
  };
  return {
    getSnapshot: () => rawSession.getSnapshot(),
    subscribe: (listener) => rawSession.subscribe(listener),
    setMicrophone: toggle('mic', (on) => rawSession.setMicrophone(on), (p) => p.micOn),
    setCamera: toggle('camera', (on) => rawSession.setCamera(on), (p) => p.cameraOn),
    setScreenShare: toggle('screenShare', (on) => rawSession.setScreenShare(on), (p) => Boolean(p.screenSharing || p.screenShareAudioOn)),
    setHandRaised: (raised) => rawSession.setHandRaised(raised),
    sendReaction: (reaction) => rawSession.sendReaction(reaction),
    attach: (identity, source, element) => rawSession.attach(identity, source, element),
    ...(rawSession.listDevices ? { listDevices: (kind) => rawSession.listDevices!(kind) } : {}),
    ...(rawSession.getActiveDevice ? { getActiveDevice: (kind) => rawSession.getActiveDevice!(kind) } : {}),
    ...(rawSession.switchDevice ? { switchDevice: (kind, id) => rawSession.switchDevice!(kind, id) } : {}),
    leave: () => rawSession.leave(),
  };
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
  consent.lastReconnectEpoch = initialSnap.reconnectEpoch ?? 0;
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
      openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meetingId),
    });
  }
  if (isStale?.()) return null;
  const local = session.getSnapshot().participants.find((p) => p.isLocal);
  if (local) {
    consent.preReconnectMedia = {
      micOn: local.micOn,
      cameraOn: local.cameraOn,
      screenSharing: Boolean(local.screenSharing || local.screenShareAudioOn),
    };
  }
  return null;
}

export function handleConnectedSnapshotConsent(params: {
  transport: Transport;
  queryClient: QueryClient;
  session: MediaSession;
  snapshot: MediaSessionSnapshot;
  meeting: MeetingDetail;
  epoch: number;
  consent: SessionConsentState;
  detailFetched: { atMs: number | null; seq: number | null } | null;
  isSessionActive: () => boolean;
  setPrompt: (next: RecordingConsentPrompt | null) => void;
}): void {
  const { transport, queryClient, session, snapshot, meeting, epoch, consent, detailFetched, isSessionActive, setPrompt } =
    params;
  const runId = advanceLivekitRun(consent.runTracker, snapshot);
  const snapReconnectEpoch = snapshot.reconnectEpoch ?? 0;
  const reconnectIncremented = snapReconnectEpoch > consent.lastReconnectEpoch;
  if (reconnectIncremented) consent.lastReconnectEpoch = snapReconnectEpoch;

  if (snapshot.isRecording) {
    const eff = getEffectiveActiveRecording(meeting, epoch, true, null, detailFetched);
    bindConsentedRecordingToRun(consent.runTracker, runId, eff.recordingId);
  }

  const decision = evaluateReconnectConsent({
    meeting,
    epoch,
    snapshot,
    livekitToken: consent.livekitToken,
    tracker: consent.runTracker,
    reconnectIncremented,
    hasOpenPrompt: consent.prompt !== null,
    openPromptReason: consent.prompt?.reason ?? null,
    prevMedia: consent.preReconnectMedia,
    pendingConnectRestore: consent.pendingConnectRestore,
    reconnectVerifying: consent.reconnectVerifyInFlight,
    detailFetched,
  });
  consent.preReconnectMedia = decision.nextPreReconnect;
  if (decision.shouldDisableLocal) {
    void disableLocalSessionTracks(session, decision.shouldDisableLocal);
  }
  if (decision.prompt) {
    consent.pendingReconnectRestore = decision.restore;
    setPrompt(decision.prompt);
  }

  if (!reconnectIncremented || !snapshot.isRecording || isHostRecordingStartPending(meeting.id)) return;

  const verifySeq = ++consent.reconnectVerifySeq;
  consent.reconnectVerifyInFlight = true;
  const isStillValid = () => isSessionActive() && consent.reconnectVerifySeq === verifySeq;
  void getMeeting(transport, meeting.id)
    .then(async (fresh) => {
      if (!isStillValid()) return;
      consent.reconnectVerifyInFlight = false;
      queryClient.setQueryData(meetingKeys.detail(epoch, meeting.id), fresh);
      const freshEff = getEffectiveActiveRecording(fresh, epoch, Boolean(session.getSnapshot().isRecording), null, {
        atMs: Date.now(),
        seq: null,
      });
      if (
        isUnconsentedRecording(freshEff, consent.livekitToken, meeting.id, epoch, runId, consent.runTracker.boundByRun) &&
        !isHostRecordingStartPending(meeting.id)
      ) {
        const curLocal = session.getSnapshot().participants.find((p) => p.isLocal);
        const base = resolveReconnectMediaBase(consent.preReconnectMedia, consent.pendingConnectRestore, curLocal);
        await disableLocalSessionTracks(session);
        if (!isStillValid()) return;
        const willEnableMic = base.micOn && !session.getSnapshot().mutedByHost;
        const willEnableCamera = base.cameraOn;
        consent.pendingReconnectRestore = { micOn: willEnableMic, cameraOn: willEnableCamera };
        if (!consent.prompt || consent.prompt.reason !== 'reconnect' || consent.prompt.recordingId !== freshEff.recordingId) {
          setPrompt(
            buildConsentPrompt(freshEff.recordingId, 'reconnect', {
              willEnableMic,
              willEnableCamera,
              screenShareStopped: base.screenSharing,
              openedAtTerminalSeq: consent.prompt?.openedAtTerminalSeq ?? getTerminalRecordingSeq(epoch, meeting.id),
            })
          );
        }
        const afterLocal = session.getSnapshot().participants.find((p) => p.isLocal);
        if (afterLocal && (afterLocal.micOn || afterLocal.cameraOn || afterLocal.screenSharing || afterLocal.screenShareAudioOn)) {
          void disableLocalSessionTracks(session, {
            mic: afterLocal.micOn,
            camera: afterLocal.cameraOn,
            screenShare: Boolean(afterLocal.screenSharing || afterLocal.screenShareAudioOn),
          });
        }
        return;
      }
      bindConsentedRecordingToRun(consent.runTracker, runId, freshEff.recordingId);
      const curSnap = session.getSnapshot();
      const curLocal = curSnap.participants.find((p) => p.isLocal);
      if (consent.prompt === null && curSnap.connection === 'connected' && curLocal) {
        consent.preReconnectMedia = {
          micOn: curLocal.micOn,
          cameraOn: curLocal.cameraOn,
          screenSharing: Boolean(curLocal.screenSharing || curLocal.screenShareAudioOn),
        };
      }
    })
    .catch(() => {
      if (isStillValid()) consent.reconnectVerifyInFlight = false;
    });
}
