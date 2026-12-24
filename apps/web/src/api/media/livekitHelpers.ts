import type { ConnectionState, DisconnectReason, Room, Track } from 'livekit-client';
import type { ShownConnectionQuality } from './connectionQuality';
import {
  MEDIA_TOPICS,
  MEETING_REACTIONS,
  type MediaConnectionState,
  type MediaDisconnectReason,
  type MediaParticipantState,
  type MediaTrackSource,
  type MeetingReaction,
} from './mediaSession';
import { answerHandAsk } from './raisedHand';
import { PRESENCE_TTL_MS, type PresenceHints } from './roomPresence';
import type { LinkTransport } from './localLinkMonitor';

export interface LiveKitModule {
  ConnectionState: typeof ConnectionState;
  DisconnectReason: typeof DisconnectReason;
  Track: typeof Track;
  ParticipantKind?: { EGRESS?: unknown };
}
export type AnyParticipant =
  | Room['localParticipant']
  | NonNullable<ReturnType<Room['remoteParticipants']['get']>>;

export interface LocalScreenParticipant {
  isScreenShareEnabled?: boolean;
  setScreenShareEnabled(enabled: boolean): Promise<unknown>;
  getTrackPublication?(source: Track.Source): { track?: Parameters<Room['localParticipant']['unpublishTrack']>[0] } | undefined;
  unpublishTrack?(
    track: Parameters<Room['localParticipant']['unpublishTrack']>[0],
    stopOnUnpublish?: boolean
  ): Promise<unknown>;
}

/** Stops screen sharing and explicitly unpublishes any lingering ScreenShare / ScreenShareAudio tracks. */
export async function disableLocalScreenShare(
  lk: LiveKitModule,
  localParticipant: LocalScreenParticipant,
  bestEffort = false
): Promise<void> {
  let hasError = false;
  let firstError: unknown;
  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      if (!bestEffort && !hasError) {
        hasError = true;
        firstError = err;
      }
    }
  };
  await run(() => localParticipant.setScreenShareEnabled(false));
  for (const source of [lk.Track.Source.ScreenShare, lk.Track.Source.ScreenShareAudio]) {
    if (source === undefined) continue;
    const track = localParticipant.getTrackPublication?.(source)?.track;
    if (track && typeof localParticipant.unpublishTrack === 'function') {
      await run(() => localParticipant.unpublishTrack!(track, true));
    }
  }
  if (hasError) throw firstError;
}

export function clearTimerMap(timers: Map<string, ReturnType<typeof setTimeout>>): void {
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
}

export function scheduleExpiringTimer(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  identity: string,
  onExpire: () => void
): void {
  const existing = timers.get(identity);
  if (existing) clearTimeout(existing);
  timers.set(
    identity,
    setTimeout(() => {
      timers.delete(identity);
      onExpire();
    }, PRESENCE_TTL_MS)
  );
}

export function cancelExpiringTimer(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  identity: string
): void {
  const timer = timers.get(identity);
  if (timer) clearTimeout(timer);
  timers.delete(identity);
}

export interface TrackBinding {
  identity: string;
  source: MediaTrackSource;
  element: HTMLMediaElement;
  track: Track | null;
}

export function rebindTrackBinding(
  lk: LiveKitModule,
  room: Pick<Room, 'localParticipant' | 'remoteParticipants'>,
  binding: TrackBinding
): void {
  const participant =
    binding.identity === room.localParticipant.identity
      ? room.localParticipant
      : room.remoteParticipants.get(binding.identity);
  const track = participant?.getTrackPublication(mapTrackSource(lk, binding.source))?.track ?? null;
  if (track === binding.track) return;
  binding.track?.detach(binding.element);
  binding.track = track;
  track?.attach(binding.element);
}

export interface RecorderCandidate {
  identity: string;
  kind?: unknown;
  hidden?: boolean;
  permissions?: { hidden?: boolean; recorder?: boolean } | null;
}

export function isRecorderParticipant(
  lk: { ParticipantKind?: { EGRESS?: unknown } },
  participant: RecorderCandidate | null | undefined
): boolean {
  if (!participant) return false;
  const egressKind = lk.ParticipantKind?.EGRESS;
  const isEgress =
    egressKind !== undefined
      ? participant.kind === egressKind
      : participant.kind === 2 || participant.kind === 'EGRESS';
  if (isEgress) return true;
  if (participant.hidden === true) return true;
  if (participant.permissions?.hidden === true) return true;
  if (participant.permissions?.recorder === true) return true;
  return participant.identity.startsWith('EG_');
}

export function resolveUserId(identity: string, metadata?: string): string {
  if (metadata) {
    try {
      const parsed = JSON.parse(metadata) as { userId?: unknown };
      if (typeof parsed.userId === 'string' && parsed.userId.length > 0) {
        return parsed.userId;
      }
    } catch {
      // Ignore malformed participant metadata and fall back to identity.
    }
  }
  return identity;
}

