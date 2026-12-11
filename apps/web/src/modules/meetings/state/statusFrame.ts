// The `meeting.status_changed` socket frame: one per participant (the actor included) in the same
// transaction as the status write, so every view that renders status can patch from it at once.

export type MeetingStatusFrameStatus = 'idle' | 'live' | 'ended';
export type MeetingStatusFrameEndReason = 'empty' | 'max_duration' | 'host_ended';

export interface MeetingStatusFrame {
  meetingId: string;
  status: MeetingStatusFrameStatus;
  startedAt: string | null;
  endedAt: string | null;
  endReason: MeetingStatusFrameEndReason | null;
  updatedAt: string;
}

const STATUSES = new Set<string>(['idle', 'live', 'ended']);
const END_REASONS = new Set<string>(['empty', 'max_duration', 'host_ended']);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOrNull(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

/** Returns the status change a `meeting.status_changed` frame carries, or `null` for any other frame. */
export function parseMeetingStatusFrame(frame: unknown): MeetingStatusFrame | null {
  const obj = asRecord(frame);
  if (!obj || obj.type !== 'event') return null;
  const event = asRecord(obj.event);
  if (!event || event.type !== 'meeting.status_changed') return null;
  const data = asRecord(event.data);
  if (!data || typeof data.meetingId !== 'string' || data.meetingId.length === 0) return null;
  if (typeof data.status !== 'string' || !STATUSES.has(data.status)) return null;
  const startedAt = stringOrNull(data.startedAt);
  const endedAt = stringOrNull(data.endedAt);
  const endReason = stringOrNull(data.endReason);
  if (startedAt === undefined || endedAt === undefined || endReason === undefined) return null;
  if (endReason !== null && !END_REASONS.has(endReason)) return null;
  if (typeof data.updatedAt !== 'string' || data.updatedAt.length === 0) return null;
  return {
    meetingId: data.meetingId,
    status: data.status as MeetingStatusFrameStatus,
    startedAt,
    endedAt,
    endReason: endReason as MeetingStatusFrameEndReason | null,
    updatedAt: data.updatedAt,
  };
}

/** True when `candidate` is not older than `cached` (ISO strings compare lexicographically; fall back to parsed time). */
export function isAtLeastAsNew(candidate: string, cached: string): boolean {
  const a = Date.parse(candidate);
  const b = Date.parse(cached);
  if (!Number.isNaN(a) && !Number.isNaN(b)) return a >= b;
  return candidate >= cached;
}
