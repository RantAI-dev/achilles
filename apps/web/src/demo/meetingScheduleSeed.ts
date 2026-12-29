// Door 1's example schedule: the fixture meetings get calendar events dated from the store's clock,
// so Meetings can show when each one runs. The server's seed-dev does not read it.
import { instantToWallClock } from '../lib/zonedTime';
import { resolveTimedSlot, DEFAULT_TIME_ZONE } from './calendarTime';
import { newCalendarId, type CalendarEventRecord, type RoomColor } from './calendarStore';
import type { DemoStore } from './store';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

interface Slot {
  meetingId: string;
  /** Minutes from now to the start, before rounding down to a quarter hour. */
  fromNowMinutes?: number;
  /** A fixed wall-clock time on the day `dayOffset` days from today. */
  dayOffset?: number;
  at?: string;
  /** Moves the day back to this weekday (0 Sunday), for a weekly series. */
  weekday?: number;
  minutes: number;
  color: RoomColor;
  rrule?: string;
}

const SLOTS: Slot[] = [
  // Running now, so it can be joined straight away.
  { meetingId: '7c68226e-377c-543e-b59c-03c34db09d9b', fromNowMinutes: -10, minutes: 45, color: 'blue' },
  { meetingId: 'ed825b01-373f-5de0-b283-359513a84cef', fromNowMinutes: 180, minutes: 30, color: 'amber' },
  { meetingId: '505d96ff-73e2-5810-8192-e564af1f881d', fromNowMinutes: 300, minutes: 45, color: 'sky' },
  { meetingId: 'da760e44-1990-5faa-9cd7-f07bd333563e', dayOffset: 1, at: '09:30', minutes: 60, color: 'emerald' },
  // A weekly series that started three weeks ago, so its next occurrence is ahead.
  { meetingId: 'a7ea9f50-e6c1-59e6-8e0c-838577f3c4bb', dayOffset: -21, weekday: 1, at: '10:00', minutes: 30, color: 'amber', rrule: 'FREQ=WEEKLY' },
  // A sync from last month, past its 30-day grace, holding the seeded recording.
  { meetingId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4d01', dayOffset: -33, at: '10:00', minutes: 30, color: 'amber' },
];

function startLocalOf(slot: Slot, nowMs: number): string {
  if (slot.fromNowMinutes !== undefined) {
    const quarter = 15 * MINUTE_MS;
    const at = Math.floor((nowMs + slot.fromNowMinutes * MINUTE_MS) / quarter) * quarter;
    return instantToWallClock(at, DEFAULT_TIME_ZONE);
  }
  let dayMs = nowMs + (slot.dayOffset ?? 0) * DAY_MS;
  if (slot.weekday !== undefined) {
    const current = new Date(`${instantToWallClock(dayMs, DEFAULT_TIME_ZONE).slice(0, 10)}T12:00:00Z`).getUTCDay();
    dayMs -= ((current - slot.weekday + 7) % 7) * DAY_MS;
  }
  const day = instantToWallClock(dayMs, DEFAULT_TIME_ZONE).slice(0, 10);
  return `${day}T${slot.at ?? '09:00'}:00`;
}

const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

function weekdayCode(startLocal: string): string {
  return BYDAY[new Date(`${startLocal.slice(0, 10)}T12:00:00Z`).getUTCDay()];
}

/** Links each fixture meeting to a calendar event, as Add Achilles Meeting would have. */
export function seedMeetingSchedule(store: DemoStore): void {
  const nowMs = store.nowMs();
  const now = store.nowIso();
  for (const slot of SLOTS) {
    const meeting = store.meetings.meetings.get(slot.meetingId);
    if (!meeting || meeting.calendarEventId !== null) continue;
    const startLocal = startLocalOf(slot, nowMs);
    const resolved = resolveTimedSlot(startLocal, DEFAULT_TIME_ZONE, slot.minutes);
    if (!resolved) continue;
    const id = newCalendarId();
    const record: CalendarEventRecord = {
      id,
      orgId: meeting.orgId ?? meeting.hostOrgId,
      organizerId: meeting.hostId,
      layer: 'personal',
      teamId: null,
      kind: 'event',
      showAs: 'busy',
      visibility: 'default',
      title: meeting.title,
      description: '',
      location: '',
      color: slot.color,
      roomId: null,
      conference: { provider: 'achilles', meetingId: meeting.id, joinUrl: `http://web.allowed.test/meetings/${meeting.id}` },
      agendaDocId: null,
      isAllDay: false,
      startLocal,
      timeZone: DEFAULT_TIME_ZONE,
      durationMinutes: slot.minutes,
      ...resolved,
      startOn: null,
      endOn: null,
      attendees: meeting.participants.map((p) => ({ userId: p.userId, rsvp: p.role === 'host' ? 'accepted' : 'needs_action' })),
      cancelledAt: null,
      cancelledBy: null,
      rrule: slot.rrule ? `${slot.rrule};BYDAY=${weekdayCode(startLocal)}` : null,
      seriesId: null,
      recurrenceInstanceStart: null,
      reminderMinutes: null,
      slotSeq: newCalendarId(),
      createdAt: now,
      updatedAt: now,
    };
    store.calendar.events.set(id, record);
    meeting.calendarEventId = id;
    // A recording made in that meeting carries the meeting's own time, not the seed's.
    const startAt = record.startAt;
    if (!startAt) continue;
    for (const recording of store.meetings.recordingsByMeeting.get(meeting.id) ?? []) {
      recording.startedAt = startAt;
      recording.createdAt = startAt;
      if (recording.durationSeconds !== null) {
        recording.endedAt = new Date(Date.parse(startAt) + recording.durationSeconds * 1000).toISOString();
      }
    }
  }
}
