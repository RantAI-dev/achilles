import type { components } from '../api/schema.gen';
import {
  DEFAULT_TIME_ZONE,
  intervalsOverlap,
  projectAllDayRange,
  resolveTimedSlot,
} from './calendarTime';
import type { WorkingHours } from './directoryStore';
import calendarFixture from './fixtures/calendar.json';
import orgFixture from './fixtures/org.json';
import { type CallerContext, type RequestContext, resolveCaller } from './handlers/auth';
import { errorResponse, type FieldError, fieldError, parseUuid } from './http';
import { computeMembershipStatus, type DemoStore } from './store';

export type CalendarSettingsResponse = components['schemas']['CalendarSettingsResponse'];
export type HolidayResponse = components['schemas']['HolidayResponse'];
export type RoomResponse = components['schemas']['RoomResponse'];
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
  createdAt: string;
  updatedAt: string;
}

export interface RoomBookingRecord {
  bookingId: string;
  orgId: string;
  roomId: string;
  eventId: string;
  bookedById: string;
  startAt: string;
  endAt: string;
  startAtMs: number;
  endAtMs: number;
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

export function toRoomResponse(r: RoomRecord): RoomResponse {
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
  events = new Map<string, CalendarEventRecord>();
  roomBookings = new Map<string, RoomBookingRecord>();

  reset(store: DemoStore): void {
    this.settingsByOrg.clear();
    this.holidays.clear();
    this.rooms.clear();
    this.events.clear();
    this.roomBookings.clear();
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
        createdAt: now,
        updatedAt: now,
      };
      this.events.set(record.id, record);

      if (record.roomId && startAt !== null && endAt !== null && startAtMs !== null && endAtMs !== null) {
        const bookingId = newCalendarId();
        this.roomBookings.set(record.id, {
          bookingId,
          orgId,
          roomId: record.roomId,
          eventId: record.id,
          bookedById: record.organizerId,
          startAt,
          endAt,
          startAtMs,
          endAtMs,
        });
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

  toEventResponse(store: DemoStore, event: CalendarEventRecord, timeZone: string): EventResponse {
    const interval = this.resolveEventInterval(event, timeZone);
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
      startLocal: event.startLocal,
      timeZone: event.timeZone,
      durationMinutes: event.durationMinutes,
      startAt: interval.startAt,
      endAt: interval.endAt,
      startOn: event.startOn,
      endOn: event.endOn,
      attendees: event.attendees.map((a) => ({
        userId: a.userId,
        displayName: store.users.get(a.userId)?.displayName ?? '',
        rsvp: a.rsvp,
        // Propose-time is not in the demo yet (RSVP web row).
        proposedStartAt: null,
        proposedEndAt: null,
      })),
      // Single events only: recurring series and reminders reach the demo with their web rows.
      reminderMinutes: null,
      rrule: null,
      seriesId: null,
      recurrenceInstanceStart: null,
      cancelledAt: event.cancelledAt,
      createdAt: event.createdAt,
      updatedAt: event.updatedAt,
    };
  }

  findRoomConflicts(
    orgId: string,
    roomId: string,
    startAtMs: number,
    endAtMs: number,
    excludeEventId?: string | null
  ): RoomBookingRecord[] {
    const hits: RoomBookingRecord[] = [];
    for (const booking of this.roomBookings.values()) {
      if (booking.orgId !== orgId || booking.roomId !== roomId) continue;
      if (excludeEventId && booking.eventId === excludeEventId) continue;
      if (intervalsOverlap(booking.startAtMs, booking.endAtMs, startAtMs, endAtMs)) {
        hits.push(booking);
      }
    }
    hits.sort((a, b) =>
      a.startAtMs !== b.startAtMs
        ? a.startAtMs - b.startAtMs
        : a.bookingId < b.bookingId
          ? -1
          : a.bookingId > b.bookingId
            ? 1
            : 0
    );
    return hits;
  }

  setRoomBooking(event: CalendarEventRecord): void {
    if (event.cancelledAt !== null || !event.roomId || event.startAt === null || event.endAt === null || event.startAtMs === null || event.endAtMs === null) {
      this.roomBookings.delete(event.id);
      return;
    }
    const existing = this.roomBookings.get(event.id);
    // The server deletes and re-inserts a hold whose room or slot moved, so it gets a new id.
    const unchanged =
      existing !== undefined &&
      existing.roomId === event.roomId &&
      existing.startAtMs === event.startAtMs &&
      existing.endAtMs === event.endAtMs;
    this.roomBookings.set(event.id, {
      bookingId: unchanged ? existing.bookingId : newCalendarId(),
      orgId: event.orgId,
      roomId: event.roomId,
      eventId: event.id,
      bookedById: event.organizerId,
      startAt: event.startAt,
      endAt: event.endAt,
      startAtMs: event.startAtMs,
      endAtMs: event.endAtMs,
    });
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
