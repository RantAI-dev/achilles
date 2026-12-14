import { describe, expect, it } from 'bun:test';
import type { MeetingResponse } from '../../../api/clients/meetings';
import { describeMeeting, formatMeetingGraceDate, graceNoticeText } from '../state/meetingPresentation';
import { formatMeetingStatusLabel } from '../state/statusLabel';
import { mapMeetingToRecord } from '../state/calendarBridge';
import { isListedMeeting } from '../state/listedMeetings';

const base = {
  status: 'idle',
  endReason: null,
  scheduleState: null,
  expiresAt: null,
} as const;

describe('describeMeeting', () => {
  it('live stays live and joinable even past the limit', () => {
    expect(describeMeeting({ ...base, status: 'live', scheduleState: 'expired' })).toEqual({
      label: 'Live', tone: 'live', closed: null, canJoin: true, eventAction: 'Join Meeting',
    });
  });

  it('ended keeps its reason, is closed, and keeps the Join Meeting event action', () => {
    expect(describeMeeting({ status: 'ended', endReason: 'host_ended', scheduleState: null })).toEqual({
      label: 'Ended · Ended by host', tone: 'muted', closed: 'ended', canJoin: false, eventAction: 'Join Meeting',
    });
  });

  it('idle expired is Expired, closed, and offers View Meeting', () => {
    expect(describeMeeting({ ...base, scheduleState: 'expired', expiresAt: '2036-03-03T10:00:00.000Z' })).toEqual({
      label: 'Expired', tone: 'muted', closed: 'expired', canJoin: false, eventAction: 'View Meeting',
    });
  });

  it('idle grace is Past and still joinable', () => {
    expect(describeMeeting({ ...base, scheduleState: 'grace', expiresAt: '2036-03-03T10:00:00.000Z' })).toEqual({
      label: 'Past', tone: 'muted', closed: null, canJoin: true, eventAction: 'Join Meeting',
    });
  });

  it('a refused grace meeting reads as expired', () => {
    expect(describeMeeting({ ...base, scheduleState: 'grace' }, { joinRefused: true })).toEqual({
      label: 'Expired', tone: 'muted', closed: 'expired', canJoin: false, eventAction: 'View Meeting',
    });
  });

  it('idle upcoming and a missing scheduleState read as Not started', () => {
    const expected = { label: 'Not started', tone: 'upcoming', closed: null, canJoin: true, eventAction: 'Join Meeting' };
    expect(describeMeeting({ ...base, scheduleState: 'upcoming' })).toEqual(expected);
    expect(describeMeeting({ status: 'idle', endReason: null })).toEqual(expected);
    expect(describeMeeting({ ...base, scheduleState: null })).toEqual(expected);
  });

  it('a refused idle meeting with no schedule state is closed as ended and cannot join', () => {
    const refused = describeMeeting({ ...base, scheduleState: null }, { joinRefused: true });
    expect(refused.closed).toBe('ended');
    expect(refused.canJoin).toBe(false);
    expect(refused.label).toBe('Not started');
  });

  it('a refused live meeting stays live and joinable', () => {
    expect(describeMeeting({ ...base, status: 'live' }, { joinRefused: true }).canJoin).toBe(true);
  });
});

describe('formatMeetingStatusLabel with scheduleState', () => {
  it('labels idle grace and expired, and leaves live and ended alone', () => {
    expect(formatMeetingStatusLabel({ status: 'idle', endReason: null, scheduleState: 'grace' })).toBe('Past');
    expect(formatMeetingStatusLabel({ status: 'idle', endReason: null, scheduleState: 'expired' })).toBe('Expired');
    expect(formatMeetingStatusLabel({ status: 'live', endReason: null, scheduleState: 'expired' })).toBe('Live');
    expect(formatMeetingStatusLabel({ status: 'ended', endReason: 'empty', scheduleState: 'expired' })).toBe('Ended · Everyone left');
  });
});

describe('grace date helper', () => {
  // 02:00 UTC on 13 Jan is still 12 Jan evening in New York and already 13 Jan in Kiritimati.
  const expiresAt = '2036-01-13T02:00:00.000Z';

  it('pins locale and zone: the same instant falls on different days', () => {
    expect(formatMeetingGraceDate(expiresAt, 'en-GB', 'UTC')).toBe('13 Jan');
    expect(formatMeetingGraceDate(expiresAt, 'en-GB', 'America/New_York')).toBe('12 Jan');
    expect(formatMeetingGraceDate(expiresAt, 'en-GB', 'Pacific/Kiritimati')).toBe('13 Jan');
    expect(formatMeetingGraceDate(expiresAt, 'en-US', 'UTC')).toBe('Jan 13');
    expect(formatMeetingGraceDate(expiresAt, 'en-US', 'America/New_York')).toBe('Jan 12');
  });

  it('never adds a year', () => {
    expect(formatMeetingGraceDate(expiresAt, 'en-GB', 'UTC')).not.toContain('2036');
    expect(graceNoticeText(expiresAt, 'en-GB', 'UTC')).toBe('Scheduled time passed. Open until 13 Jan');
  });

  it('drops the date when expiresAt is missing or unparseable', () => {
    expect(formatMeetingGraceDate(null, 'en-GB', 'UTC')).toBeNull();
    expect(formatMeetingGraceDate(undefined, 'en-GB', 'UTC')).toBeNull();
    expect(formatMeetingGraceDate('not-a-date', 'en-GB', 'UTC')).toBeNull();
    expect(graceNoticeText(null, 'en-GB', 'UTC')).toBe('Scheduled time passed.');
    expect(graceNoticeText('not-a-date', 'en-GB', 'UTC')).toBe('Scheduled time passed.');
  });
});

describe('calendar bridge and listing keep expired meetings', () => {
  const meeting: MeetingResponse = {
    id: 'mtg-expired-1',
    kind: 'scheduled',
    status: 'idle',
    title: 'Past Workshop',
    hostId: 'user-host',
    isLobbyEnabled: false,
    isLocked: false,
    calendarEventId: 'ev-1',
    conversationId: null,
    startedAt: null,
    endedAt: null,
    endReason: null,
    createdAt: '2036-01-01T08:00:00.000Z',
    updatedAt: '2036-01-01T08:00:00.000Z',
    scheduleState: 'expired',
    expiresAt: '2036-03-03T10:00:00.000Z',
  };

  it('mapMeetingToRecord keeps status upcoming and labels time Expired or Past', () => {
    const expired = mapMeetingToRecord(meeting, 'user-caller');
    expect(expired.status).toBe('upcoming');
    expect(expired.timeLabel).toBe('Expired');
    const grace = mapMeetingToRecord({ ...meeting, scheduleState: 'grace' }, 'user-caller');
    expect(grace.status).toBe('upcoming');
    expect(grace.timeLabel).toBe('Past');
    const upcoming = mapMeetingToRecord({ ...meeting, scheduleState: 'upcoming' }, 'user-caller');
    expect(upcoming.timeLabel).toBe('Scheduled');
  });

  it('an expired meeting stays in the listed meetings', () => {
    expect(isListedMeeting(meeting)).toBe(true);
    expect([meeting].filter(isListedMeeting).map((m) => m.id)).toEqual(['mtg-expired-1']);
  });
});