export function mapConnectionState(
  lk: LiveKitModule,
  state: ConnectionState
): MediaConnectionState {
  switch (state) {
    case lk.ConnectionState.Connected:
      return 'connected';
    case lk.ConnectionState.Connecting:
      return 'connecting';
    case lk.ConnectionState.Reconnecting:
    case lk.ConnectionState.SignalReconnecting:
      return 'reconnecting';
    case lk.ConnectionState.Disconnected:
      return 'disconnected';
  }
}

export function mapDisconnectReason(
  lk: LiveKitModule,
  reason: DisconnectReason | undefined,
  leftByUser: boolean
): MediaDisconnectReason {
  if (leftByUser || reason === lk.DisconnectReason.CLIENT_INITIATED) {
    return 'left';
  }
  switch (reason) {
    case lk.DisconnectReason.PARTICIPANT_REMOVED:
      return 'removed';
    case lk.DisconnectReason.ROOM_DELETED:
      return 'room_closed';
    case lk.DisconnectReason.SIGNAL_CLOSE:
    case lk.DisconnectReason.STATE_MISMATCH:
    case lk.DisconnectReason.JOIN_FAILURE:
    case lk.DisconnectReason.SERVER_SHUTDOWN:
      return 'network';
    default:
      return 'unknown';
  }
}

/**
 * True when a participant disconnect explains nothing: no reason was sent (the client
 * maps `UNKNOWN_REASON` to none), or the link itself failed. Every intentional reason
 * (client initiated, removed, duplicate identity, room ended, rejected, SIP failure)
 * is false, so those people leave stage at once instead of being held as lost.
 */
export function isAbruptDisconnectReason(
  lk: LiveKitModule,
  reason: DisconnectReason | undefined
): boolean {
  if (reason === undefined) return true;
  const reasons = lk.DisconnectReason;
  return (
    reason === reasons.UNKNOWN_REASON ||
    reason === reasons.SIGNAL_CLOSE ||
    reason === reasons.MIGRATION ||
    reason === reasons.STATE_MISMATCH
  );
}

/**
 * Whether a disconnected remote keeps a lost placeholder: an abrupt drop, no goodbye
 * packet, and nobody already back in the room under the same user. A rejoin under a
 * new identity makes the placeholder redundant, so no grace timer runs for it.
 */
export function shouldHoldDisconnectedParticipant(
  lk: LiveKitModule,
  participant: { identity: string; metadata?: string },
  disconnectReason: DisconnectReason | undefined,
  activeRemotes: Iterable<{ identity: string; metadata?: string }>,
  saidGoodbye: boolean
): boolean {
  if (saidGoodbye) return false;
  if (!isAbruptDisconnectReason(lk, disconnectReason)) return false;
  const userId = resolveUserId(participant.identity, participant.metadata);
  for (const remote of activeRemotes) {
    if (
      remote.identity !== participant.identity &&
      resolveUserId(remote.identity, remote.metadata) === userId
    ) {
      return false;
    }
  }
  return true;
}

/** The room's publisher and subscriber transports, when the engine has created them. */
export function liveKitTransports(room: {
  engine?: { pcManager?: { publisher?: LinkTransport; subscriber?: LinkTransport } };
}): LinkTransport[] {
  const pcManager = room.engine?.pcManager;
  const transports = [pcManager?.publisher, pcManager?.subscriber];
  return transports.filter((t): t is LinkTransport => t !== undefined);
}

/** Appends held lost placeholders that are not already represented by a live participant. */
export function appendHeldPlaceholders(
  participants: MediaParticipantState[],
  held: MediaParticipantState[],
  saidGoodbye: (identity: string) => boolean
): void {
  const knownUserIds = new Set(participants.map((p) => p.userId));
  for (const placeholder of held) {
    if (saidGoodbye(placeholder.identity)) continue;
    if (knownUserIds.has(placeholder.userId)) continue;
    participants.push(placeholder);
    knownUserIds.add(placeholder.userId);
  }
}

export function mapTrackSource(lk: LiveKitModule, source: MediaTrackSource): Track.Source {
  switch (source) {
    case 'camera':
      return lk.Track.Source.Camera;
    case 'microphone':
      return lk.Track.Source.Microphone;
    case 'screen_share':
      return lk.Track.Source.ScreenShare;
    case 'screen_share_audio':
      return lk.Track.Source.ScreenShareAudio;
  }
}

