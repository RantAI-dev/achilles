import type { components } from '../api/schema.gen';
import {
  DEFAULT_TIME_ZONE,
  projectAllDayRange,
  resolveTimedSlot,
} from './calendarTime';
import type { WorkingHours } from './directoryStore';
import { exceptionRecordOf, type SeriesRow } from './calendarSeriesRows';
import { findHoldConflicts, type RoomHold } from './calendarHolds';
import { type AttendeeAnswer, rowAnswers } from './calendarAnswers';
import calendarFixture from './fixtures/calendar.json';
import orgFixture from './fixtures/org.json';
import { type CallerContext, type RequestContext, resolveCaller } from './handlers/auth';
import { errorResponse, type FieldError, fieldError, parseUuid } from './http';
import {
  coverMediaIdFor,
  mediaItemsForRoom,
  type RoomMediaRecord,
  seedRoomMediaFixtures,
} from './calendarRoomMediaStore';
import { computeMembershipStatus, type DemoStore } from './store';

export type CalendarSettingsResponse = components['schemas']['CalendarSettingsResponse'];
export type HolidayResponse = components['schemas']['HolidayResponse'];
/**
 * `coverMediaId` and `mediaCount` are the W3-24 additions to RoomResponse. Until schema.gen.ts is
 * regenerated they are declared here; afterwards this intersection is redundant and can go.
 */
export type RoomResponse = components['schemas']['RoomResponse'] & {
  coverMediaId: string | null;
  mediaCount: number;
};
export type EventResponse = components['schemas']['EventResponse'];
export type EventAttendeeResponse = components['schemas']['EventAttendeeResponse'];
export type WeekStart = 'monday' | 'sunday';
export type HolidayKind = 'public' | 'company';
export type RoomColor = 'blue' | 'emerald' | 'amber' | 'sky';
export type EventLayer = 'personal' | 'team' | 'rooms';
export type EventKind = 'event' | 'ooo';
export type ShowAs = 'busy' | 'tentative' | 'free' | 'ooo';
export type EventVisibility = 'default' | 'private';
export type RsvpStatus = 'needs_action' | 'accepted' | 'declined' | 'tentative';

export interface CalendarSettingsRecord {
  workingHours: WorkingHours;
  weekStartsOn: WeekStart;
  defaultTimeZone: string;
  updatedAt: string | null;
}

export interface HolidayRecord {
  id: string;
  orgId: string;
  occursOn: string;
  name: string;
  kind: HolidayKind;
  createdAt: string;
  updatedAt: string;
}

