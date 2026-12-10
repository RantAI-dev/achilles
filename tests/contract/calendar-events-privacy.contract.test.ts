// Contract for free/busy masking, the rooms timeline, profile availability and the guest guards
// (docs/calendar-meetings.md "Calendar"): teammates get only the five busy keys, everyone else gets
// hidden or unknown, guests never reach rooms or other people's calendars, and every guest attempt
// under /v1/calendar/rooms is audited before any input is read.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import {
  allDay, BLOCKED, BUSY_KEYS, calendarApi, type CalendarEvent, count, FREE_BUSY_KEYS, TIMELINE_KEYS, type TimelineEntry, timed,
  utcDate, utcWallClock,
} from "./calendar-events-fixtures.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, auditRows, json, orgWithRoles, person } from "./org-fixtures.ts";

setDefaultTimeout(30_000);

const DEC = { fromAt: "2026-12-01T00:00:00.000Z", toAt: "2027-01-01T00:00:00.000Z" };

describeContract("calendar.events", (target) => {
  const { call, raw, createEvent, createRoom, freeBusy, availability, team, setTimeZone } = calendarApi(target);

  test("free/busy: a teammate gets exactly the five busy keys and nothing about the event", async () => {
    const org = await orgWithRoles(target());
    const teammate = await person(target(), "member", org.orgId);
    await team(org.owner, org.member, [teammate]);
    const room = await createRoom(org.admin);
    const secret = await createEvent(org.member, {
      title: "Acquisition of Northwind",
      description: "Term sheet walkthrough",
      location: "Lawyer office",
      roomId: room.id,
      attendeeIds: [org.admin.userId],
      ...timed("2026-12-14T09:00:00", 90),
    });
    await createEvent(org.member, { title: "Lunch", showAs: "free", ...timed("2026-12-14T12:00:00", 60) });
    await createEvent(org.member, { title: "Maybe gym", showAs: "tentative", ...timed("2026-12-14T17:00:00", 60) });
    const cancelled = await createEvent(org.member, { title: "Dropped", ...timed("2026-12-15T09:00:00", 60) });
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${cancelled.id}`)).status).toBe(204);

    const res = await call(teammate, "POST", "/v1/calendar/free-busy", { userIds: [org.member.userId], ...DEC });
    const text = await res.clone().text();
    const body = await json<{ data: { userId: string; visibility: string; busy: Record<string, string>[] }[] }>(res, 200);
    expectCamelCaseKeys(body);
    expect(body.data).toHaveLength(1);
    const entry = body.data[0];
    expect(Object.keys(entry).sort()).toEqual(FREE_BUSY_KEYS);
    expect(entry.visibility).toBe("busy");
    for (const row of entry.busy) expect(Object.keys(row).sort()).toEqual(BUSY_KEYS);
    expect(entry.busy.map((r) => [r.startAt, r.endAt, r.showAs, r.ownerId])).toEqual([
      ["2026-12-14T02:00:00.000Z", "2026-12-14T03:30:00.000Z", "busy", org.member.userId],
      ["2026-12-14T10:00:00.000Z", "2026-12-14T11:00:00.000Z", "tentative", org.member.userId],
    ]);
    expect(entry.busy[0].ownerDisplayName.length).toBeGreaterThan(0);
    for (const leak of ["Acquisition", "Term sheet", "Lawyer", "Lunch", "Maybe gym", "Dropped", secret.id, room.id, org.admin.userId]) {
      expect(text).not.toContain(leak);
    }
  });

  test("free/busy: attendees count, non-teammates and admins get hidden, unknown and other-org ids are hidden, order kept", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const teammate = await person(target(), "member", org.orgId);
    await team(org.owner, teammate, [org.member]);
    await createEvent(org.admin, { attendeeIds: [org.member.userId], ...timed("2026-12-16T09:00:00", 30) });
    const own = await freeBusy(org.member, [org.member.userId], DEC.fromAt, DEC.toAt);
    expect(own[0].visibility).toBe("busy");
    expect(own[0].busy.map((r) => r.startAt)).toEqual(["2026-12-16T02:00:00.000Z"]);
    const ids = [org.member.userId, Bun.randomUUIDv7(), other.member.userId, org.member.userId, org.admin.userId];
    const seen = await freeBusy(teammate, ids, DEC.fromAt, DEC.toAt);
    expect(seen.map((e) => [e.userId, e.visibility])).toEqual([
      [ids[0], "busy"], [ids[1], "hidden"], [ids[2], "hidden"], [ids[4], "hidden"],
    ]);
    for (const e of seen.slice(1)) expect(e.busy).toEqual([]);
    const byOwner = await freeBusy(org.owner, [org.member.userId], DEC.fromAt, DEC.toAt);
    expect(byOwner).toEqual([{ userId: org.member.userId, visibility: "hidden", busy: [] }]);
    // A deactivated teammate is hidden and unknown, though the team row stays.
    await target().fixtures.setMembership(org.orgId, org.member.userId, { deactivated: true });
    expect(await freeBusy(teammate, [org.member.userId], DEC.fromAt, DEC.toAt)).toEqual([{ userId: org.member.userId, visibility: "hidden", busy: [] }]);
    expect(await availability(teammate, org.member.userId)).toBe("unknown");
  });

  test("free/busy: all-day rows span midnight to midnight in the owner's zone, else the org default zone", async () => {
    const org = await orgWithRoles(target());
    const teammate = await person(target(), "member", org.orgId);
    await team(org.owner, org.member, [teammate]);
    await createEvent(org.member, { kind: "ooo", ...allDay("2026-12-24") });
    const rows = async () => (await freeBusy(teammate, [org.member.userId], DEC.fromAt, DEC.toAt))[0].busy.map((r) => [r.startAt, r.endAt, r.showAs]);
    expect(await rows()).toEqual([["2026-12-23T17:00:00.000Z", "2026-12-24T17:00:00.000Z", "ooo"]]);
    await json(await call(org.admin, "PATCH", "/v1/calendar/settings", { defaultTimeZone: "Asia/Tokyo" }), 200);
    expect(await rows()).toEqual([["2026-12-23T15:00:00.000Z", "2026-12-24T15:00:00.000Z", "ooo"]]);
    await setTimeZone(org.admin, org.member.userId, "Europe/London");
    expect(await rows()).toEqual([["2026-12-24T00:00:00.000Z", "2026-12-25T00:00:00.000Z", "ooo"]]);
  });

  test("free/busy: bad bodies are 400 on the field, and the window is at most 93 days", async () => {
    const org = await orgWithRoles(target());
    const fields = async (body: unknown) =>
      ((await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/free-busy", body), "invalid_request")).error.errors ?? []).map((e) => e.field).sort();
    expect(await fields({ userIds: [], ...DEC })).toEqual(["/userIds"]);
    expect(await fields({ userIds: Array.from({ length: 51 }, () => Bun.randomUUIDv7()), ...DEC })).toEqual(["/userIds"]);
    expect(await fields({ userIds: [org.member.userId, "nope"], ...DEC })).toEqual(["/userIds/1"]);
    expect(await fields({ userIds: [org.member.userId], fromAt: "2026-12-01T00:00:00.000Z", toAt: "2027-03-04T00:00:00.001Z" })).toEqual(["/toAt"]);
    expect(await fields({ userIds: [org.member.userId], fromAt: "2026-12-01", toAt: "2026-12-02T00:00:00.000Z" })).toEqual(["/fromAt"]);
    await freeBusy(org.member, [org.member.userId], "2026-12-01T00:00:00.000Z", "2027-03-04T00:00:00.000Z");
    await expectErrorEnvelope(await raw(org.member, "POST", "/v1/calendar/free-busy", "{"), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/free-busy", { userIds: [org.member.userId], ...DEC, extra: 1 }), "invalid_request");
  });

  test("timeline: everyone internal sees room, time and booker; title and event id only with full access", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const personal = await createEvent(org.member, { title: "Salary talk", roomId: room.id, attendeeIds: [org.admin.userId], ...timed("2026-12-14T09:00:00", 60) });
    const shared = await createEvent(org.admin, { title: "All hands", layer: "rooms", roomId: room.id, ...timed("2026-12-14T11:00:00", 60) });
    const path = `/v1/calendar/rooms/timeline?fromAt=2026-12-14T00:00:00.000Z&toAt=2026-12-15T00:00:00.000Z&roomId=${room.id}`;
    const res = await call(org.owner, "GET", path);
    const text = await res.clone().text();
    const page = await json<{ data: TimelineEntry[]; nextCursor: string | null }>(res, 200);
    expect(page.nextCursor).toBeNull();
    for (const row of page.data) expect(Object.keys(row).sort()).toEqual(TIMELINE_KEYS);
    expect(page.data).toEqual([
      { roomId: room.id, startAt: "2026-12-14T02:00:00.000Z", endAt: "2026-12-14T03:00:00.000Z", bookedById: org.member.userId, bookedByDisplayName: expect.any(String), eventId: null, title: null },
      { roomId: room.id, startAt: "2026-12-14T04:00:00.000Z", endAt: "2026-12-14T05:00:00.000Z", bookedById: org.admin.userId, bookedByDisplayName: expect.any(String), eventId: shared.id, title: "All hands" },
    ]);
    expect(text).not.toContain("Salary");
    expect(text).not.toContain(personal.id);
    // Paging never hands a masked event id back inside the cursor.
    const first = await json<{ data: TimelineEntry[]; nextCursor: string | null }>(await call(org.owner, "GET", `${path}&limit=1`), 200);
    expect(first.nextCursor).not.toBeNull();
    const cursor = first.nextCursor ?? "";
    expect(cursor).not.toContain(personal.id);
    expect(Buffer.from(cursor.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("latin1")).not.toContain(personal.id);
    expect(Buffer.from(cursor, "base64").toString("hex")).not.toContain(personal.id.replaceAll("-", ""));
    const asAttendee = await allPages<TimelineEntry>(target(), org.admin.cookie, path, 1);
    expect(asAttendee.map((r) => r.title)).toEqual(["Salary talk", "All hands"]);
    expect(await json(await call(org.owner, "GET", `/v1/calendar/events/${shared.id}`), 200)).toEqual(shared);
    await expectErrorEnvelope(await call(org.owner, "GET", `/v1/calendar/events/${personal.id}`), "not_found");
    const listed = await allPages<CalendarEvent>(target(), org.owner.cookie, "/v1/calendar/events?fromAt=2026-12-14T00:00:00.000Z&toAt=2026-12-15T00:00:00.000Z");
    expect(listed).toEqual([]);
    const other = await orgWithRoles(target());
    expect((await json<{ data: TimelineEntry[] }>(await call(other.owner, "GET", path), 200)).data).toEqual([]);
  });

  test("availability: a teammate sees ooo, busy or available now; free events do not count; others get unknown", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const viewer = await person(target(), "member", org.orgId);
    const [busy, away, idle, freeOnly, maybe] = await Promise.all([1, 2, 3, 4, 5].map(() => person(target(), "member", org.orgId)));
    await team(org.owner, viewer, [busy, away, idle, freeOnly, maybe]);
    await createEvent(busy, timed(utcWallClock(-30), 120, "UTC"));
    await setTimeZone(org.admin, away.userId, "UTC");
    await createEvent(away, { kind: "ooo", ...allDay(utcDate(-1), utcDate(1)) });
    await createEvent(freeOnly, { showAs: "free", ...timed(utcWallClock(-30), 120, "UTC") });
    await createEvent(maybe, { showAs: "tentative", ...timed(utcWallClock(-30), 120, "UTC") });
    expect(await availability(viewer, busy.userId)).toBe("busy");
    expect(await availability(viewer, away.userId)).toBe("ooo");
    expect(await availability(viewer, idle.userId)).toBe("available");
    expect(await availability(viewer, freeOnly.userId)).toBe("available");
    expect(await availability(viewer, maybe.userId)).toBe("busy");
    expect(await availability(busy, busy.userId)).toBe("busy");
    expect(await availability(org.owner, busy.userId)).toBe("unknown");
    expect(await availability(viewer, other.member.userId)).toBe("unknown");
    expect(await availability(viewer, Bun.randomUUIDv7())).toBe("unknown");
    const bad = await expectErrorEnvelope(await call(viewer, "GET", "/v1/calendar/availability/not-a-uuid"), "invalid_request");
    expect(bad.error.errors?.map((e) => e.field)).toEqual(["userId"]);
  });

  test("guests: their own solo personal events work; a room, the rooms layer, a team or other attendees do not", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const teamId = await team(org.owner, org.member);
    const mine = await createEvent(org.guest, timed("2026-12-14T09:00:00"));
    await createEvent(org.guest, { attendeeIds: [org.guest.userId], ...timed("2026-12-14T11:00:00") });
    const blockedBefore = count(await auditActions(target(), org.orgId), BLOCKED);
    const rowsBefore = (await auditRows(target(), org.orgId)).length;
    const roomAttempts: [string, string, unknown][] = [
      ["POST", "/v1/calendar/events", { title: "Partner sync", roomId: room.id, ...timed("2026-12-15T09:00:00") }],
      ["POST", "/v1/calendar/events", { title: "Partner sync", roomId: Bun.randomUUIDv7(), ...timed("2026-12-15T09:00:00") }],
      ["POST", "/v1/calendar/events", { title: "Partner sync", roomId: "not-a-uuid", ...timed("2026-12-15T09:00:00") }],
      ["POST", "/v1/calendar/events", { title: "", layer: "rooms", ...timed("2026-12-15T09:00:00") }],
      ["PATCH", `/v1/calendar/events/${mine.id}`, { roomId: room.id }],
      ["PATCH", `/v1/calendar/events/${mine.id}`, { layer: "rooms" }],
      // The guest check runs before the path id is read.
      ["PATCH", "/v1/calendar/events/%FF", { roomId: room.id }],
      // Checked on the raw body, before a missing or bad field is reported.
      ["POST", "/v1/calendar/events", { roomId: room.id }],
      ["POST", "/v1/calendar/events", { roomId: room.id, title: 7, unknownField: true }],
    ];
    for (const [method, path, body] of roomAttempts) {
      await expectErrorEnvelope(await call(org.guest, method, path, body), "permission_denied");
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED) - blockedBefore).toBe(roomAttempts.length);
    // Both doors name the room a valid event body books, as a meeting_room.
    const blocked = (await auditRows(target(), org.orgId)).slice(rowsBefore).filter((row) => row.action === BLOCKED);
    expect(blocked.map((row) => row.objectType)).toEqual(roomAttempts.map(() => "meeting_room"));
    expect(blocked[0].objectId).toBe(room.id);
    expect(blocked[4].objectId).toBe(room.id);
    await expectErrorEnvelope(await call(org.guest, "POST", "/v1/calendar/events", { title: "x", layer: "team", teamId, ...timed("2026-12-15T09:00:00") }), "permission_denied");
    await expectErrorEnvelope(await call(org.guest, "POST", "/v1/calendar/events", { title: "x", attendeeIds: [org.member.userId], ...timed("2026-12-15T09:00:00") }), "permission_denied");
    await expectErrorEnvelope(await call(org.guest, "PATCH", `/v1/calendar/events/${mine.id}`, { attendeeIds: [org.member.userId] }), "permission_denied");
    await expectErrorEnvelope(await call(org.guest, "POST", "/v1/calendar/events", { teamId: Bun.randomUUIDv7() }), "permission_denied");
    await expectErrorEnvelope(await call(org.guest, "POST", "/v1/calendar/events", { attendeeIds: [Bun.randomUUIDv7()] }), "permission_denied");
    expect((await json<CalendarEvent>(await call(org.guest, "PATCH", `/v1/calendar/events/${mine.id}`, { roomId: null }), 200)).roomId).toBeNull();
    expect(count(await auditActions(target(), org.orgId), BLOCKED) - blockedBefore).toBe(roomAttempts.length);
    expect((await json<CalendarEvent>(await call(org.guest, "GET", `/v1/calendar/events/${mine.id}`), 200)).roomId).toBeNull();
  });

  test("guests: an internal event they attend is theirs in full; everything else of others is invisible", async () => {
    const org = await orgWithRoles(target());
    const invited = await createEvent(org.member, { title: "Partner review", attendeeIds: [org.guest.userId], ...timed("2026-12-16T09:00:00") });
    const room = await createRoom(org.admin);
    const roomsLayer = await createEvent(org.admin, { title: "Town hall", layer: "rooms", roomId: room.id, ...timed("2026-12-16T11:00:00") });
    const listed = await allPages<CalendarEvent>(target(), org.guest.cookie, "/v1/calendar/events?fromAt=2026-12-16T00:00:00.000Z&toAt=2026-12-17T00:00:00.000Z");
    expect(listed.map((e) => e.id)).toEqual([invited.id]);
    await expectErrorEnvelope(await call(org.guest, "GET", `/v1/calendar/events/${roomsLayer.id}`), "not_found");
  });

  test("guests: free/busy and availability are 403 before any input is read, with no room audit; members get 400, 404 and 405", async () => {
    const org = await orgWithRoles(target());
    const before = count(await auditActions(target(), org.orgId), BLOCKED);
    const attempts: [string, string, string?][] = [
      ["POST", "/v1/calendar/free-busy", JSON.stringify({ userIds: [org.member.userId], ...DEC })],
      ["POST", "/v1/calendar/free-busy", "{"],
      ["POST", "/v1/calendar/free-busy", JSON.stringify({ userIds: "x".repeat(40_000) })],
      ["GET", "/v1/calendar/free-busy"],
      ["POST", "/v1/calendar/free-busy/"],
      ["POST", "/v1/calendar/free-busy/x"],
      ["GET", `/v1/calendar/availability/${org.member.userId}`],
      ["GET", "/v1/calendar/availability/not-a-uuid"],
      ["GET", "/v1/calendar/availability/%FF"],
      ["GET", "/v1/calendar/availability/"],
      ["GET", `/v1/calendar/availability/${org.member.userId}/`],
      ["GET", `/v1/calendar/availability/${org.member.userId}/x`],
      ["POST", `/v1/calendar/availability/${org.member.userId}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = body === undefined ? await call(org.guest, method, path) : await raw(org.guest, method, path, body);
      await expectErrorEnvelope(res, "permission_denied");
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(before);
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/availability/%FF"), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/free-busy"), "method_not_allowed");
    await expectErrorEnvelope(await call(org.member, "POST", `/v1/calendar/availability/${org.member.userId}`), "method_not_allowed");
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/free-busy/"), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/availability/${org.member.userId}/x`), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/availability/"), "not_found");
  });

  test("guests: availability and timeline under rooms are 403 and audited once per attempt, routed or not; members keep 404 and 405", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const before = count(await auditActions(target(), org.orgId), BLOCKED);
    const valid = JSON.stringify({ roomId: room.id, startLocal: "2026-12-16T10:00:00", timeZone: "Asia/Jakarta", durationMinutes: 30 });
    const attempts: [string, string, string?][] = [
      ["POST", "/v1/calendar/rooms/availability", valid],
      ["POST", "/v1/calendar/rooms/availability", "{"],
      ["POST", "/v1/calendar/rooms/availability", JSON.stringify({ roomId: "x".repeat(40_000) })],
      ["GET", "/v1/calendar/rooms/availability"],
      ["POST", "/v1/calendar/rooms/availability/"],
      ["POST", "/v1/calendar/rooms/availability/x"],
      ["GET", "/v1/calendar/rooms/timeline?fromAt=2026-12-16T00:00:00.000Z&toAt=2026-12-17T00:00:00.000Z"],
      ["GET", "/v1/calendar/rooms/timeline?fromAt=bad&limit=-1&cursor=%%%"],
      ["POST", "/v1/calendar/rooms/timeline"],
      ["GET", "/v1/calendar/rooms/timeline/"],
      ["GET", "/v1/calendar/rooms/%FF/timeline"],
    ];
    for (const [method, path, body] of attempts) {
      const res = body === undefined ? await call(org.guest, method, path) : await raw(org.guest, method, path, body);
      await expectErrorEnvelope(res, "permission_denied");
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED) - before).toBe(attempts.length);
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/rooms/availability"), "method_not_allowed");
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/rooms/timeline"), "method_not_allowed");
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/rooms/availability/"), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/rooms/timeline/"), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/rooms/timeline?fromAt=bad&toAt=2026-12-17T00:00:00.000Z"), "invalid_request");
    expect(count(await auditActions(target(), org.orgId), BLOCKED) - before).toBe(attempts.length);
  });

  test("events routes: no route is 404 or 405 for everyone, and a non-UTF-8 id is 400 on eventId", async () => {
    const org = await orgWithRoles(target());
    const ev = await createEvent(org.member, timed("2026-12-14T09:00:00"));
    for (const who of [org.member, org.guest]) {
      await expectErrorEnvelope(await call(who, "PUT", "/v1/calendar/events"), "method_not_allowed");
      await expectErrorEnvelope(await call(who, "POST", `/v1/calendar/events/${ev.id}`), "method_not_allowed");
      await expectErrorEnvelope(await call(who, "GET", `/v1/calendar/events/${ev.id}/x`), "not_found");
      const bad = await expectErrorEnvelope(await call(who, "GET", "/v1/calendar/events/%FF"), "invalid_request");
      expect(bad.error.errors?.map((e) => e.field)).toEqual(["eventId"]);
    }
  });

  test("an unauthenticated caller gets 401 on every new calendar route", async () => {
    const id = Bun.randomUUIDv7();
    for (const [method, path] of [
      ["GET", "/v1/calendar/events?fromAt=2026-12-01T00:00:00.000Z&toAt=2026-12-02T00:00:00.000Z"],
      ["POST", "/v1/calendar/events"],
      ["GET", `/v1/calendar/events/${id}`],
      ["PATCH", `/v1/calendar/events/${id}`],
      ["DELETE", `/v1/calendar/events/${id}`],
      ["POST", "/v1/calendar/rooms/availability"],
      ["GET", "/v1/calendar/rooms/timeline"],
      ["POST", "/v1/calendar/free-busy"],
      ["GET", `/v1/calendar/availability/${id}`],
      ["GET", "/v1/calendar/availability/%FF/x"],
    ]) {
      await expectErrorEnvelope(await api(target(), method, path, method === "GET" ? {} : { body: {} }), "unauthenticated");
    }
  });
});