export function participantState(
  lk: LiveKitModule,
  p: AnyParticipant,
  isLocal: boolean,
  userId: string,
  activeSpeakers: Set<string>,
  handRaisedByIdentity: Set<string>,
  connectionQuality: ShownConnectionQuality | undefined
): MediaParticipantState {
  const micOn = Boolean(p.isMicrophoneEnabled);
  return {
    identity: p.identity,
    userId,
    isLocal,
    micOn,
    cameraOn: Boolean(p.isCameraEnabled),
    screenSharing: Boolean(p.isScreenShareEnabled),
    screenShareAudioOn: Boolean(p.getTrackPublication(lk.Track.Source.ScreenShareAudio)?.track),
    // Shared-screen sound must not light the speaking ring or move focus: speaking needs the mic.
    isSpeaking: micOn && (activeSpeakers.has(p.identity) || Boolean(p.isSpeaking)),
    handRaised: handRaisedByIdentity.has(p.identity),
    connectionQuality,
  };
}

const dataDecoder = new TextDecoder();

export function handleRoomDataReceived(params: {
  lk: LiveKitModule;
  room: Pick<Room, 'localParticipant' | 'remoteParticipants'>;
  presence: PresenceHints;
  announcedTimers: Map<string, ReturnType<typeof setTimeout>>;
  leftTimers: Map<string, ReturnType<typeof setTimeout>>;
  handRaisedByIdentity: Set<string>;
  resolveParticipant?: (identity: string) => string | null;
  pushReaction: (identity: string, userId: string, reaction: MeetingReaction) => void;
  emit: () => void;
  payload: Uint8Array;
  participant: RecorderCandidate & { metadata?: string } | undefined;
  topic: string | undefined;
  participantIdentity: string | undefined;
}): void {
  const {
    lk,
    room,
    presence,
    announcedTimers,
    leftTimers,
    handRaisedByIdentity,
    resolveParticipant,
    pushReaction,
    emit,
    payload,
    participant,
    topic,
    participantIdentity,
  } = params;
  if (participant && isRecorderParticipant(lk, participant)) return;
  if (topic === MEDIA_TOPICS.presence) {
    // The sender may not be in remoteParticipants yet, when participant is undefined but
    // the asserted identity still arrives as the sixth argument.
    const senderIdentity = participant?.identity ?? participantIdentity;
    if (!senderIdentity || senderIdentity === room.localParticipant.identity) return;
    if (
      senderIdentity.startsWith('EG_') ||
      isRecorderParticipant(lk, room.remoteParticipants.get(senderIdentity))
    ) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataDecoder.decode(payload));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const state = (parsed as { state?: unknown }).state;
    if (state === 'joined') {
      if (room.remoteParticipants.has(senderIdentity)) {
        presence.forgetLeft(senderIdentity);
        cancelExpiringTimer(leftTimers, senderIdentity);
      } else {
        // The sender is not connected yet, so there is no server metadata to read: the
        // user comes from the roster lookup, never from the payload. An identity the
        // roster does not know is not an invited participant, and the hint is dropped.
        const userId = resolveParticipant?.(senderIdentity) ?? null;
        if (!userId) return;
        presence.recordJoined(senderIdentity, userId);
        cancelExpiringTimer(leftTimers, senderIdentity);
        scheduleExpiringTimer(announcedTimers, senderIdentity, emit);
      }
    } else if (state === 'left') {
      if (!room.remoteParticipants.has(senderIdentity) && !resolveParticipant?.(senderIdentity)) {
        return;
      }
      presence.recordLeft(senderIdentity);
      cancelExpiringTimer(announcedTimers, senderIdentity);
      scheduleExpiringTimer(leftTimers, senderIdentity, emit);
    } else {
      return;
    }
    emit();
    return;
  }
  if (topic === MEDIA_TOPICS.hand) {
    const handUp = handRaisedByIdentity.has(room.localParticipant.identity);
    const asker = participant?.identity ?? participantIdentity;
    if (answerHandAsk(room.localParticipant, payload, asker, handUp)) {
      // A page asks right after its own connect, when its hand is down: a hand of its earlier session goes.
      if (asker && handRaisedByIdentity.delete(asker)) emit();
      return;
    }
  }
  if (!participant) return;
  const senderIdentity = participant.identity;

  let parsed: unknown;
  try {
    parsed = JSON.parse(dataDecoder.decode(payload));
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object') return;

  if (topic === MEDIA_TOPICS.hand) {
    const raised = (parsed as { raised?: unknown }).raised;
    if (typeof raised !== 'boolean') return;
    if (raised) {
      handRaisedByIdentity.add(senderIdentity);
    } else {
      handRaisedByIdentity.delete(senderIdentity);
    }
    emit();
    return;
  }

  if (topic === MEDIA_TOPICS.reaction) {
    const reaction = (parsed as { reaction?: unknown }).reaction;
    if (
      typeof reaction !== 'string' ||
      !(MEETING_REACTIONS as readonly string[]).includes(reaction)
    ) {
      return;
    }
    const userId = resolveUserId(senderIdentity, participant.metadata);
    pushReaction(senderIdentity, userId, reaction as MeetingReaction);
  }
}
