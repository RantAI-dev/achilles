import type { components } from '../api/schema.gen';
import meetingsFixture from './fixtures/meetings.json';
import { syncRunningSession } from './meetingSessions';
import {
  publishMeetingRecordingChanged,
  publishMeetingRecordingReady,
  publishMeetingRosterChangedToAll,
  publishMeetingStatusChanged,
} from './meetingStatusEvents';
import type { DemoStore } from './store';
import { randomUuid } from '../lib/randomUuid';
import {
  attachSampleRecordingBlob,
  SAMPLE_RECORDING_SIZE_BYTES,
  seedSampleRecording,
} from './handlers/meetingRecordings';

export type MeetingKind = components['schemas']['MeetingKindResponse'];
export type MeetingStatus = components['schemas']['MeetingStatusResponse'];
export type EndReason = components['schemas']['EndReasonResponse'];
export type ParticipantRole = components['schemas']['ParticipantRoleResponse'];
export type AdmissionState = components['schemas']['AdmissionStateResponse'];
export type MeetingResponse = components['schemas']['MeetingResponse'];
export type MeetingParticipantResponse = components['schemas']['MeetingParticipantResponse'];
export type MeetingDetailResponse = components['schemas']['MeetingDetailResponse'];
export type ActiveRecordingResponse = components['schemas']['ActiveRecordingResponse'];
export type RecordingStatus = components['schemas']['RecordingStatus'];
export type RecordingEndReason = components['schemas']['RecordingEndReason'];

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

export const RECORDING_ORG_QUOTA_BYTES = 53_687_091_200;
const SEED_RECORDING_MEETING_ID = '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01';
const ACTIVE_RECORDING_STATUSES = new Set<RecordingStatus>(['starting', 'recording', 'stopping']);

