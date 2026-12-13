import type { components } from '../api/schema.gen';
import meetingsFixture from './fixtures/meetings.json';
import { syncRunningSession } from './meetingSessions';
import { publishMeetingRosterChangedToAll, publishMeetingStatusChanged } from './meetingStatusEvents';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';

export type MeetingKind = components['schemas']['MeetingKindResponse'];
export type MeetingStatus = components['schemas']['MeetingStatusResponse'];
export type EndReason = components['schemas']['EndReasonResponse'];
export type ParticipantRole = components['schemas']['ParticipantRoleResponse'];
export type AdmissionState = components['schemas']['AdmissionStateResponse'];
export type MeetingResponse = components['schemas']['MeetingResponse'];
export type MeetingParticipantResponse = components['schemas']['MeetingParticipantResponse'];
export type MeetingDetailResponse = components['schemas']['MeetingDetailResponse'];

export const EMPTY_REAP_MS = 60_000;
export const MAX_DURATION_MS = 12 * 3_600 * 1_000;
const WEBHOOK_EVENT_TTL_MS = 24 * 3_600 * 1_000;

export interface MeetingHostAction {
  kind: 'mute' | 'mute_all' | 'kick' | 'end';
  userId?: string;
  /** On `mute_all`: the host, whom the server leaves unmuted (host_controls.rs). */
  hostId?: string;
}

export interface MeetingParticipantRecord {
  id: string;
  orgId: string;
  userId: string;
  role: ParticipantRole;
  admissionState: AdmissionState;
  livekitSid: string | null;
  connectedAtMs: number | null;
  /** Session numbers the participant may read -> first connected timestamp in that session, or null. */
  sessions: Map<number, number | null>;
}

export interface MeetingRecord {
  id: string;
  /** Null for a cross-org call, which no single org owns (the server's `org_id` NULL). */
  orgId: string | null;
  hostOrgId: string;
  kind: MeetingKind;
  status: MeetingStatus;
  title: string;
  hostId: string;
  calendarEventId: string | null;
  conversationId: string | null;
  isLobbyEnabled: boolean;
  isLocked: boolean;
  isChatEnabled: boolean;
  livekitRoomName: string;
  reapEpoch: number;
  sessionNumber: number;
  sessionOpenedAtMs: number | null;
  startedAtMs: number | null;
  emptySinceMs: number | null;
  /** Set when the calendar event or series was cancelled while this meeting was live (or idle). */
  cancelledAtMs: number | null;
  endedAt: string | null;
  endReason: EndReason | null;
  createdAt: string;
  createdOrder: number;
  updatedAt: string;
  participants: MeetingParticipantRecord[];
}

export type MeetingMessageRecord = components['schemas']['MeetingMessageResponse'];

export interface MeetingIdempotencyRecord {
  storedBody: string;
  message: MeetingMessageRecord;
}

