import type { components } from '../api/schema.gen';
import meetingsFixture from './fixtures/meetings.json';
import type { DemoStore } from './store';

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

export interface MeetingParticipantRecord {
  id: string;
  orgId: string;
  userId: string;
  role: ParticipantRole;
  admissionState: AdmissionState;
  livekitSid: string | null;
  connectedAtMs: number | null;
}

export interface MeetingRecord {
  id: string;
  orgId: string;
  hostOrgId: string;
  kind: MeetingKind;
  status: MeetingStatus;
  title: string;
  hostId: string;
  calendarEventId: string | null;
  conversationId: string | null;
  isLobbyEnabled: boolean;
  isLocked: boolean;
  livekitRoomName: string;
  reapEpoch: number;
  startedAtMs: number | null;
  emptySinceMs: number | null;
  endedAt: string | null;
  endReason: EndReason | null;
  createdAt: string;
  createdOrder: number;
  updatedAt: string;
  participants: MeetingParticipantRecord[];
}

export class MeetingsStore {
  meetings = new Map<string, MeetingRecord>();
  webhookEventIds = new Map<string, number>();
  clockOffsetMs = 0;
  private orderSeq = 0;

  nowMs(): number {
    return Date.now() + this.clockOffsetMs;
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  nextOrder(): number {
    this.orderSeq += 1;
    return this.orderSeq;
  }

  reset(store: DemoStore): void {
    this.meetings.clear();
    this.webhookEventIds.clear();
    this.clockOffsetMs = 0;
    this.orderSeq = 0;
    this.seedFixtures(store);
  }

  private seedFixtures(store: DemoStore): void {
    const now = this.nowIso();
    for (const raw of meetingsFixture) {
      const hostMembership = store.findActingMembership(raw.hostId);
      if (!hostMembership) continue;
      const participants: MeetingParticipantRecord[] = [
        {
          id: crypto.randomUUID(),
          orgId: hostMembership.orgId,
          userId: raw.hostId,
          role: 'host',
          admissionState: 'admitted',
          livekitSid: null,
          connectedAtMs: null,
        },
      ];
      for (const pid of raw.participantIds) {
        if (pid === raw.hostId) continue;
        const member = store.findMembership(hostMembership.orgId, pid);
        if (!member) continue;
        participants.push({
          id: crypto.randomUUID(),
          orgId: hostMembership.orgId,
          userId: pid,
          role: 'participant',
          admissionState: 'admitted',
          livekitSid: null,
          connectedAtMs: null,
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
        livekitRoomName: `m_${raw.id}`,
        reapEpoch: 0,
        startedAtMs: null,
        emptySinceMs: null,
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

  findParticipantById(m: MeetingRecord, participantId: string): MeetingParticipantRecord | undefined {
    return m.participants.find((p) => p.id === participantId);
  }

  anyConnected(m: MeetingRecord): boolean {
    return m.participants.some((p) => p.connectedAtMs !== null);
  }

  closeMeeting(m: MeetingRecord, reason: EndReason, nowMs: number): void {
    const nowIso = new Date(nowMs).toISOString();
    for (const p of m.participants) {
      p.livekitSid = null;
      p.connectedAtMs = null;
    }

    if (m.kind === 'scheduled') {
      m.reapEpoch += 1;
      m.livekitRoomName = `m_${m.id}_${m.reapEpoch}`;
      m.status = 'idle';
      m.startedAtMs = null;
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
  }

  /**
   * Advances the virtual clock by `advanceSeconds` and reaps live meetings in `orgId` that have
   * exceeded 12 hours (`max_duration`) or been empty for 60 seconds (`empty`).
   */
  advanceReap(
    orgId: string,
    advanceSeconds: number
  ): { processed: number; succeeded: number; failed: number; retried: number } {
    const seconds = Number.isFinite(advanceSeconds) ? Math.max(0, advanceSeconds) : 0;
    this.clockOffsetMs += Math.round(seconds * 1000);
    const nowMs = this.nowMs();
    let reaped = 0;

    for (const m of this.meetings.values()) {
      if (m.hostOrgId !== orgId || m.status !== 'live') continue;
      if (m.startedAtMs !== null && nowMs >= m.startedAtMs + MAX_DURATION_MS) {
        this.closeMeeting(m, 'max_duration', nowMs);
        reaped += 1;
        continue;
      }
      if (!this.anyConnected(m) && m.emptySinceMs !== null && nowMs >= m.emptySinceMs + EMPTY_REAP_MS) {
        this.closeMeeting(m, 'empty', nowMs);
        reaped += 1;
      }
    }

    return { processed: reaped, succeeded: reaped, failed: 0, retried: 0 };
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
