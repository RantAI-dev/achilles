import type { QueryClient } from '@tanstack/react-query';
import { getMeeting, type MeetingDetail } from '../../../api/clients/meetings';
import type { Transport } from '../../../api/http';
import type { MediaSession, MediaSessionSnapshot } from '../../../api/media/mediaSession';
import { meetingKeys } from '../../../api/queries/meetingKeys';
import type { WithActiveRecording } from '../../../api/recordingContractStandIn';
import {
  getDetailFetchedStamp, getEffectiveActiveRecording, getTerminalRecordingSeq, hasRecordingConsent,
  isHostRecordingStartPending, markRecordingConsented, nextRecordingClockSeq,
  type DetailFetchStamp, type EffectiveActiveRecording,
} from './recordingState';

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

export interface LivekitConsentToken {
  meetingId: string;
  epoch: number;
  livekitRunId: number;
  bound: boolean;
  createdAtTerminalSeq: number;
}

export interface LivekitRunTracker {
  runId: number;
  prevRecording: boolean;
  prevReconnectEpoch: number;
  boundByRun: Map<number, string>;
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

export function createLivekitRunTracker(): LivekitRunTracker {
  return { runId: 0, prevRecording: false, prevReconnectEpoch: 0, boundByRun: new Map() };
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

export function advanceLivekitRun(
  tracker: LivekitRunTracker,
  snapshot: Pick<MediaSessionSnapshot, 'isRecording' | 'reconnectEpoch'>
): number {
  const isRec = Boolean(snapshot.isRecording);
  const recEpoch = snapshot.reconnectEpoch ?? 0;
  const reconnectBumped = recEpoch > tracker.prevReconnectEpoch;
  if (isRec && (!tracker.prevRecording || reconnectBumped)) tracker.runId += 1;
  tracker.prevRecording = isRec;
  tracker.prevReconnectEpoch = recEpoch;
  return tracker.runId;
}

export function bindConsentedRecordingToRun(
  tracker: LivekitRunTracker,
  runId: number,
  recordingId: string | null | undefined
): void {
  if (runId > 0 && recordingId && hasRecordingConsent(recordingId)) {
    tracker.boundByRun.set(runId, recordingId);
  }
}

export function isLivekitTokenActive(
  token: LivekitConsentToken | null,
  meetingId: string,
  epoch: number,
  livekitRunId: number
): boolean {
  return Boolean(
    token &&
      !token.bound &&
      token.meetingId === meetingId &&
      token.epoch === epoch &&
      token.livekitRunId === livekitRunId &&
      livekitRunId > 0
  );
}

export function isUnconsentedRecording(
  effective: EffectiveActiveRecording,
  livekitToken: LivekitConsentToken | null,
  meetingId: string,
  epoch: number,
  livekitRunId = 0,
  boundByRun?: ReadonlyMap<number, string>
): boolean {
  if (!effective.isActive) return false;
  if (effective.recordingId) return !hasRecordingConsent(effective.recordingId);
  if (livekitRunId > 0 && boundByRun?.has(livekitRunId)) return false;
  return !isLivekitTokenActive(livekitToken, meetingId, epoch, livekitRunId);
}

export function bindLivekitConsentIfReady(params: {
  effective: EffectiveActiveRecording;
  livekitToken: LivekitConsentToken | null;
  meetingId: string;
  epoch: number;
  livekitRecording: boolean;
  tracker: LivekitRunTracker;
}): LivekitConsentToken | null {
  const { effective, livekitToken, meetingId, epoch, livekitRecording, tracker } = params;
  const runId = tracker.runId;
  if (livekitRecording && runId > 0 && effective.isActive && effective.recordingId) {
    bindConsentedRecordingToRun(tracker, runId, effective.recordingId);
  }
  if (!isLivekitTokenActive(livekitToken, meetingId, epoch, runId) || !livekitRecording) {
    return null;
  }
  if (getTerminalRecordingSeq(epoch, meetingId) > livekitToken!.createdAtTerminalSeq) {
    if (runId > 0 && !tracker.boundByRun.has(runId)) tracker.boundByRun.set(runId, '__terminal__');
    return null;
  }
  if (effective.isActive && effective.recordingId) {
    markRecordingConsented(effective.recordingId);
    if (runId > 0) tracker.boundByRun.set(runId, effective.recordingId);
    return null;
  }
  return effective.isActive ? livekitToken : null;
}

export function isRoomRecordingConsented(params: {
  meeting: WithActiveRecording<{ id: string; kind?: string; updatedAt?: string }> | null | undefined;
  meetingId: string;
  epoch: number;
  roomIsRecording?: boolean;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
  livekitToken?: LivekitConsentToken | null;
  tracker?: LivekitRunTracker;
}): boolean {
  const { meeting, meetingId, epoch, roomIsRecording, detailFetched, livekitToken, tracker } = params;
  if (meeting?.kind === 'call') return true;
  if (isHostRecordingStartPending(meetingId)) return true;
  const effective = getEffectiveActiveRecording(meeting, epoch, Boolean(roomIsRecording), null, detailFetched);
  if (!effective.isActive) return true;
  if (effective.recordingId) return hasRecordingConsent(effective.recordingId);
  const runId = tracker?.runId ?? 0;
  if (runId > 0 && tracker?.boundByRun.has(runId)) return true;
  return Boolean(
    isLivekitTokenActive(livekitToken ?? null, meetingId, epoch, runId) &&
      livekitToken &&
      getTerminalRecordingSeq(epoch, meetingId) <= livekitToken.createdAtTerminalSeq
  );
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
  local?: { micOn: boolean; cameraOn: boolean; screenSharing: boolean }
): LocalMediaFlags {
  return (
    prevMedia ??
    (pendingConnectRestore ? { ...pendingConnectRestore, screenSharing: false } : null) ??
    (local ? { micOn: local.micOn, cameraOn: local.cameraOn, screenSharing: local.screenSharing } : null) ??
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
  prevMedia: LocalMediaFlags | null;
  pendingConnectRestore?: { micOn: boolean; cameraOn: boolean } | null;
  reconnectVerifying?: boolean;
  detailFetched?: { atMs?: number | null; seq?: number | null } | null;
}): ReconnectConsentDecision {
  const {
    meeting, epoch, snapshot, livekitToken, tracker, reconnectIncremented,
    hasOpenPrompt, prevMedia, pendingConnectRestore, reconnectVerifying, detailFetched,
  } = params;
  const effective = getEffectiveActiveRecording(meeting, epoch, Boolean(snapshot.isRecording), null, detailFetched);
  const unconsented = isUnconsentedRecording(effective, livekitToken, meeting.id, epoch, tracker.runId, tracker.boundByRun);
  const local = snapshot.participants.find((p) => p.isLocal);

  if (reconnectIncremented) {
    if (unconsented && !isHostRecordingStartPending(meeting.id)) {
      const prev = resolveReconnectMediaBase(prevMedia, pendingConnectRestore);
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
          screenShare: Boolean(local?.screenSharing),
        },
      };
    }
    return { prompt: null, restore: null, nextPreReconnect: prevMedia, shouldDisableLocal: null };
  }

