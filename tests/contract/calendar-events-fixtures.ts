// Shared types and helpers for the calendar events contract files (docs/calendar-meetings.md
// "Calendar"). Written by the lead before the build; do not edit to make tests pass.
import { expect } from "bun:test";

import type { ContractTarget } from "./harness.ts";
import { api, createTeam, json, type Person } from "./org-fixtures.ts";

export interface Attendee {
  userId: string;
  displayName: string;
  rsvp: "needs_action" | "accepted" | "declined" | "tentative";
  proposedStartAt: string | null;
  proposedEndAt: string | null;
}

export interface CalendarEvent {
  id: string;
  organizerId: string;
  organizerDisplayName: string;
  layer: "personal" | "team" | "rooms";
  teamId: string | null;
  kind: "event" | "ooo";
  showAs: "busy" | "tentative" | "free" | "ooo";
  visibility: "default" | "private";
  title: string;
  description: string;
  location: string;
  color: string;
  roomId: string | null;
  conference: Record<string, unknown> | null;
  agendaDocId: string | null;
  isAllDay: boolean;
  startLocal: string | null;
  timeZone: string | null;
  durationMinutes: number | null;
  startAt: string | null;
  endAt: string | null;
  startOn: string | null;
  endOn: string | null;
  attendees: Attendee[];
  cancelledAt: string | null;
  cancelledById: string | null;
  cancelledByDisplayName: string | null;
  createdAt: string;
  updatedAt: string;
  rrule: string | null;
  seriesId: string | null;
  recurrenceInstanceStart: string | null;
  reminderMinutes: number | null;
}

export interface BusyRow {
  startAt: string;
  endAt: string;
  showAs: string;
  ownerId: string;
  ownerDisplayName: string;
}

export interface FreeBusyEntry {
  userId: string;
  visibility: "busy" | "hidden";
  busy: BusyRow[];
}

export interface TimelineEntry {
  roomId: string;
  startAt: string;
  endAt: string;
  bookedById: string;
  bookedByDisplayName: string;
  eventId: string | null;
  title: string | null;
}

export interface RoomAvailability {
  roomId: string;
  isAvailable: boolean;
  conflicts: { startAt: string; endAt: string; bookedById: string; bookedByDisplayName: string }[];
}

export const EVENT_KEYS = [
  "agendaDocId", "attendees", "cancelledAt", "cancelledByDisplayName", "cancelledById", "color", "conference", "createdAt", "description", "durationMinutes",
  "endAt", "endOn", "id", "isAllDay", "kind", "layer", "location", "organizerDisplayName", "organizerId",
  "recurrenceInstanceStart", "reminderMinutes", "roomId", "rrule", "seriesId", "showAs", "startAt", "startLocal", "startOn", "teamId", "timeZone",
  "title", "updatedAt", "visibility",
];
export const ATTENDEE_KEYS = ["displayName", "proposedEndAt", "proposedStartAt", "rsvp", "userId"];
export const BUSY_KEYS = ["endAt", "ownerDisplayName", "ownerId", "showAs", "startAt"];
export const FREE_BUSY_KEYS = ["busy", "userId", "visibility"];
export const TIMELINE_KEYS = ["bookedByDisplayName", "bookedById", "endAt", "eventId", "roomId", "startAt", "title"];
export const AVAILABILITY_KEYS = ["conflicts", "isAvailable", "roomId"];
export const CONFLICT_KEYS = ["bookedByDisplayName", "bookedById", "endAt", "startAt"];
export const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export const BLOCKED = "calendar.room_booking_blocked";
export const CONFLICT = "calendar.room_booking_conflict";

export function unique(prefix: string): string {
  return `${prefix} ${Bun.randomUUIDv7().slice(-8)}`;
}

export function count(actions: string[], action: string): number {
  return actions.filter((a) => a === action).length;
}

/** A timed event body: wall clock in `timeZone`, `durationMinutes` long. */
export function timed(startLocal: string, durationMinutes = 60, timeZone = "Asia/Jakarta"): Record<string, unknown> {
  return { isAllDay: false, startLocal, timeZone, durationMinutes };
}

/** An all-day event body over the inclusive dates. */
export function allDay(startOn: string, endOn = startOn): Record<string, unknown> {
  return { isAllDay: true, startOn, endOn };
}

/** The wall clock `minutesFromNow` minutes from now in UTC, to the minute: `YYYY-MM-DDTHH:MM:00`. */
export function utcWallClock(minutesFromNow: number): string {
  const d = new Date(Date.now() + minutesFromNow * 60_000);
  return `${d.toISOString().slice(0, 16)}:00`;
}

/** Today's date in UTC shifted by `days`. */
export function utcDate(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

export function calendarApi(target: () => ContractTarget) {
  const call = (caller: Person, method: string, path: string, body?: unknown) => api(target(), method, path, { cookie: caller.cookie, body });
  const raw = (caller: Person, method: string, path: string, rawBody: string) => api(target(), method, path, { cookie: caller.cookie, rawBody });

  async function createEvent(caller: Person, body: Record<string, unknown>): Promise<CalendarEvent> {
    return json<CalendarEvent>(await call(caller, "POST", "/v1/calendar/events", { title: unique("Event"), ...body }), 201);
  }

  async function createRoom(admin: Person): Promise<{ id: string; name: string }> {
    return json<{ id: string; name: string }>(await call(admin, "POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 6 }), 201);
  }

  async function freeBusy(caller: Person, userIds: string[], fromAt: string, toAt: string): Promise<FreeBusyEntry[]> {
    const body = await json<{ data: FreeBusyEntry[]; nextCursor: null }>(
      await call(caller, "POST", "/v1/calendar/free-busy", { userIds, fromAt, toAt }),
      200,
    );
    expect(Object.keys(body).sort()).toEqual(["data", "nextCursor"]);
    expect(body.nextCursor).toBeNull();
    return body.data;
  }

  async function availability(caller: Person, userId: string): Promise<string> {
    const body = await json<{ userId: string; status: string }>(await call(caller, "GET", `/v1/calendar/availability/${userId}`), 200);
    expect(Object.keys(body).sort()).toEqual(["status", "userId"]);
    expect(body.userId).toBe(userId);
    return body.status;
  }

  /** A team whose lead is `lead`; `members` join it. */
  async function team(owner: Person, lead: Person, members: Person[] = []): Promise<string> {
    const body = await createTeam(target(), owner, { leadId: lead.userId, memberIds: [lead.userId, ...members.map((m) => m.userId)] });
    return body.id;
  }

  /** Sets a member's profile time zone through the admin API. */
  async function setTimeZone(admin: Person, userId: string, timeZone: string | null): Promise<void> {
    await json(await call(admin, "PATCH", `/v1/admin/users/${userId}/profile`, { timeZone }), 200);
  }

  return { call, raw, createEvent, createRoom, freeBusy, availability, team, setTimeZone };
}