export interface MeetingRecordingRecord {
  id: string;
  orgId: string;
  meetingId: string;
  sessionNumber: number;
  status: RecordingStatus;
  startedBy: string | null;
  startedAt: string;
  endedAt: string | null;
  endReason: RecordingEndReason | null;
  durationSeconds: number | null;
  sizeBytes: number | null;
  contentType: 'video/mp4' | 'video/webm';
  blobId: string | null;
  createdAt: string;
  createdOrder: number;
  updatedAt: string;
  /** Internal: started in a browser session, so close/stop progress to a playable ready file. */
  browserOrigin?: boolean;
}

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
  private recordingListeners = new Map<string, Set<(isRecording: boolean) => void>>();
  private orderSeq = 0;
  recordingsByMeeting = new Map<string, MeetingRecordingRecord[]>();
  /** Per-org recording quota in bytes; mutable so tests can force the storage-limit refusal. */
  orgRecordingQuotaBytes = RECORDING_ORG_QUOTA_BYTES;
  /** Browser progression timers for recordings; every one is cleared by `reset()`. */
  recordingTimers = new Set<ReturnType<typeof setTimeout>>();
  /** Injected by DemoStore: publishes `meeting.status_changed` after `closeMeeting`, the one close helper. */
  statusPublisher: ((meeting: MeetingRecord) => void) | null = null;
  /** Injected by DemoStore: publishes `meeting.roster_changed` when `markConnected` flips a connection. */
  rosterPublisher: ((meeting: MeetingRecord) => void) | null = null;
  recordingPublisher: ((meeting: MeetingRecord, recording: MeetingRecordingRecord) => void) | null = null;
  recordingReadyPublisher: ((meeting: MeetingRecord, recording: MeetingRecordingRecord) => void) | null = null;
  private demoStore: DemoStore | null = null;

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
    this.recordingPublisher = (meeting, recording) => publishMeetingRecordingChanged(store, meeting, recording);
    this.recordingReadyPublisher = (meeting, recording) => publishMeetingRecordingReady(store, meeting, recording);
    this.demoStore = store;
    for (const timer of this.recordingTimers) clearTimeout(timer);
    this.recordingTimers.clear();
    this.meetings.clear();
    this.webhookEventIds.clear();
    this.messagesByMeeting.clear();
    this.lastSeqByMeeting.clear();
    this.messageIdempotency.clear();
    this.hostListeners.clear();
    this.rosterListeners.clear();
    this.recordingListeners.clear();
    this.recordingsByMeeting.clear();
    this.orgRecordingQuotaBytes = RECORDING_ORG_QUOTA_BYTES;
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
    // One ready sample on the first fixture meeting, readable in session 1 by its whole roster.
    const seedMeeting = this.meetings.get(SEED_RECORDING_MEETING_ID);
    if (seedMeeting) this.addRecording(seedSampleRecording(store, seedMeeting));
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

  recordingsForMeeting(meetingId: string): MeetingRecordingRecord[] {
    return this.recordingsByMeeting.get(meetingId) ?? [];
  }

  findRecording(meetingId: string, recordingId: string): MeetingRecordingRecord | undefined {
    return this.recordingsForMeeting(meetingId).find((r) => r.id === recordingId);
  }

  findRecordingById(recordingId: string): MeetingRecordingRecord | undefined {
    for (const list of this.recordingsByMeeting.values()) {
      const found = list.find((r) => r.id === recordingId);
      if (found) return found;
    }
    return undefined;
  }

  addRecording(recording: MeetingRecordingRecord): void {
    const list = this.recordingsByMeeting.get(recording.meetingId) ?? [];
    list.push(recording);
    this.recordingsByMeeting.set(recording.meetingId, list);
  }

  removeRecording(meetingId: string, recordingId: string): MeetingRecordingRecord | undefined {
    const list = this.recordingsByMeeting.get(meetingId);
    const index = list ? list.findIndex((r) => r.id === recordingId) : -1;
    if (!list || index < 0) return undefined;
    return list.splice(index, 1)[0];
  }

  activeRecordingRecord(meetingId: string): MeetingRecordingRecord | undefined {
    return this.recordingsForMeeting(meetingId).find((r) => ACTIVE_RECORDING_STATUSES.has(r.status));
  }

  activeRecordingForMeeting(meetingId: string, callerUserId?: string): ActiveRecordingResponse | null {
    const meeting = this.meetings.get(meetingId);
    if (!meeting || meeting.kind === 'call' || meeting.status !== 'live') return null;
    const recording = this.activeRecordingRecord(meetingId);
    if (!recording || recording.sessionNumber !== meeting.sessionNumber) return null;
    if (callerUserId !== undefined) {
      const caller = meeting.participants.find(
        (p) => p.userId === callerUserId && (meeting.orgId === null || p.orgId === meeting.orgId)
      );
      if (caller?.admissionState === 'rejected') return null;
    }
    return {
      id: recording.id,
      sessionNumber: recording.sessionNumber,
      status: recording.status as ActiveRecordingResponse['status'],
      startedBy: recording.startedBy,
      startedAt: recording.startedAt,
      updatedAt: recording.updatedAt, isConsentEnforced: false, isOptIn: true,
    };
  }

  /** The machine-wide lock: at most one meeting records at a time, in any org. */
  anyActiveRecording(): MeetingRecordingRecord | undefined {
    for (const list of this.recordingsByMeeting.values()) {
      const found = list.find((r) => ACTIVE_RECORDING_STATUSES.has(r.status));
      if (found) return found;
    }
    return undefined;
  }

  orgUsedRecordingBytes(orgId: string): number {
    let total = 0;
    for (const list of this.recordingsByMeeting.values()) {
      for (const r of list) {
        if (r.orgId === orgId && (r.status === 'processing' || r.status === 'ready')) total += r.sizeBytes ?? 0;
      }
    }
    return total;
  }

  onRecordingChange(meetingId: string, listener: (isRecording: boolean) => void): () => void {
    let listeners = this.recordingListeners.get(meetingId);
    if (!listeners) {
      listeners = new Set();
      this.recordingListeners.set(meetingId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.recordingListeners.get(meetingId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.recordingListeners.delete(meetingId);
    };
  }

  emitRecordingChange(meetingId: string): void {
    const listeners = this.recordingListeners.get(meetingId);
    if (!listeners) return;
    const isRecording = this.meetings.get(meetingId)?.status === 'live' && this.activeRecordingRecord(meetingId) !== undefined;
    for (const listener of [...listeners]) listener(isRecording);
  }

  scheduleRecordingTimer(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.recordingTimers.delete(timer);
      fn();
    }, ms);
    this.recordingTimers.add(timer);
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
    // An active recording ends with the meeting into `stopping`, which keeps the one-recording
    // lock until it finishes. A browser-started one then progresses to a playable ready file on
    // a brief timer; a contract-mode one waits for the harness's finish step.
    const activeRecording = this.activeRecordingRecord(m.id);
    if (activeRecording) {
      activeRecording.status = 'stopping';
      activeRecording.endReason = 'meeting_ended';
      activeRecording.updatedAt = nowIso;
      this.recordingPublisher?.(m, activeRecording);
      this.emitRecordingChange(m.id);
      if (activeRecording.browserOrigin) {
        const recordingId = activeRecording.id;
        this.scheduleRecordingTimer(300, () => {
          const current = this.findRecording(m.id, recordingId);
          if (!current || current.status !== 'stopping') return;
          const endedIso = this.nowIso();
          const startedMs = Date.parse(current.startedAt);
          current.status = 'processing';
          current.endedAt = endedIso;
          current.sizeBytes = SAMPLE_RECORDING_SIZE_BYTES;
          current.durationSeconds = Number.isFinite(startedMs) ? Math.max(0, Math.round((Date.parse(endedIso) - startedMs) / 1000)) : 0;
          current.updatedAt = endedIso;
          this.recordingPublisher?.(m, current);
          this.emitRecordingChange(m.id);
        });
        this.scheduleRecordingTimer(700, () => {
          const current = this.findRecording(m.id, recordingId);
          const storeRef = this.demoStore;
          if (!current || current.status !== 'processing' || !storeRef) return;
          attachSampleRecordingBlob(storeRef, current);
          current.status = 'ready';
          current.updatedAt = this.nowIso();
          this.recordingPublisher?.(m, current);
          this.recordingReadyPublisher?.(m, current);
          this.emitRecordingChange(m.id);
        });
      }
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