  if (snapshot.connection === 'connected' && !hasOpenPrompt && !reconnectVerifying && !unconsented && local) {
    return {
      prompt: null,
      restore: null,
      nextPreReconnect: { micOn: local.micOn, cameraOn: local.cameraOn, screenSharing: local.screenSharing },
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
}): { nextLivekitToken: LivekitConsentToken | null; nextPrompt: RecordingConsentPrompt | null } {
  const { meeting, epoch, livekitRecording, livekitToken, tracker, openPrompt, detailFetched } = params;
  const effective = getEffectiveActiveRecording(meeting, epoch, livekitRecording, null, detailFetched);
  const nextLivekitToken = bindLivekitConsentIfReady({ effective, livekitToken, meetingId: meeting.id, epoch, livekitRecording, tracker });

  if (!effective.isActive) return { nextLivekitToken, nextPrompt: openPrompt };
  if (openPrompt !== null) {
    const nextPrompt =
      openPrompt.recordingId === null && effective.recordingId !== null
        ? { ...openPrompt, recordingId: effective.recordingId }
        : openPrompt;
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
): { atMs: number | null; seq: number | null } | null {
  if (!meeting) return null;
  const stamped = getDetailFetchedStamp(epoch, meeting.id);
  if (stamped) return stamped;

  const queryState = queryClient.getQueryState(meetingKeys.detail(epoch, meeting.id));
  if (queryState && queryState.dataUpdatedAt > 0) return { atMs: queryState.dataUpdatedAt, seq: null };

  const key = `${epoch}:${meeting.id}`;
  if (propTracker.key !== key) {
    propTracker.key = key;
    propTracker.meeting = meeting;
    propTracker.stamp = null;
    return null;
  }
  if (propTracker.meeting !== meeting) {
    propTracker.meeting = meeting;
    propTracker.stamp = { atMs: Date.now(), seq: nextRecordingClockSeq() };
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

export async function disableLocalSessionTracks(
  session: MediaSession,
  flags?: { mic?: boolean; camera?: boolean; screenShare?: boolean }
): Promise<void> {
  const local = flags ? null : session.getSnapshot().participants.find((p) => p.isLocal);
  const mic = flags ? Boolean(flags.mic) : Boolean(local?.micOn);
  const cam = flags ? Boolean(flags.camera) : Boolean(local?.cameraOn);
  const screen = flags ? Boolean(flags.screenShare) : Boolean(local?.screenSharing);
  await Promise.all([
    mic ? session.setMicrophone(false).catch(() => undefined) : Promise.resolve(),
    cam ? session.setCamera(false).catch(() => undefined) : Promise.resolve(),
    screen ? session.setScreenShare(false).catch(() => undefined) : Promise.resolve(),
  ]);
}

export async function restoreSessionTracks(
  session: MediaSession,
  restore: { micOn: boolean; cameraOn: boolean },
  isStillValid: () => boolean
): Promise<boolean> {
  if (!isStillValid()) return false;
  if (restore.micOn && !session.getSnapshot().mutedByHost) {
    await session.setMicrophone(true).catch(() => undefined);
    if (!isStillValid()) return false;
  }
  if (restore.cameraOn) {
    await session.setCamera(true).catch(() => undefined);
    if (!isStillValid()) return false;
  }
  return true;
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

export async function applyInitialConnectRecordingGate(params: {
  session: MediaSession;
  meeting: MeetingDetail | undefined;
  meetingId: string;
  epoch: number;
  prefs: { micOn: boolean; cameraOn: boolean };
  consent: SessionConsentState;
  detailFetched: { atMs: number | null; seq: number | null } | null;
}): Promise<RecordingConsentPrompt | null> {
  const { session, meeting, meetingId, epoch, prefs, consent, detailFetched } = params;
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
    await disableLocalSessionTracks(session);
    consent.pendingConnectRestore = { micOn: prefs.micOn, cameraOn: prefs.cameraOn };
    return buildConsentPrompt(connectEffective.recordingId, 'connect_race', {
      willEnableMic: prefs.micOn,
      willEnableCamera: prefs.cameraOn,
      openedAtTerminalSeq: getTerminalRecordingSeq(epoch, meetingId),
    });
  }
  const local = session.getSnapshot().participants.find((p) => p.isLocal);
  if (local) {
    consent.preReconnectMedia = { micOn: local.micOn, cameraOn: local.cameraOn, screenSharing: local.screenSharing };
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
        if (!consent.prompt || consent.prompt.recordingId !== freshEff.recordingId) {
          setPrompt(
            buildConsentPrompt(freshEff.recordingId, 'reconnect', {
              willEnableMic,
              willEnableCamera,
              screenShareStopped: base.screenSharing,
              openedAtTerminalSeq: consent.prompt?.openedAtTerminalSeq ?? getTerminalRecordingSeq(epoch, meeting.id),
            })
          );
        }
        return;
      }
      bindConsentedRecordingToRun(consent.runTracker, runId, freshEff.recordingId);
      const curLocal = session.getSnapshot().participants.find((p) => p.isLocal);
      if (consent.prompt === null && curLocal) {
        consent.preReconnectMedia = { micOn: curLocal.micOn, cameraOn: curLocal.cameraOn, screenSharing: curLocal.screenSharing };
      }
    })
    .catch(() => {
      if (isStillValid()) consent.reconnectVerifyInFlight = false;
    });
}
