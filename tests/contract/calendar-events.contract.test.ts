// Contract for single calendar events and room bookings (docs/calendar-meetings.md "Calendar"):
// wall-clock times resolve through the zone, all-day events stay dates, the database refuses two
// overlapping bookings of one room, and edits and cancels move or free the hold.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import {
  allDay, ATTENDEE_KEYS, AVAILABILITY_KEYS, calendarApi, type CalendarEvent, CONFLICT, CONFLICT_KEYS, count, EVENT_KEYS, ISO,
  type RoomAvailability, timed, unique,
} from "./calendar-events-fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, auditActions, json, orgWithRoles, person } from "./org-fixtures.ts";

setDefaultTimeout(30_000);

describeContract("calendar.events", (target) => {
  const { call, raw, createEvent, createRoom, team } = calendarApi(target);

  async function fieldsOf(res: Response): Promise<string[]> {
    return ((await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? []).sort();
  }

  test("openapi.json documents every new calendar path", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([
        "/v1/calendar/events",
        "/v1/calendar/events/{eventId}",
        "/v1/calendar/rooms/availability",
        "/v1/calendar/rooms/timeline",
        "/v1/calendar/free-busy",
        "/v1/calendar/availability/{userId}",
      ]),
    );
  });

  test("create: a timed event has the exact shape, resolves its wall clock in the zone, and is audited", async () => {
    const org = await orgWithRoles(target());
    const body = {
      title: "  Sprint review  ",
      description: "Demo the onboarding flow",
      location: "Floor 3",
      color: "emerald",
      attendeeIds: [org.admin.userId],
      ...timed("2026-12-14T09:30:00", 45),
    };
    const res = await call(org.member, "POST", "/v1/calendar/events", body);
    const ev = await json<CalendarEvent>(res, 201);
    expect(Object.keys(ev).sort()).toEqual(EVENT_KEYS);
    expectCamelCaseKeys(ev);
    expect(ev).toMatchObject({
      organizerId: org.member.userId,
      layer: "personal",
      teamId: null,
      kind: "event",
      showAs: "busy",
      visibility: "default",
      title: "Sprint review",
      description: "Demo the onboarding flow",
      location: "Floor 3",
      color: "emerald",
      roomId: null,
      conference: null,
      agendaDocId: null,
      isAllDay: false,
      startLocal: "2026-12-14T09:30:00",
      timeZone: "Asia/Jakarta",
      durationMinutes: 45,
      startAt: "2026-12-14T02:30:00.000Z",
      endAt: "2026-12-14T03:15:00.000Z",
      startOn: null,
      endOn: null,
      cancelledAt: null,
      cancelledById: null,
      cancelledByDisplayName: null,
    });
    expect(ev.organizerDisplayName.length).toBeGreaterThan(0);
    expect(ev.createdAt).toMatch(ISO);
    expect(ev.attendees.map((a) => [a.userId, a.rsvp]).sort()).toEqual(
      [[org.member.userId, "accepted"], [org.admin.userId, "needs_action"]].sort(),
    );
    for (const a of ev.attendees) expect(Object.keys(a).sort()).toEqual(ATTENDEE_KEYS);
    expect(await json(await call(org.admin, "GET", `/v1/calendar/events/${ev.id}`), 200)).toEqual(ev);
    expect(count(await auditActions(target(), org.orgId), "calendar.event_created")).toBe(1);
  });

  test("create: a DST gap shifts forward and a DST overlap takes the earlier instant", async () => {
    const org = await orgWithRoles(target());
    const gap = await createEvent(org.member, timed("2026-03-08T02:30:00", 60, "America/New_York"));
    expect([gap.startAt, gap.endAt]).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-08T08:30:00.000Z"]);
    expect(gap.startLocal).toBe("2026-03-08T02:30:00");
    const overlap = await createEvent(org.member, timed("2026-11-01T01:30:00", 60, "America/New_York"));
    expect([overlap.startAt, overlap.endAt]).toEqual(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"]);
  });

  test("create: an all-day event keeps its dates; ooo is personal, shows as ooo, and allows no room", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, { kind: "ooo", ...allDay("2026-12-21", "2026-12-23") });
    expect(ev).toMatchObject({
      isAllDay: true, kind: "ooo", showAs: "ooo", layer: "personal", startOn: "2026-12-21", endOn: "2026-12-23",
      startLocal: null, timeZone: null, durationMinutes: null,
    });
    // The caller has no profile zone, so the org default (Asia/Jakarta) projects the dates.
    expect([ev.startAt, ev.endAt]).toEqual(["2026-12-20T17:00:00.000Z", "2026-12-23T17:00:00.000Z"]);
    const room = await createRoom(org.admin);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "Away", kind: "ooo", roomId: room.id, ...timed("2026-12-21T09:00:00") }))).toEqual(["/roomId"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "Away", kind: "ooo", showAs: "busy", ...allDay("2026-12-21") }))).toEqual(["/showAs"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "Away", showAs: "ooo", ...allDay("2026-12-21") }))).toEqual(["/showAs"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "Away", kind: "ooo", layer: "rooms", roomId: room.id, ...allDay("2026-12-21") }))).toEqual(["/layer", "/roomId"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "Offsite", roomId: room.id, ...allDay("2026-12-21") }))).toEqual(["/roomId"]);
  });

  test("create: every bad field is reported together, unknown keys and mixed timing are 400, and nothing is saved", async () => {
    const org = await orgWithRoles(target());
    const res = await call(org.member, "POST", "/v1/calendar/events", {
      title: "   ",
      layer: "galaxy",
      kind: "meeting",
      showAs: "away",
      visibility: "secret",
      color: "red",
      description: "d".repeat(4001),
      location: "l".repeat(201),
      isAllDay: false,
      startLocal: "2026-12-14 09:30",
      timeZone: "Mars/Olympus",
      durationMinutes: 0,
    });
    expect(await fieldsOf(res)).toEqual(
      ["/color", "/description", "/durationMinutes", "/kind", "/layer", "/location", "/showAs", "/startLocal", "/timeZone", "/title", "/visibility"],
    );
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", ...timed("2026-12-14T09:00:00", 10081) }))).toEqual(["/durationMinutes"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", isAllDay: false, startLocal: "2026-12-14T09:00:00" }))).toEqual(["/durationMinutes", "/timeZone"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", ...timed("2026-12-14T09:00:00"), startOn: "2026-12-14" }))).toEqual(["/startOn"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", ...allDay("2026-12-14"), durationMinutes: 30 }))).toEqual(["/durationMinutes"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", ...allDay("2026-12-14", "2026-12-13") }))).toEqual(["/endOn"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", ...allDay("2026-01-01", "2027-01-02") }))).toEqual(["/endOn"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", layer: "team", ...timed("2026-12-14T09:00:00") }))).toEqual(["/teamId"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", layer: "rooms", ...timed("2026-12-14T09:00:00") }))).toEqual(["/roomId"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", attendeeIds: [org.admin.userId, org.admin.userId], ...timed("2026-12-14T09:00:00") }))).toEqual(["/attendeeIds/1"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", conference: "https://meet.example", ...timed("2026-12-14T09:00:00") }))).toEqual(["/conference"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "a\u0000b", location: "x\ny", description: "ok\n\tline", conference: { k: "\u0000" }, ...timed("2026-12-14T09:00:00") }))).toEqual(["/conference", "/location", "/title"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", ...timed("1999-12-31T09:00:00") }))).toEqual(["/startLocal"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", conference: { notes: "n".repeat(2100) }, ...timed("2026-12-14T09:00:00") }))).toEqual(["/conference"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { title: "x", rrule: "FREQ=HOURLY", ...timed("2026-12-14T09:00:00") }))).toEqual(["/rrule"]);
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/events", { title: "x", id: Bun.randomUUIDv7(), ...timed("2026-12-14T09:00:00") }), "invalid_request");
    await expectErrorEnvelope(await raw(org.member, "POST", "/v1/calendar/events", "{"), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/events", { title: "x", description: "d".repeat(40_000), ...timed("2026-12-14T09:00:00") }), "payload_too_large");
    const listed = await allPages<CalendarEvent>(target(), org.member.cookie, "/v1/calendar/events?fromAt=2026-01-01T00:00:00.000Z&toAt=2026-04-01T00:00:00.000Z");
    expect(listed).toEqual([]);
    expect(count(await auditActions(target(), org.orgId), "calendar.event_created")).toBe(0);
  });

  test("create: a conference object and an agenda doc id are stored and returned as given", async () => {
    const org = await orgWithRoles(target());
    const agendaDocId = Bun.randomUUIDv7();
    const conference = { provider: "achilles", label: "Weekly sync" };
    const ev = await createEvent(org.member, { conference, agendaDocId, ...timed("2026-12-15T10:00:00") });
    expect(ev.conference).toEqual(conference);
    expect(ev.agendaDocId).toBe(agendaDocId);
  });

  test("references: an unknown or other-org attendee or room is 400 on that field, a team too for admins; an archived room is 409", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const foreignRoom = await createRoom(other.admin);
    const foreignTeam = await team(other.owner, other.member);
    const body = { title: "Kickoff", ...timed("2026-12-16T09:00:00") };
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { ...body, attendeeIds: [other.member.userId] }))).toEqual(["/attendeeIds/0"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { ...body, attendeeIds: [org.admin.userId, Bun.randomUUIDv7()] }))).toEqual(["/attendeeIds/1"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { ...body, roomId: foreignRoom.id }))).toEqual(["/roomId"]);
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/events", { ...body, roomId: Bun.randomUUIDv7() }))).toEqual(["/roomId"]);
    // Admins learn that a team id is unknown; members get 403 for any team they are not in, so they
    // cannot probe team ids.
    expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/events", { ...body, layer: "team", teamId: foreignTeam }))).toEqual(["/teamId"]);
    expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/events", { ...body, layer: "team", teamId: Bun.randomUUIDv7() }))).toEqual(["/teamId"]);
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/events", { ...body, layer: "team", teamId: foreignTeam }), "permission_denied");
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/events", { ...body, layer: "team", teamId: Bun.randomUUIDv7() }), "permission_denied");
    const archived = await createRoom(org.admin);
    await json(await call(org.admin, "POST", `/v1/calendar/rooms/${archived.id}/archive`), 200);
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/events", { ...body, roomId: archived.id }), "conflict");
  });

  test("team layer: members of the team or admins create it; others get 403; private ones stay with the attendees", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member", org.orgId);
    const lead = await person(target(), "member", org.orgId);
    const teamId = await team(org.owner, lead, [org.member]);
    const shared = await createEvent(lead, { layer: "team", teamId, title: "Release train", ...timed("2026-12-17T14:00:00") });
    expect(shared.teamId).toBe(teamId);
    await createEvent(org.admin, { layer: "team", teamId, ...timed("2026-12-17T15:00:00") });
    await expectErrorEnvelope(await call(outsider, "POST", "/v1/calendar/events", { title: "x", layer: "team", teamId, ...timed("2026-12-17T16:00:00") }), "permission_denied");
    const hidden = await createEvent(lead, { layer: "team", teamId, visibility: "private", title: "Comp review", ...timed("2026-12-17T16:00:00") });
    const window = "/v1/calendar/events?fromAt=2026-12-17T00:00:00.000Z&toAt=2026-12-18T00:00:00.000Z";
    const seen = await allPages<CalendarEvent>(target(), org.member.cookie, window);
    expect(seen.map((e) => e.id)).toContain(shared.id);
    expect(seen.map((e) => e.id)).not.toContain(hidden.id);
    expect(await json(await call(org.member, "GET", `/v1/calendar/events/${shared.id}`), 200)).toEqual(shared);
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/events/${hidden.id}`), "not_found");
    expect((await allPages<CalendarEvent>(target(), outsider.cookie, window)).map((e) => e.id)).not.toContain(shared.id);
    await expectErrorEnvelope(await call(outsider, "GET", `/v1/calendar/events/${shared.id}`), "not_found");
  });

  test("list: own and invited events in the window, ordered by start, paged, and the window is at most 93 days", async () => {
    const org = await orgWithRoles(target());
    const a = await createEvent(org.member, timed("2026-12-14T10:00:00"));
    const b = await createEvent(org.admin, { attendeeIds: [org.member.userId], ...timed("2026-12-14T08:00:00") });
    const c = await createEvent(org.member, allDay("2026-12-15"));
    await createEvent(org.member, timed("2026-12-20T08:00:00"));
    await createEvent(org.admin, timed("2026-12-14T11:00:00"));
    const path = "/v1/calendar/events?fromAt=2026-12-14T00:00:00.000Z&toAt=2026-12-16T00:00:00.000Z";
    const all = await allPages<CalendarEvent>(target(), org.member.cookie, path, 1);
    expect(all.map((e) => e.id)).toEqual([b.id, a.id, c.id]);
    const ok = "/v1/calendar/events?fromAt=2026-12-01T00:00:00.000Z&toAt=2027-03-04T00:00:00.000Z";
    await json(await call(org.member, "GET", ok), 200);
    for (const [query, field] of [
      ["fromAt=2026-12-01T00:00:00.000Z&toAt=2027-03-04T00:00:00.001Z", "toAt"],
      ["fromAt=2026-12-02T00:00:00.000Z&toAt=2026-12-01T00:00:00.000Z", "toAt"],
      ["fromAt=yesterday&toAt=2026-12-01T00:00:00.000Z", "fromAt"],
      ["toAt=2026-12-01T00:00:00.000Z", "fromAt"],
    ]) {
      expect(await fieldsOf(await call(org.member, "GET", `/v1/calendar/events?${query}`))).toEqual([field]);
    }
  });

  test("rooms: overlapping bookings are 409 room_booking_conflict and audited; touching slots are fine", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const first = await createEvent(org.member, { layer: "rooms", roomId: room.id, ...timed("2026-12-14T09:00:00", 60) });
    expect(first.roomId).toBe(room.id);
    await createEvent(org.admin, { roomId: room.id, ...timed("2026-12-14T10:00:00", 30) });
    await createEvent(org.admin, { roomId: room.id, ...timed("2026-12-14T08:00:00", 60) });
    const clash = await call(org.owner, "POST", "/v1/calendar/events", { title: "Clash", roomId: room.id, ...timed("2026-12-14T09:59:00", 2) });
    await expectErrorEnvelope(clash, "room_booking_conflict");
    // The same wall clock in another zone is another instant and does not clash.
    await createEvent(org.owner, { roomId: room.id, ...timed("2026-12-14T09:00:00", 60, "Asia/Tokyo") });
    expect(count(await auditActions(target(), org.orgId), CONFLICT)).toBe(1);
    const owned = await allPages<CalendarEvent>(target(), org.owner.cookie, "/v1/calendar/events?fromAt=2026-12-13T00:00:00.000Z&toAt=2026-12-15T00:00:00.000Z");
    expect(owned.map((e) => e.title)).not.toContain("Clash");
  });

  test("rooms: two simultaneous bookings of one slot give exactly one 201 and one 409", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const body = (title: string) => ({ title, roomId: room.id, ...timed("2026-12-15T13:00:00", 60) });
    const results = await Promise.all([
      call(org.member, "POST", "/v1/calendar/events", body("Design crit")),
      call(org.admin, "POST", "/v1/calendar/events", body("Vendor call")),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.status === 409);
    if (!loser) throw new Error("no 409");
    await expectErrorEnvelope(loser, "room_booking_conflict");
    expect(count(await auditActions(target(), org.orgId), CONFLICT)).toBe(1);
  });

  test("availability: conflicting slots come back as data with the booker only; excludeEventId skips one event", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const held = await createEvent(org.admin, { title: "Board prep", location: "Confidential", roomId: room.id, ...timed("2026-12-16T10:00:00", 60) });
    const ask = (extra: Record<string, unknown> = {}, who = org.member) =>
      call(who, "POST", "/v1/calendar/rooms/availability", { roomId: room.id, startLocal: "2026-12-16T10:30:00", timeZone: "Asia/Jakarta", durationMinutes: 60, ...extra });
    const res = await ask();
    const text = await res.clone().text();
    const body = await json<RoomAvailability>(res, 200);
    expect(Object.keys(body).sort()).toEqual(AVAILABILITY_KEYS);
    expect(body.roomId).toBe(room.id);
    expect(body.isAvailable).toBe(false);
    expect(body.conflicts).toHaveLength(1);
    expect(Object.keys(body.conflicts[0]).sort()).toEqual(CONFLICT_KEYS);
    expect(body.conflicts[0]).toMatchObject({ startAt: "2026-12-16T03:00:00.000Z", endAt: "2026-12-16T04:00:00.000Z", bookedById: org.admin.userId });
    for (const secret of ["Board prep", "Confidential", held.id]) expect(text).not.toContain(secret);
    // Only the organizer's own event is excluded; anyone else's excludeEventId is ignored, so it
    // cannot confirm which event holds the slot.
    expect((await json<RoomAvailability>(await ask({ excludeEventId: held.id }), 200)).isAvailable).toBe(false);
    const free = await json<RoomAvailability>(await ask({ excludeEventId: held.id }, org.admin), 200);
    expect(free).toEqual({ roomId: room.id, isAvailable: true, conflicts: [] });
    expect(await fieldsOf(await ask({ excludeEventId: "nope" }))).toEqual(["/excludeEventId"]);
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/rooms/availability", { roomId: Bun.randomUUIDv7(), startLocal: "2026-12-16T10:30:00", timeZone: "Asia/Jakarta", durationMinutes: 60 }), "not_found");
    expect(await fieldsOf(await call(org.member, "POST", "/v1/calendar/rooms/availability", { roomId: room.id, startLocal: "soon", timeZone: "Asia/Jakarta", durationMinutes: 0 }))).toEqual(["/durationMinutes", "/startLocal"]);
  });

  test("edit: only the organizer edits; moving onto its own old slot is fine, onto another booking is 409; a no-op writes no audit", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const mine = await createEvent(org.member, { roomId: room.id, attendeeIds: [org.admin.userId], ...timed("2026-12-18T09:00:00", 60) });
    await createEvent(org.owner, { roomId: room.id, ...timed("2026-12-18T11:00:00", 60) });
    const moved = await json<CalendarEvent>(await call(org.member, "PATCH", `/v1/calendar/events/${mine.id}`, { startLocal: "2026-12-18T09:30:00" }), 200);
    expect([moved.startAt, moved.endAt]).toEqual(["2026-12-18T02:30:00.000Z", "2026-12-18T03:30:00.000Z"]);
    await expectErrorEnvelope(await call(org.member, "PATCH", `/v1/calendar/events/${mine.id}`, { startLocal: "2026-12-18T10:30:00" }), "room_booking_conflict");
    expect(count(await auditActions(target(), org.orgId), CONFLICT)).toBe(1);
    expect(await json(await call(org.member, "GET", `/v1/calendar/events/${mine.id}`), 200)).toEqual(moved);
    await expectErrorEnvelope(await call(org.admin, "PATCH", `/v1/calendar/events/${mine.id}`, { title: "Mine now" }), "permission_denied");
    await expectErrorEnvelope(await call(org.owner, "PATCH", `/v1/calendar/events/${mine.id}`, { title: "Mine now" }), "not_found");
    expect(await fieldsOf(await call(org.member, "PATCH", `/v1/calendar/events/${mine.id}`, { title: null }))).toEqual(["/title"]);
    const updates = count(await auditActions(target(), org.orgId), "calendar.event_updated");
    expect(await json(await call(org.member, "PATCH", `/v1/calendar/events/${mine.id}`, { title: moved.title }), 200)).toEqual(moved);
    expect(count(await auditActions(target(), org.orgId), "calendar.event_updated")).toBe(updates);
    const cleared = await json<CalendarEvent>(await call(org.member, "PATCH", `/v1/calendar/events/${mine.id}`, { roomId: null, attendeeIds: [] }), 200);
    expect(cleared.roomId).toBeNull();
    expect(cleared.attendees.map((a) => a.userId)).toEqual([org.member.userId]);
    await createEvent(org.owner, { roomId: room.id, ...timed("2026-12-18T09:30:00", 60) });
  });

  test("cancel: the organizer cancels once, the room frees, edits are 409, and a repeat is a quiet 204", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const ev = await createEvent(org.member, { roomId: room.id, attendeeIds: [org.admin.userId], ...timed("2026-12-21T09:00:00", 60) });
    await expectErrorEnvelope(await call(org.admin, "DELETE", `/v1/calendar/events/${ev.id}`), "permission_denied");
    const res = await call(org.member, "DELETE", `/v1/calendar/events/${ev.id}`);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${ev.id}`)).status).toBe(204);
    expect(count(await auditActions(target(), org.orgId), "calendar.event_cancelled")).toBe(1);
    const after = await json<CalendarEvent>(await call(org.member, "GET", `/v1/calendar/events/${ev.id}`), 200);
    expect(after.cancelledAt).toMatch(ISO);
    await expectErrorEnvelope(await call(org.member, "PATCH", `/v1/calendar/events/${ev.id}`, { title: "Back on" }), "conflict");
    await createEvent(org.owner, { roomId: room.id, ...timed("2026-12-21T09:00:00", 60) });
    const listed = await allPages<CalendarEvent>(target(), org.member.cookie, "/v1/calendar/events?fromAt=2026-12-21T00:00:00.000Z&toAt=2026-12-22T00:00:00.000Z");
    expect(listed.map((e) => e.id)).not.toContain(ev.id);
  });

  test("tenancy: another org's event is 404 to read, edit and cancel, and never listed", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const ev = await createEvent(org.member, { title: unique("Private"), ...timed("2026-12-22T09:00:00") });
    for (const who of [other.owner, other.member]) {
      await expectErrorEnvelope(await call(who, "GET", `/v1/calendar/events/${ev.id}`), "not_found");
      await expectErrorEnvelope(await call(who, "PATCH", `/v1/calendar/events/${ev.id}`, { title: "x" }), "not_found");
      await expectErrorEnvelope(await call(who, "DELETE", `/v1/calendar/events/${ev.id}`), "not_found");
      const listed = await allPages<CalendarEvent>(target(), who.cookie, "/v1/calendar/events?fromAt=2026-12-22T00:00:00.000Z&toAt=2026-12-23T00:00:00.000Z");
      expect(listed).toEqual([]);
    }
  });
});
