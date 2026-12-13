import { describe, expect, it } from 'bun:test';
import { canReadMeetingSession, syncRunningSession } from '../meetingSessions';
import type { MeetingParticipantRecord, MeetingRecord } from '../meetingsStore';
import { DemoStore } from '../store';

function makeMeeting(store: DemoStore, overrides: Partial<MeetingRecord> = {}): MeetingRecord {
  const [org] = [...store.orgs.values()];
  const host = store.memberships.find((m) => m.orgId === org.id && m.role === 'owner')!;
  const alice = store.memberships.find((m) => m.orgId === org.id && m.userId !== host.userId && m.role === 'admin')!;
  const bob = store.memberships.find(
    (m) => m.orgId === org.id && m.userId !== host.userId && m.userId !== alice.userId
  )!;
  const now = store.nowIso();
  const makeParticipant = (
    userId: string,
    role: 'host' | 'participant',
    admissionState: MeetingParticipantRecord['admissionState']
  ): MeetingParticipantRecord => ({
    id: crypto.randomUUID(),
    orgId: org.id,
    userId,
    role,
    admissionState,
    livekitSid: null,
    connectedAtMs: null,
    sessions: new Map(),
  });

  return {
    id: crypto.randomUUID(),
    orgId: org.id,
    hostOrgId: org.id,
    kind: 'scheduled',
    status: 'idle',
    title: 'Session test',
    hostId: host.userId,
    calendarEventId: null,
    conversationId: null,
    isLobbyEnabled: false,
    isLocked: false,
    isChatEnabled: true,
    livekitRoomName: 'm_test',
    reapEpoch: 0,
    sessionNumber: 0,
    sessionOpenedAtMs: null,
    startedAtMs: null,
    emptySinceMs: null,
    cancelledAtMs: null,
    endedAt: null,
    endReason: null,
    createdAt: now,
    createdOrder: 1,
    updatedAt: now,
    participants: [
      makeParticipant(host.userId, 'host', 'admitted'),
      makeParticipant(alice.userId, 'participant', 'admitted'),
      makeParticipant(bob.userId, 'participant', 'pending'),
    ],
    ...overrides,
  };
}

function readableSessionNumbers(
  store: DemoStore,
  meeting: MeetingRecord,
  participant: MeetingParticipantRecord,
  maxSession: number
): number[] {
  const out: number[] = [];
  for (let s = 1; s <= maxSession; s += 1) {
    if (canReadMeetingSession(store, meeting, participant, s)) out.push(s);
  }
  return out;
}

