import meetingsFixture from '../fixtures/meetings.json';
import usersFixture from '../fixtures/users.json';

export type HostActionEvent = {
  kind: 'mute' | 'mute_all' | 'kick' | 'end';
  userId?: string;
};

export interface MeetingInvitee {
  userId: string;
  name: string;
}

export interface MeetingRosterSource {
  invitees(meetingId: string): MeetingInvitee[];
  onHostAction(meetingId: string, listener: (e: HostActionEvent) => void): () => void;
}

export interface FixtureRosterSource extends MeetingRosterSource {
  emitHostAction(meetingId: string, event: HostActionEvent): void;
}

const userNamesById = new Map(usersFixture.map((u) => [u.id, u.name]));

export function createFixtureRosterSource(): FixtureRosterSource {
  const listeners = new Map<string, Set<(e: HostActionEvent) => void>>();

  return {
    invitees(meetingId: string): MeetingInvitee[] {
      const meeting = meetingsFixture.find((m) => m.id === meetingId);
      if (!meeting) return [];
      const ids = Array.from(new Set([meeting.hostId, ...(meeting.participantIds ?? [])]));
      return ids
        .filter((id) => userNamesById.has(id))
        .map((userId) => ({ userId, name: userNamesById.get(userId)! }));
    },
    onHostAction(meetingId: string, listener: (e: HostActionEvent) => void): () => void {
      let set = listeners.get(meetingId);
      if (!set) {
        set = new Set();
        listeners.set(meetingId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          listeners.delete(meetingId);
        }
      };
    },
    emitHostAction(meetingId: string, event: HostActionEvent): void {
      const set = listeners.get(meetingId);
      if (!set) return;
      for (const listener of [...set]) {
        listener(event);
      }
    },
  };
}
