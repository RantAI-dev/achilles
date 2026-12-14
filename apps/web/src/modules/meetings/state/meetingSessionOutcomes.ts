import type { MediaDisconnectReason, MediaParticipantState } from '../../../api/media/mediaSession';

export type MeetingSessionPhase =
  | 'idle'
  | 'joining'
  | 'waiting'
  | 'consent'
  | 'connected'
  | 'declined'
  | 'not_admitted'
  | 'locked'
  | 'removed'
  | 'ended';

export function mapJoinErrorToPhase(code: string): MeetingSessionPhase | null {
  switch (code) {
    case 'meeting_not_admitted':
      return 'waiting';
    case 'meeting_rejected':
      return 'not_admitted';
    case 'meeting_locked':
      return 'locked';
    case 'meeting_ended':
      return 'ended';
    case 'not_found':
      return 'idle';
    default:
      return null;
  }
}

/** Tells the user which requested device did not start, since the join goes ahead without it. */
export function joinNotice(
  requested: { micOn: boolean; cameraOn: boolean },
  participants: MediaParticipantState[]
): string | null {
  const local = participants.find((p) => p.isLocal);
  if (!local) return null;
  const missing = [
    requested.micOn && !local.micOn ? 'microphone' : null,
    requested.cameraOn && !local.cameraOn ? 'camera' : null,
  ].filter((d): d is string => d !== null);
  if (missing.length === 0) return null;
  const pronoun = missing.length === 1 ? 'it' : 'them';
  return `Your ${missing.join(' and ')} could not start, so you joined with ${pronoun} off.`;
}

/** Where a session that ended on its own leaves the user; a dropped connection goes back to the join view. */
export function disconnectOutcome(reason: MediaDisconnectReason): {
  phase: MeetingSessionPhase;
  message: string | null;
} {
  if (reason === 'removed') return { phase: 'removed', message: null };
  if (reason === 'room_closed') return { phase: 'ended', message: null };
  if (reason === 'left') return { phase: 'idle', message: null };
  return { phase: 'idle', message: 'You lost the connection to the meeting. Join again to continue.' };
}
