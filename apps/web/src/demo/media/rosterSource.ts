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
  markConnected(meetingId: string, userId: string, connected: boolean): void;
  onHostAction(meetingId: string, listener: (e: HostActionEvent) => void): () => void;
}

export interface FixtureRosterSource extends MeetingRosterSource {
  emitHostAction(meetingId: string, event: HostActionEvent): void;
  isConnected(meetingId: string, userId: string): boolean;
}

const userNamesById = new Map(usersFixture.map((u) => [u.id, u.name]));

export function createFixtureRosterSource(): FixtureRosterSource {
  const listeners = new Map<string, Set<(e: HostActionEvent) => void>>();
  const connectedUsers = new Map<string, Set<string>>();

  return {
    invitees(meetingId: string): MeetingInvitee[] {
      const meeting = meetingsFixture.find((m) => m.id === meetingId);
      if (!meeting) return [];
      const ids = Array.from(new Set([meeting.hostId, ...(meeting.participantIds ?? [])]));
      return ids
        .filter((id) => userNamesById.has(id))
        .map((userId) => ({ userId, name: userNamesById.get(userId)! }));
    },
    markConnected(meetingId: string, userId: string, connected: boolean): void {
      let set = connectedUsers.get(meetingId);
      if (!set) {
        set = new Set();
        connectedUsers.set(meetingId, set);
      }
      if (connected) {
        set.add(userId);
      } else {
        set.delete(userId);
      }
    },
    isConnected(meetingId: string, userId: string): boolean {
      return connectedUsers.get(meetingId)?.has(userId) ?? false;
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
