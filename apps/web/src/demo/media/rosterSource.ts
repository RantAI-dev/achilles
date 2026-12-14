import meetingsFixture from '../fixtures/meetings.json';
import type { DemoStore } from '../store';
import usersFixture from '../fixtures/users.json';

export type HostActionEvent = {
  kind: 'mute' | 'mute_all' | 'kick' | 'end';
  userId?: string;
  /** On `mute_all`: the host, whom the server leaves unmuted. */
  hostId?: string;
};

export interface MeetingInvitee {
  userId: string;
  name: string;
}

export interface MeetingRosterSource {
  invitees(meetingId: string): MeetingInvitee[];
  markConnected(meetingId: string, userId: string, connected: boolean): void;
  onHostAction(meetingId: string, listener: (e: HostActionEvent) => void): () => void;
  /** Optional: a roster that can change while the stage is open calls `listener` on each change. */
  onRosterChange?(meetingId: string, listener: () => void): () => void;
  /** Optional: whether the meeting is recording right now. */
  isRecording?(meetingId: string): boolean;
  /** Optional: called with the new flag whenever recording starts or stops holding the lock. */
  onRecordingChange?(meetingId: string, listener: (isRecording: boolean) => void): () => void;
}

export interface FixtureRosterSource extends MeetingRosterSource {
  emitHostAction(meetingId: string, event: HostActionEvent): void;
  emitRosterChange(meetingId: string): void;
  emitRecordingChange(meetingId: string): void;
  setRecording(meetingId: string, isRecording: boolean): void;
  isConnected(meetingId: string, userId: string): boolean;
}

const userNamesById = new Map(usersFixture.map((u) => [u.id, u.name]));

export function createFixtureRosterSource(): FixtureRosterSource {
  const listeners = new Map<string, Set<(e: HostActionEvent) => void>>();
  const rosterListeners = new Map<string, Set<() => void>>();
  const recordingListeners = new Map<string, Set<(isRecording: boolean) => void>>();
  const recordingByMeeting = new Map<string, boolean>();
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
    onRosterChange(meetingId: string, listener: () => void): () => void {
      let set = rosterListeners.get(meetingId);
      if (!set) {
        set = new Set();
        rosterListeners.set(meetingId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          rosterListeners.delete(meetingId);
        }
      };
    },
    emitRosterChange(meetingId: string): void {
      const set = rosterListeners.get(meetingId);
      if (!set) return;
      for (const listener of [...set]) {
        listener();
      }
    },
    isRecording(meetingId: string): boolean {
      return recordingByMeeting.get(meetingId) ?? false;
    },
    onRecordingChange(meetingId: string, listener: (isRecording: boolean) => void): () => void {
      let set = recordingListeners.get(meetingId);
      if (!set) {
        set = new Set();
        recordingListeners.set(meetingId, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          recordingListeners.delete(meetingId);
        }
      };
    },
    emitRecordingChange(meetingId: string): void {
      const set = recordingListeners.get(meetingId);
      if (!set) return;
      const isRecording = recordingByMeeting.get(meetingId) ?? false;
      for (const listener of [...set]) {
        listener(isRecording);
      }
    },
    setRecording(meetingId: string, isRecording: boolean): void {
      recordingByMeeting.set(meetingId, isRecording);
      const set = recordingListeners.get(meetingId);
      if (!set) return;
      for (const listener of [...set]) {
        listener(isRecording);
      }
    },
  };
}

/**
 * The Door 1 roster: the demo store's admitted participants, with presence and host actions going
 * through the store the way LiveKit webhooks and room events do on the server.
 */
export function createStoreRosterSource(store: DemoStore): MeetingRosterSource {
  return {
    invitees(meetingId: string): MeetingInvitee[] {
      const meeting = store.meetings.meetings.get(meetingId);
      if (!meeting) return [];
      return meeting.participants
        .filter((p) => p.admissionState === 'admitted')
        .map((p) => ({ userId: p.userId, name: store.users.get(p.userId)?.displayName ?? 'Guest' }));
    },
    markConnected: (meetingId, userId, connected) => store.meetings.markConnected(meetingId, userId, connected),
    onHostAction: (meetingId, listener) => store.meetings.onHostAction(meetingId, listener),
    onRosterChange: (meetingId, listener) => store.meetings.onRosterChange(meetingId, listener),
    isRecording: (meetingId) => store.meetings.activeRecordingForMeeting(meetingId) !== null,
    onRecordingChange: (meetingId, listener) => store.meetings.onRecordingChange(meetingId, listener),
  };
}