describe('meetingSessions', () => {
  it('stays at session 0 while idle and counts session 1 once live, idempotently', () => {
    const store = new DemoStore();
    const meeting = makeMeeting(store);
    const [host, alice, bob] = meeting.participants;

    syncRunningSession(meeting);
    expect(meeting.sessionNumber).toBe(0);
    expect(meeting.sessionOpenedAtMs).toBeNull();
    expect([...alice.sessions.keys()]).toEqual([]);
    expect([...bob.sessions.keys()]).toEqual([]);

    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_000_000;
    syncRunningSession(meeting);
    syncRunningSession(meeting);

    expect(meeting.sessionNumber).toBe(1);
    expect(meeting.sessionOpenedAtMs).toBe(1_700_000_000_000);
    expect(readableSessionNumbers(store, meeting, host, 1)).toEqual([1]);
    expect(readableSessionNumbers(store, meeting, alice, 1)).toEqual([1]);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([]);
  });

  it('records the running session when a pending or waiting participant is admitted', () => {
    const store = new DemoStore();
    const meeting = makeMeeting(store);
    const [, , bob] = meeting.participants;

    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_001_000;
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([]);

    bob.admissionState = 'waiting';
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([]);

    bob.admissionState = 'admitted';
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([1]);
  });

  it('marks who connected and keeps their session record when lobby turns on after they leave', () => {
    const store = new DemoStore();
    const meeting = makeMeeting(store);
    const [, alice, bob] = meeting.participants;
    bob.admissionState = 'admitted';

    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_002_000;
    syncRunningSession(meeting);
    expect(alice.sessions.get(1)).toBeNull();
    expect(bob.sessions.get(1)).toBeNull();

    // Alice connects and disconnects; Bob never connects.
    alice.connectedAtMs = 1_700_000_003_000;
    syncRunningSession(meeting);
    expect(alice.sessions.get(1)).toBe(1_700_000_003_000);
    alice.connectedAtMs = null;
    syncRunningSession(meeting);

    // Lobby turns on: both move back to pending; Alice keeps session 1, Bob loses it.
    alice.admissionState = 'pending';
    bob.admissionState = 'pending';
    syncRunningSession(meeting);

    expect(readableSessionNumbers(store, meeting, alice, 1)).toEqual([1]);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([]);
  });

  it('grants the running session when lobby turns off for pending or waiting participants', () => {
    const store = new DemoStore();
    const meeting = makeMeeting(store);
    const [, , bob] = meeting.participants;
    bob.admissionState = 'waiting';

    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_004_000;
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([]);

    bob.admissionState = 'admitted';
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, bob, 1)).toEqual([1]);
  });

  it('removes the running session on deny or kick and blocks all reads while rejected', () => {
    const store = new DemoStore();
    const meeting = makeMeeting(store);
    const [, alice, bob] = meeting.participants;

    // Session 1: both admitted.
    bob.admissionState = 'admitted';
    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_005_000;
    syncRunningSession(meeting);

    // Close to idle, then start session 2 with lobby on (Bob waits, Alice admitted & joins).
    store.meetings.closeMeeting(meeting, 'empty', 1_700_000_006_000);
    meeting.isLobbyEnabled = true;
    alice.admissionState = 'admitted';
    bob.admissionState = 'waiting';
    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_007_000;
    syncRunningSession(meeting);
    alice.connectedAtMs = 1_700_000_008_000;
    syncRunningSession(meeting);

    expect(readableSessionNumbers(store, meeting, alice, 2)).toEqual([1, 2]);
    expect(readableSessionNumbers(store, meeting, bob, 2)).toEqual([1]);

    // Kick Alice and deny Bob in session 2.
    alice.admissionState = 'rejected';
    alice.connectedAtMs = null;
    bob.admissionState = 'rejected';
    syncRunningSession(meeting);

    // While rejected, neither reads any session.
    expect(readableSessionNumbers(store, meeting, alice, 2)).toEqual([]);
    expect(readableSessionNumbers(store, meeting, bob, 2)).toEqual([]);

    // Re-admitting Alice during session 2 restores session 2 (and session 1).
    alice.admissionState = 'admitted';
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, alice, 2)).toEqual([1, 2]);

    // Closing to idle resets Bob out of rejected: Bob reads session 1 again, never session 2.
    store.meetings.closeMeeting(meeting, 'host_ended', 1_700_000_009_000);
    expect(readableSessionNumbers(store, meeting, bob, 2)).toEqual([1]);
  });

  it('clears prior sessions when a participant is removed and added again', () => {
    const store = new DemoStore();
    const meeting = makeMeeting(store);
    const [, alice] = meeting.participants;

    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_010_000;
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, alice, 1)).toEqual([1]);

    store.meetings.closeMeeting(meeting, 'host_ended', 1_700_000_011_000);
    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_012_000;
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, alice, 2)).toEqual([1, 2]);

    // Remove Alice and add a fresh participant record while session 2 is live.
    meeting.participants = meeting.participants.filter((p) => p.userId !== alice.userId);
    const readded: MeetingParticipantRecord = {
      id: crypto.randomUUID(),
      orgId: alice.orgId,
      userId: alice.userId,
      role: 'participant',
      admissionState: 'admitted',
      livekitSid: null,
      connectedAtMs: null,
      sessions: new Map(),
    };
    meeting.participants.push(readded);
    syncRunningSession(meeting);

    expect(readableSessionNumbers(store, meeting, readded, 2)).toEqual([2]);
  });

  it('counts sessions for calls without recording participants and blocks deactivated readers', () => {
    const store = new DemoStore();
    const callMeeting = makeMeeting(store, { kind: 'call' });
    const [callHost, callPeer] = callMeeting.participants;

    callMeeting.status = 'live';
    callMeeting.startedAtMs = 1_700_000_013_000;
    syncRunningSession(callMeeting);
    expect(callMeeting.sessionNumber).toBe(1);
    expect(readableSessionNumbers(store, callMeeting, callHost, 1)).toEqual([]);
    expect(readableSessionNumbers(store, callMeeting, callPeer, 1)).toEqual([]);

    const meeting = makeMeeting(store);
    const [host, alice] = meeting.participants;
    meeting.status = 'live';
    meeting.startedAtMs = 1_700_000_014_000;
    syncRunningSession(meeting);
    expect(readableSessionNumbers(store, meeting, alice, 1)).toEqual([1]);

    const aliceMembership = store.findMembership(alice.orgId, alice.userId)!;
    aliceMembership.deactivatedAt = store.nowIso();
    expect(readableSessionNumbers(store, meeting, alice, 1)).toEqual([]);
    expect(readableSessionNumbers(store, meeting, host, 1)).toEqual([1]);
  });
});
