import type { ConnectionState, DisconnectReason, Room, Track } from 'livekit-client';
import type { ShownConnectionQuality } from './connectionQuality';
import type {
  MediaConnectionState,
  MediaDisconnectReason,
  MediaParticipantState,
  MediaTrackSource,
} from './mediaSession';

export interface LiveKitModule {
  ConnectionState: typeof ConnectionState;
  DisconnectReason: typeof DisconnectReason;
  Track: typeof Track;
  ParticipantKind?: { EGRESS?: unknown };
}
export type AnyParticipant =
  | Room['localParticipant']
  | NonNullable<ReturnType<Room['remoteParticipants']['get']>>;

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