export interface RoomRecord {
  id: string;
  orgId: string;
  name: string;
  floor: string;
  capacity: number;
  equipment: string[];
  color: RoomColor;
  isApprovalRequired: boolean;
  notes: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EventAttendeeRecord {
  userId: string;
  rsvp: RsvpStatus;
  /** The time this attendee proposed for the event; null when none is pending. */
  proposedStartAt?: string | null;
  proposedEndAt?: string | null;
}

export interface CalendarEventRecord {
  id: string;
  orgId: string;
  organizerId: string;
  layer: EventLayer;
  teamId: string | null;
  kind: EventKind;
  showAs: ShowAs;
  visibility: EventVisibility;
  title: string;
  description: string;
  location: string;
  color: RoomColor;
  roomId: string | null;
  conference: Record<string, unknown> | null;
  agendaDocId: string | null;
  isAllDay: boolean;
  startLocal: string | null;
  timeZone: string | null;
  durationMinutes: number | null;
  startAt: string | null;
  endAt: string | null;
  startAtMs: number | null;
  endAtMs: number | null;
  startOn: string | null;
  endOn: string | null;
  attendees: EventAttendeeRecord[];
  cancelledAt: string | null;
  /** Who cancelled the event; null while it is live. Only the organizer may cancel. */
  cancelledBy: string | null;
  /** The canonical RRULE of a series master; null for a single event and for an exception. */
  rrule: string | null;
  /** The master an exception belongs to; null for a master and a single event. */
  seriesId: string | null;
  /** The occurrence key an exception replaces; null for a master and a single event. */
  recurrenceInstanceStart: string | null;
  /** Minutes before start that the reminder fires; series-wide, null for out-of-office and when unset. */
  reminderMinutes: number | null;
  /** Time-ordered id of the room and slot the record holds, renewed when either moves. Breaks ties on the timeline. */
  slotSeq: string;
  createdAt: string;
  updatedAt: string;
}

interface CalendarFixtureEvent {
  id: string;
  organizerId: string;
  title: string;
  layer?: string;
  teamId?: string;
  kind?: string;
  showAs?: string;
  visibility?: string;
  description?: string;
  location?: string;
  color?: string;
  roomId?: string;
  attendeeIds?: string[];
  isAllDay: boolean;
  startLocal?: string;
  timeZone?: string;
  durationMinutes?: number;
  startOn?: string;
  endOn?: string;
  rrule?: string;
  exceptions?: CalendarFixtureException[];
}

/** One occurrence of a fixture series moved to a new start; `originalStartLocal` names the occurrence. */
interface CalendarFixtureException {
  originalStartLocal: string;
  startLocal: string;
  title: string;
}

/**
 * The exception record a fixture moves one occurrence of `master` with. Null when either wall clock does
 * not resolve in the master's zone, which the server's fixture validation rejects before seeding.
 */
function seedException(master: CalendarEventRecord, ex: CalendarFixtureException, now: string): CalendarEventRecord | null {
  if (!master.timeZone || master.durationMinutes === null) return null;
  const original = resolveTimedSlot(ex.originalStartLocal, master.timeZone, master.durationMinutes);
  const moved = resolveTimedSlot(ex.startLocal, master.timeZone, master.durationMinutes);
  if (!original || !moved) return null;
  return {
    ...exceptionRecordOf(master, original.startAt, newCalendarId(), newCalendarId(), now),
    title: ex.title,
    startLocal: ex.startLocal,
    startAt: moved.startAt,
    endAt: moved.endAt,
    startAtMs: moved.startAtMs,
    endAtMs: moved.endAtMs,
  };
}

function defaultSettings(): CalendarSettingsRecord {
  return {
    workingHours: { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' },
    weekStartsOn: 'monday',
    defaultTimeZone: DEFAULT_TIME_ZONE,
    updatedAt: null,
  };
}

let lastCalendarIdMs = -1;
let calendarIdSeq = 0;

/** Creates a UUID v7 (creation order) so id ties break in creation order as Rust does. */
export function newCalendarId(): string {
  let now = Date.now();
  if (now <= lastCalendarIdMs) {
    now = lastCalendarIdMs;
    calendarIdSeq += 1;
    if (calendarIdSeq > 0xfff) {
      now = lastCalendarIdMs + 1;
      calendarIdSeq = 0;
    }
  } else {
    calendarIdSeq = crypto.getRandomValues(new Uint16Array(1))[0] & 0xfff;
  }
  lastCalendarIdMs = now;
  const random = crypto.getRandomValues(new Uint8Array(8));
  const buf = new Uint8Array(16);
  buf[0] = Math.floor(now / 2 ** 40) & 0xff;
  buf[1] = Math.floor(now / 2 ** 32) & 0xff;
  buf[2] = Math.floor(now / 2 ** 24) & 0xff;
  buf[3] = Math.floor(now / 2 ** 16) & 0xff;
  buf[4] = Math.floor(now / 2 ** 8) & 0xff;
  buf[5] = now & 0xff;
  buf[6] = 0x70 | ((calendarIdSeq >> 8) & 0x0f);
  buf[7] = calendarIdSeq & 0xff;
  buf[8] = 0x80 | (random[0] & 0x3f);
  buf.set(random.subarray(1), 9);
  const hex = [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function cloneSettings(s: CalendarSettingsRecord): CalendarSettingsResponse {
  return {
    workingHours: {
      days: [...s.workingHours.days],
      start: s.workingHours.start,
      end: s.workingHours.end,
    },
    weekStartsOn: s.weekStartsOn,
    defaultTimeZone: s.defaultTimeZone,
    updatedAt: s.updatedAt,
  };
}

export function toRoomResponse(r: RoomRecord, calendar: CalendarStore): RoomResponse {
  const media = mediaItemsForRoom(calendar, r.id);
  return {
    id: r.id,
    name: r.name,
    floor: r.floor,
    capacity: r.capacity,
    equipment: [...r.equipment],
    color: r.color,
    isApprovalRequired: r.isApprovalRequired,
    notes: r.notes,
    archivedAt: r.archivedAt,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    coverMediaId: coverMediaIdFor(media),
    mediaCount: media.length,
  };
}

export function toHolidayResponse(h: HolidayRecord): HolidayResponse {
  return {
    id: h.id,
    occursOn: h.occursOn,
    name: h.name,
    kind: h.kind,
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
  };
}

export class CalendarStore {
  settingsByOrg = new Map<string, CalendarSettingsRecord>();
  holidays = new Map<string, HolidayRecord>();
  rooms = new Map<string, RoomRecord>();
  /** Room photos and videos by media id (calendarRoomMediaStore.ts). */
  roomMedia = new Map<string, RoomMediaRecord>();
  events = new Map<string, CalendarEventRecord>();
  /** Overrides per series master, per occurrence key, per attendee (calendarAnswers.ts). */
  occurrenceAnswers = new Map<string, Map<string, Map<string, AttendeeAnswer>>>();
  /** Reminders already delivered, keyed by record and occurrence (calendarReminders.ts). */
  deliveredReminders = new Set<string>();
  /** Cancelled events a person removed from their own calendar, keyed org|event|user. */
  eventRemovals = new Set<string>();
  /** The reminder clock of each org: the time the demo has been moved forward by `advanceScheduledJobs`. */
  reminderOffsetMs = new Map<string, number>();

  reset(store: DemoStore): void {
    this.settingsByOrg.clear();
    this.holidays.clear();
    this.rooms.clear();
    this.roomMedia.clear();
    this.events.clear();
    this.occurrenceAnswers.clear();
    this.deliveredReminders.clear();
    this.eventRemovals.clear();
    this.reminderOffsetMs.clear();
    this.seedFixtures(store);
  }

  private seedFixtures(store: DemoStore): void {
    const now = store.nowIso();
    const orgId = orgFixture.id;

    if (calendarFixture.settings) {
      this.settingsByOrg.set(orgId, {
        workingHours: {
          days: [...calendarFixture.settings.workingHours.days],
          start: calendarFixture.settings.workingHours.start,
          end: calendarFixture.settings.workingHours.end,
        },
        weekStartsOn: calendarFixture.settings.weekStartsOn as WeekStart,
        defaultTimeZone: calendarFixture.settings.defaultTimeZone,
        updatedAt: now,
      });
    }

    for (const h of calendarFixture.holidays ?? []) {
      this.holidays.set(h.id, {
        id: h.id,
        orgId,
        occursOn: h.occursOn,
        name: h.name,
        kind: h.kind as HolidayKind,
        createdAt: now,
        updatedAt: now,
      });
    }

    for (const r of calendarFixture.rooms ?? []) {
      this.rooms.set(r.id, {
        id: r.id,
        orgId,
        name: r.name,
        floor: r.floor ?? '',
        capacity: r.capacity,
        equipment: [...(r.equipment ?? [])],
        color: (r.color ?? 'blue') as RoomColor,
        isApprovalRequired: Boolean(r.isApprovalRequired),
        notes: r.notes ?? '',
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      });
    }
    seedRoomMediaFixtures(store);

    const fixtureEvents = (calendarFixture as { events?: CalendarFixtureEvent[] }).events ?? [];
    for (const e of fixtureEvents) {
      const kind = (e.kind ?? 'event') as EventKind;
      const showAs = (e.showAs ?? (kind === 'ooo' ? 'ooo' : 'busy')) as ShowAs;
      const layer = (e.layer ?? 'personal') as EventLayer;
      const visibility = (e.visibility ?? 'default') as EventVisibility;
      const color = (e.color ?? 'blue') as RoomColor;

      let startAt: string | null = null;
      let endAt: string | null = null;
      let startAtMs: number | null = null;
      let endAtMs: number | null = null;

      if (!e.isAllDay && e.startLocal && e.timeZone && e.durationMinutes) {
        const resolved = resolveTimedSlot(e.startLocal, e.timeZone, e.durationMinutes);
        if (resolved) {
          startAt = resolved.startAt;
          endAt = resolved.endAt;
          startAtMs = resolved.startAtMs;
          endAtMs = resolved.endAtMs;
        }
      }

      const attendees: EventAttendeeRecord[] = [{ userId: e.organizerId, rsvp: 'accepted' }];
      for (const uid of e.attendeeIds ?? []) {
        if (uid !== e.organizerId && !attendees.some((a) => a.userId === uid)) {
          attendees.push({ userId: uid, rsvp: 'needs_action' });
        }
      }

      const record: CalendarEventRecord = {
        id: e.id,
        orgId,
        organizerId: e.organizerId,
        layer,
        teamId: e.teamId ?? null,
        kind,
        showAs,
        visibility,
        title: e.title,
        description: e.description ?? '',
        location: e.location ?? '',
        color,
        roomId: e.roomId ?? null,
        conference: null,
        agendaDocId: null,
        isAllDay: e.isAllDay,
        startLocal: e.isAllDay ? null : (e.startLocal ?? null),
        timeZone: e.isAllDay ? null : (e.timeZone ?? null),
        durationMinutes: e.isAllDay ? null : (e.durationMinutes ?? null),
        startAt,
        endAt,
        startAtMs,
        endAtMs,
        startOn: e.isAllDay ? (e.startOn ?? null) : null,
        endOn: e.isAllDay ? (e.endOn ?? e.startOn ?? null) : null,
        attendees,
        cancelledAt: null,
        cancelledBy: null,
        rrule: e.rrule ?? null,
        seriesId: null,
        recurrenceInstanceStart: null,
        reminderMinutes: null,
        slotSeq: newCalendarId(),
        createdAt: now,
        updatedAt: now,
      };
      this.events.set(record.id, record);
      for (const ex of e.exceptions ?? []) {
        const moved = seedException(record, ex, now);
        if (moved) this.events.set(moved.id, moved);
      }
    }
  }

  getSettings(orgId: string): CalendarSettingsRecord {
    return this.settingsByOrg.get(orgId) ?? defaultSettings();
  }

  /** The zone Rust projects all-day events into for this user: profile zone, else the org default. */
  resolveProjectionTimeZone(store: DemoStore, orgId: string, userId: string): string {
    const profileTz = store.directory.getProfile(orgId, userId).timeZone;
    return profileTz ?? this.getSettings(orgId).defaultTimeZone;
  }

  /** Resolves the `[startAt, endAt)` interval of an event in the given (caller/target) zone. */
  resolveEventInterval(
    event: CalendarEventRecord,
    timeZone: string
  ): { startAt: string; endAt: string; startAtMs: number; endAtMs: number } {
    if (!event.isAllDay && event.startAt && event.endAt && event.startAtMs !== null && event.endAtMs !== null) {
      return {
        startAt: event.startAt,
        endAt: event.endAt,
        startAtMs: event.startAtMs,
        endAtMs: event.endAtMs,
      };
    }
    const projected = projectAllDayRange(event.startOn!, event.endOn!, timeZone);
    if (!projected) {
      throw new Error(`Failed to project all-day event ${event.id}`);
    }
    return projected;
  }

  /** Kept for callers that ask for one event's conflicts; holds are derived in calendarHolds.ts. */
  findRoomConflicts(
    orgId: string,
    roomId: string,
    startAtMs: number,
    endAtMs: number,
    excludeEventId?: string | null
  ): RoomHold[] {
    return findHoldConflicts(this.events.values(), orgId, roomId, startAtMs, endAtMs, (h) =>
      excludeEventId ? h.familyId === excludeEventId : false
    );
  }

  /** `row` is the occurrence or exception a read shows; without one, the record itself. */
  toEventResponse(store: DemoStore, event: CalendarEventRecord, timeZone: string, row?: SeriesRow): EventResponse {
    const interval = row ?? this.resolveEventInterval(event, timeZone);
    const dates = row ? { startOn: row.startOn, endOn: row.endOn } : { startOn: event.startOn, endOn: event.endOn };
    const organizer = store.users.get(event.organizerId);
    return {
      id: event.id,
      organizerId: event.organizerId,
      organizerDisplayName: organizer?.displayName ?? '',
      layer: event.layer,
      teamId: event.teamId,
      kind: event.kind,
      showAs: event.showAs,
      visibility: event.visibility,
      title: event.title,
      description: event.description,
      location: event.location,
      color: event.color,
      roomId: event.roomId,
      conference: event.conference,
      agendaDocId: event.agendaDocId,
      isAllDay: event.isAllDay,
      startLocal: row ? row.startLocal : event.startLocal,
      timeZone: event.timeZone,
      durationMinutes: event.durationMinutes,
      startAt: interval.startAt,
      endAt: interval.endAt,
      startOn: dates.startOn,
      endOn: dates.endOn,
      attendees: [...rowAnswers(store, { event, occurrence: row?.occurrence ?? false, key: row?.key ?? null })].map(
        ([userId, answer]) => ({
          userId,
          displayName: store.users.get(userId)?.displayName ?? '',
          rsvp: answer.rsvp,
          proposedStartAt: answer.proposedStartAt,
          proposedEndAt: answer.proposedEndAt,
        })
      ),
      reminderMinutes: event.reminderMinutes,
      rrule: event.rrule,
      seriesId: row?.occurrence ? event.id : event.seriesId,
      recurrenceInstanceStart: row ? row.key : event.recurrenceInstanceStart,
      cancelledAt: event.cancelledAt,
      cancelledById: event.cancelledBy,
      cancelledByDisplayName: event.cancelledBy ? (store.users.get(event.cancelledBy)?.displayName ?? null) : null,
      createdAt: event.createdAt,
      updatedAt: event.updatedAt,
    };
  }
}

export function isActiveOrgMember(store: DemoStore, orgId: string, userId: string): boolean {
  const user = store.users.get(userId);
  if (!user) return false;
  const membership = store.memberships.find((m) => m.orgId === orgId && m.userId === userId);
  if (!membership) return false;
  return computeMembershipStatus(user, membership) !== 'deactivated';
}

export function sharesTeam(store: DemoStore, orgId: string, userA: string, userB: string): boolean {
  if (userA === userB) return true;
  const teamsA = new Set<string>();
  for (const tm of store.teamMembers) {
    if (tm.orgId === orgId && tm.userId === userA) {
      teamsA.add(tm.teamId);
    }
  }
  if (teamsA.size === 0) return false;
  return store.teamMembers.some((tm) => tm.orgId === orgId && tm.userId === userB && teamsA.has(tm.teamId));
}

export function isUserInTeam(store: DemoStore, orgId: string, teamId: string, userId: string): boolean {
  return store.teamMembers.some((tm) => tm.orgId === orgId && tm.teamId === teamId && tm.userId === userId);
}

export function requireCalendarCaller(
  ctx: RequestContext
): { ok: true; caller: CallerContext } | { ok: false; response: Response } {
  return resolveCaller(ctx, ctx.init.headers, ctx.requestId);
}

export function requireCalendarAdmin(
  caller: CallerContext,
  requestId: string,
  message: string
): Response | null {
  if (caller.role === 'owner' || caller.role === 'admin') return null;
  return errorResponse('permission_denied', requestId, { message });
}

export function parseCalendarPathUuid(
  field: string,
  raw: string
): { ok: true; id: string } | { ok: false; error: FieldError } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, error: fieldError(field, 'invalid', `${field} must be a UUID.`) };
  }
  const id = parseUuid(decoded);
  if (!id) {
    return { ok: false, error: fieldError(field, 'invalid', `${field} must be a UUID.`) };
  }
  return { ok: true, id };
}
