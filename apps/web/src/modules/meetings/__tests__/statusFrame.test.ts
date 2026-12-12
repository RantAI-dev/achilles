import { describe, expect, it } from 'bun:test';
import { isAtLeastAsNew, parseMeetingStatusFrame } from '../state/statusFrame';

const DATA = {
  meetingId: 'm-1',
  status: 'live',
  startedAt: '2026-12-09T10:00:00.000Z',
  endedAt: null,
  endReason: null,
  updatedAt: '2026-12-09T10:00:00.000Z',
};

function frame(data: unknown): unknown {
  return { type: 'event', event: { id: 'e-1', type: 'meeting.status_changed', occurredAt: DATA.updatedAt, tenantId: 'org-1', data } };
}

describe('parseMeetingStatusFrame', () => {
  it('reads a meeting.status_changed event frame', () => {
    expect(parseMeetingStatusFrame(frame(DATA))).toEqual(DATA);
    expect(parseMeetingStatusFrame(frame({ ...DATA, status: 'ended', endedAt: DATA.updatedAt, endReason: 'empty' }))).toEqual({
      ...DATA,
      status: 'ended',
      endedAt: DATA.updatedAt,
      endReason: 'empty',
    });
    expect(parseMeetingStatusFrame(frame({ ...DATA, status: 'ended', startedAt: null, endedAt: DATA.updatedAt, endReason: 'event_cancelled' }))).toEqual({
      ...DATA,
      status: 'ended',
      startedAt: null,
      endedAt: DATA.updatedAt,
      endReason: 'event_cancelled',
    });
  });

  it('returns null for other event types, other frame types and malformed payloads', () => {
    expect(parseMeetingStatusFrame({ type: 'event', event: { type: 'meeting.roster_changed', data: DATA } })).toBeNull();
    expect(parseMeetingStatusFrame({ type: 'pong' })).toBeNull();
    expect(parseMeetingStatusFrame(frame({ ...DATA, meetingId: '' }))).toBeNull();
    expect(parseMeetingStatusFrame(frame({ ...DATA, meetingId: 7 }))).toBeNull();
    expect(parseMeetingStatusFrame(frame({ ...DATA, status: 'ringing' }))).toBeNull();
    expect(parseMeetingStatusFrame(frame({ ...DATA, startedAt: 7 }))).toBeNull();
    expect(parseMeetingStatusFrame(frame({ ...DATA, endReason: 'exploded' }))).toBeNull();
    expect(parseMeetingStatusFrame(frame({ ...DATA, updatedAt: undefined }))).toBeNull();
    expect(parseMeetingStatusFrame({ type: 'event', event: { type: 'meeting.status_changed' } })).toBeNull();
    expect(parseMeetingStatusFrame(null)).toBeNull();
    expect(parseMeetingStatusFrame('meeting.status_changed')).toBeNull();
  });

  it('compares updatedAt by time, not by string', () => {
    expect(isAtLeastAsNew('2026-12-09T10:00:00.000Z', '2026-12-09T09:00:00.000Z')).toBe(true);
    expect(isAtLeastAsNew('2026-12-09T10:00:00.000Z', '2026-12-09T10:00:00.000Z')).toBe(true);
    expect(isAtLeastAsNew('2026-12-09T09:00:00.000Z', '2026-12-09T10:00:00.000Z')).toBe(false);
  });
});
