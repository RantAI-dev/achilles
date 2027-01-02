import { useEffect } from 'react';
import { registerStoreReset } from '../../../store/resetRegistry';

const seenBySession = new Map<string, Set<string>>();
registerStoreReset(() => seenBySession.clear());

/** Key for one live run of a meeting so a later session starts with a fresh attendance set. */
export function liveSessionSeenKey(meeting: { id: string; startedAt?: string | null }): string {
  return `${meeting.id}:${meeting.startedAt ?? ''}`;
}

/** Records user ids observed in the room during a live meeting; survives panel unmount/remount. */
export function recordSeenInRoom(sessionKey: string, userIds: Iterable<string>): void {
  let set = seenBySession.get(sessionKey);
  for (const id of userIds) {
    if (!set) {
      set = new Set();
      seenBySession.set(sessionKey, set);
    }
    set.add(id);
  }
}

export function hasBeenSeenInRoom(sessionKey: string, userId: string): boolean {
  return seenBySession.get(sessionKey)?.has(userId) ?? false;
}

/** Records live attendance at the module level so people who leave while the panel is closed still read "Left". */
export function useRecordLiveAttendance(
  meeting: { id: string; status: string; startedAt?: string | null; participants: readonly { userId: string; isConnected: boolean }[] } | undefined,
  snapshot: { connection: string; participants: readonly { userId: string }[] } | null
): void {
  useEffect(() => {
    if (!meeting || meeting.status !== 'live') return;
    const ids =
      snapshot?.connection === 'connected'
        ? snapshot.participants.map((p) => p.userId)
        : meeting.participants.filter((p) => p.isConnected).map((p) => p.userId);
    recordSeenInRoom(liveSessionSeenKey(meeting), ids);
  }, [meeting, snapshot]);
}

export interface ParticipantStatusInput {
  /** The meeting has ended or expired; attendance is not known, so no label is shown. */
  closed: boolean;
  live: boolean;
  isParticipantHost: boolean;
  /** Currently in the room, by the room snapshot while connected, else the server's presence. */
  inRoom: boolean;
  /** Seen in the room at some point during this live meeting, even if no longer connected. */
  seenInRoom: boolean;
}

/**
 * The status line under a participant's name. A closed meeting shows none: the server does not
 * say who attended, so calling the host "Not joined" or an attendee "Invited" would be a guess.
 */
export function participantStatusLabel(input: ParticipantStatusInput): string | null {
  if (input.closed) return null;
  if (input.inRoom) return 'Connected';
  if (input.live && input.seenInRoom) return 'Left';
  return input.isParticipantHost ? 'Not joined' : 'Invited';
}

export interface ParticipantCountMeeting {
  status: string;
  participants: readonly { admissionState: string; isConnected: boolean }[];
}

/**
 * The count shown before joining. In a live meeting that is who is actually in the call, not
 * everyone invited; otherwise it is everyone not refused.
 */
export function preJoinParticipantCount(meeting: ParticipantCountMeeting): number {
  if (meeting.status === 'live') {
    return meeting.participants.filter((p) => p.isConnected).length;
  }
  return meeting.participants.filter((p) => p.admissionState !== 'rejected').length;
}