export class MeetingsStore {
  meetings = new Map<string, MeetingRecord>();
  webhookEventIds = new Map<string, number>();
  messagesByMeeting = new Map<string, MeetingMessageRecord[]>();
  private lastSeqByMeeting = new Map<string, number>();
  private messageIdempotency = new Map<string, MeetingIdempotencyRecord>();
  private hostListeners = new Map<string, Set<(action: MeetingHostAction) => void>>();
  private rosterListeners = new Map<string, Set<() => void>>();
  private orderSeq = 0;
  /** Injected by DemoStore: publishes `meeting.status_changed` after `closeMeeting`, the one close helper. */
  statusPublisher: ((meeting: MeetingRecord) => void) | null = null;
  /** Injected by DemoStore: publishes `meeting.roster_changed` when `markConnected` flips a connection. */
  rosterPublisher: ((meeting: MeetingRecord) => void) | null = null;

  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date().toISOString();
  }

  nextOrder(): number {
    this.orderSeq += 1;
    return this.orderSeq;
  }

  reset(store: DemoStore): void {
    this.statusPublisher = (meeting) => publishMeetingStatusChanged(store, meeting);
    this.rosterPublisher = (meeting) => publishMeetingRosterChangedToAll(store, meeting);
    this.meetings.clear();
    this.webhookEventIds.clear();
    this.messagesByMeeting.clear();
    this.lastSeqByMeeting.clear();
    this.messageIdempotency.clear();
    this.hostListeners.clear();
    this.rosterListeners.clear();
    this.orderSeq = 0;
    this.seedFixtures(store);
  }

  nextMessageSeq(meetingId: string): number {
    const next = (this.lastSeqByMeeting.get(meetingId) ?? 0) + 1;
    this.lastSeqByMeeting.set(meetingId, next);
    return next;
  }

  appendMessage(meetingId: string, message: MeetingMessageRecord): void {
    let list = this.messagesByMeeting.get(meetingId);
    if (!list) {
      list = [];
      this.messagesByMeeting.set(meetingId, list);
    }
    list.push(message);
  }

  getMessageIdempotency(meetingId: string, senderId: string, key: string): MeetingIdempotencyRecord | undefined {
    return this.messageIdempotency.get(`${meetingId}:${senderId}:${key}`);
  }

  setMessageIdempotency(
    meetingId: string,
    senderId: string,
    key: string,
    record: MeetingIdempotencyRecord
  ): void {
    this.messageIdempotency.set(`${meetingId}:${senderId}:${key}`, record);
  }

  private seedFixtures(store: DemoStore): void {
    const now = this.nowIso();
    for (const raw of meetingsFixture) {
      const hostMembership = store.findActingMembership(raw.hostId);
      if (!hostMembership) continue;
      const participants: MeetingParticipantRecord[] = [
        {
          id: randomUuid(),
          orgId: hostMembership.orgId,
          userId: raw.hostId,
          role: 'host',
          admissionState: 'admitted',
          livekitSid: null,
          connectedAtMs: null,
          sessions: new Map(),
        },
      ];
      for (const pid of raw.participantIds) {
        if (pid === raw.hostId) continue;
        const member = store.findMembership(hostMembership.orgId, pid);
        if (!member) continue;
        participants.push({
          id: randomUuid(),
          orgId: hostMembership.orgId,
          userId: pid,
          role: 'participant',
          admissionState: 'admitted',
          livekitSid: null,
          connectedAtMs: null,
          sessions: new Map(),
        });
      }
      this.meetings.set(raw.id, {
        id: raw.id,
        orgId: hostMembership.orgId,
        hostOrgId: hostMembership.orgId,
        kind: raw.kind as MeetingKind,
        status: 'idle',
        title: raw.title,
        hostId: raw.hostId,
        calendarEventId: null,
        conversationId: null,
        isLobbyEnabled: false,
        isLocked: false,
        isChatEnabled: true,
        livekitRoomName: `m_${raw.id}`,
        reapEpoch: 0,
        sessionNumber: 0,
        sessionOpenedAtMs: null,
        startedAtMs: null,
        emptySinceMs: null,
        cancelledAtMs: null,
        endedAt: null,
        endReason: null,
        createdAt: now,
        createdOrder: this.nextOrder(),
        updatedAt: now,
        participants,
      });
    }
  }

  findByRoomName(roomName: string): MeetingRecord | undefined {
    for (const m of this.meetings.values()) {
      if (m.livekitRoomName === roomName) return m;
    }
    return undefined;
  }

  findParticipant(m: MeetingRecord, userId: string): MeetingParticipantRecord | undefined {
    return m.participants.find((p) => p.userId === userId);
  }

  /** The row of one person in their own org. A cross-org meeting can hold the same user id under two orgs. */
  findParticipantOf(m: MeetingRecord, orgId: string, userId: string): MeetingParticipantRecord | undefined {
    return m.participants.find((p) => p.orgId === orgId && p.userId === userId);
  }

  findParticipantById(m: MeetingRecord, participantId: string): MeetingParticipantRecord | undefined {
    return m.participants.find((p) => p.id === participantId);
  }

  /** The server's `users_in_meeting`: connected to a live meeting of this org, or to a cross-org call. */
  isInLiveMeeting(orgId: string, userId: string): boolean {
    for (const m of this.meetings.values()) {
      if (m.status !== 'live' || (m.orgId !== null && m.orgId !== orgId)) continue;
      if (m.participants.some((p) => p.orgId === orgId && p.userId === userId && p.connectedAtMs !== null)) return true;
    }
    return false;
  }

  anyConnected(m: MeetingRecord): boolean {
    return m.participants.some((p) => p.connectedAtMs !== null);
  }

  /**
   * A scheduled meeting goes back to idle for its next occurrence, unless `forGood` ends it or
   * its calendar event was cancelled while live (`cancelledAtMs` set): then every close ends it
   * for good with the caller's own end reason.
   */
  closeMeeting(m: MeetingRecord, reason: EndReason, nowMs: number, forGood = false): void {
    const nowIso = new Date(nowMs).toISOString();
    for (const p of m.participants) {
      p.livekitSid = null;
      p.connectedAtMs = null;
    }

    if (m.kind === 'scheduled' && !forGood && m.cancelledAtMs === null) {
      m.reapEpoch += 1;
      m.livekitRoomName = `m_${m.id}_${m.reapEpoch}`;
      m.status = 'idle';
      m.startedAtMs = null;
      m.sessionOpenedAtMs = null;
      m.emptySinceMs = null;
      m.endReason = null;
      m.isLocked = false;
      m.updatedAt = nowIso;
      for (const p of m.participants) {
        if (p.role !== 'host') {
          p.admissionState = m.isLobbyEnabled ? 'pending' : 'admitted';
        }
      }
    } else {
      m.status = 'ended';
      m.endedAt = nowIso;
      m.endReason = reason;
      m.reapEpoch += 1;
      m.updatedAt = nowIso;
    }
    syncRunningSession(m);
    this.statusPublisher?.(m);
  }

  /**
   * Evaluates `Date.now() + advanceSeconds * 1000` for this single org-scoped reaper pass,
   * without mutating a persistent clock offset.
   */
  advanceReap(
    orgId: string,
    advanceSeconds: number
  ): { processed: number; succeeded: number; failed: number; retried: number } {
    const seconds = Number.isFinite(advanceSeconds) ? Math.max(0, advanceSeconds) : 0;
    const virtualNowMs = Date.now() + Math.round(seconds * 1000);
    let reaped = 0;

    for (const m of this.meetings.values()) {
      if (m.hostOrgId !== orgId || m.status !== 'live') continue;
      if (m.startedAtMs !== null && virtualNowMs >= m.startedAtMs + MAX_DURATION_MS) {
        const hadStage = this.anyConnected(m);
        this.closeMeeting(m, 'max_duration', virtualNowMs);
        // The server deletes the LiveKit room here, so connected clients see the room close.
        if (hadStage) this.emitHostAction(m.id, { kind: 'end' });
        reaped += 1;
        continue;
      }
      if (!this.anyConnected(m) && m.emptySinceMs !== null && virtualNowMs >= m.emptySinceMs + EMPTY_REAP_MS) {
        this.closeMeeting(m, 'empty', virtualNowMs);
        reaped += 1;
      }
    }

    return { processed: reaped, succeeded: reaped, failed: 0, retried: 0 };
  }

  /** Marks a meeting participant connected or disconnected, as a LiveKit webhook would. */
  markConnected(meetingId: string, userId: string, connected: boolean): void {
    const meeting = this.meetings.get(meetingId);
    if (!meeting) return;
    const participant = this.findParticipant(meeting, userId);
    if (!participant) return;
    const wasConnected = participant.connectedAtMs !== null;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (connected) {
      participant.connectedAtMs = nowMs;
      participant.livekitSid ??= `PA_sim_${participant.id}`;
      meeting.emptySinceMs = null;
      meeting.updatedAt = nowIso;
    } else {
      participant.connectedAtMs = null;
      participant.livekitSid = null;
      meeting.updatedAt = nowIso;
      if (!this.anyConnected(meeting) && meeting.status === 'live') {
        meeting.emptySinceMs = nowMs;
      }
    }
    syncRunningSession(meeting);
    if (wasConnected !== connected) this.rosterPublisher?.(meeting);
  }

  /** Subscribes to host actions (`mute`, `mute_all`, `kick`, `end`) for `meetingId`. */
  onHostAction(meetingId: string, listener: (action: MeetingHostAction) => void): () => void {
    let listeners = this.hostListeners.get(meetingId);
    if (!listeners) {
      listeners = new Set();
      this.hostListeners.set(meetingId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.hostListeners.get(meetingId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.hostListeners.delete(meetingId);
      }
    };
  }

  /** Subscribes to admission changes on `meetingId`: someone was admitted, rejected or left the roster. */
  onRosterChange(meetingId: string, listener: () => void): () => void {
    let listeners = this.rosterListeners.get(meetingId);
    if (!listeners) {
      listeners = new Set();
      this.rosterListeners.set(meetingId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.rosterListeners.get(meetingId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.rosterListeners.delete(meetingId);
      }
    };
  }

  emitRosterChange(meetingId: string): void {
    const listeners = this.rosterListeners.get(meetingId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  emitHostAction(meetingId: string, action: MeetingHostAction): void {
    const listeners = this.hostListeners.get(meetingId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener(action);
    }
  }

  /** Records `eventId` for deduplication; returns `false` if already seen. */
  recordWebhookEvent(eventId: string, nowMs: number): boolean {
    if (this.webhookEventIds.has(eventId)) return false;
    this.webhookEventIds.set(eventId, nowMs);
    const cutoff = nowMs - WEBHOOK_EVENT_TTL_MS;
    for (const [id, receivedAt] of this.webhookEventIds) {
      if (receivedAt < cutoff) {
        this.webhookEventIds.delete(id);
      }
    }
    return true;
  }
}
