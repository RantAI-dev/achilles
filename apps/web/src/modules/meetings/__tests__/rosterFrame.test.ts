import { describe, expect, it } from 'bun:test';
import { parseMeetingRosterFrame } from '../state/rosterFrame';

describe('parseMeetingRosterFrame', () => {
  it('reads the meeting id from a meeting.roster_changed event frame', () => {
    const frame = { type: 'event', event: { id: 'e-1', type: 'meeting.roster_changed', occurredAt: '2026-12-09T10:00:00.000Z', tenantId: 'org-1', data: { meetingId: 'm-1' } } };
    expect(parseMeetingRosterFrame(frame)).toEqual({ meetingId: 'm-1' });
  });

  it('returns null for other event types, other frame types and malformed payloads', () => {
    expect(parseMeetingRosterFrame({ type: 'event', event: { type: 'call.updated', data: { meetingId: 'm-1' } } })).toBeNull();
    expect(parseMeetingRosterFrame({ type: 'pong' })).toBeNull();
    expect(parseMeetingRosterFrame({ type: 'event', event: { type: 'meeting.roster_changed', data: {} } })).toBeNull();
    expect(parseMeetingRosterFrame({ type: 'event', event: { type: 'meeting.roster_changed', data: { meetingId: '' } } })).toBeNull();
    expect(parseMeetingRosterFrame({ type: 'event', event: { type: 'meeting.roster_changed', data: { meetingId: 7 } } })).toBeNull();
    expect(parseMeetingRosterFrame({ type: 'event', event: { type: 'meeting.roster_changed' } })).toBeNull();
    expect(parseMeetingRosterFrame(null)).toBeNull();
    expect(parseMeetingRosterFrame('meeting.roster_changed')).toBeNull();
  });
});
