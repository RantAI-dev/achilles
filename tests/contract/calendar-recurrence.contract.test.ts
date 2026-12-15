// Contract for recurring events (docs/calendar-meetings.md "Calendar"): the RRULE subset on create,
// window reads that expand series, the `this`/`following`/`all` edit and cancel scopes, room holds
// per occurrence with the existing 409 and audit row, series-aware room availability, free/busy on
// expanded occurrences, DST in a stored series, and the guest guards on every changed route.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import {
  BLOCKED, BUSY_KEYS, calendarApi, type CalendarEvent, CONFLICT, count, EVENT_KEYS, type RoomAvailability, timed,
} from "./calendar-events-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { allPages, auditActions, json, orgWithRoles, person } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

const JAN = { fromAt: "2027-01-01T00:00:00.000Z", toAt: "2027-03-01T00:00:00.000Z" };
/** Mondays 10:00 in Jakarta (UTC+7) from 2027-01-04: the instance keys of the weekly series below. */
const K = ["2027-01-04T03:00:00.000Z", "2027-01-11T03:00:00.000Z", "2027-01-18T03:00:00.000Z", "2027-01-25T03:00:00.000Z", "2027-02-01T03:00:00.000Z", "2027-02-08T03:00:00.000Z"];

/** A room availability body: the slot fields of an event body, without `isAllDay`, which that route does not take. */
function slotOf(body: Record<string, unknown>): Record<string, unknown> {
  const { isAllDay: _isAllDay, ...slot } = body;
  return slot;
}

function query(params: Record<string, string>): string {
  return `?${new URLSearchParams(params).toString()}`;
}

describeContract("calendar.recurrence", (target) => {
  const { call, createEvent, createRoom, freeBusy, team } = calendarApi(target);

  const weekly = (extra: Record<string, unknown> = {}) => ({ rrule: "FREQ=WEEKLY;COUNT=6", ...timed("2027-01-04T10:00:00"), ...extra });

  async function window(caller: { cookie: string }, range = JAN): Promise<CalendarEvent[]> {
    return allPages<CalendarEvent>(target(), caller.cookie, `/v1/calendar/events${query(range)}`);
  }

  async function fieldsOf(res: Response): Promise<string[]> {
    return ((await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? []).sort();
  }

  async function codesOf(res: Response): Promise<string[]> {
    return ((await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.code) ?? []).sort();
  }

  test("openapi.json documents the recurrence fields on the event and availability bodies", () => {
    const schemas = (openapi as { components: { schemas: Record<string, { properties?: Record<string, unknown> }> } }).components.schemas;
    expect(Object.keys(schemas.CreateEventRequest.properties ?? {})).toContain("rrule");
    expect(Object.keys(schemas.PatchEventRequest.properties ?? {})).toEqual(expect.arrayContaining(["rrule", "editScope", "instanceStart"]));
    expect(Object.keys(schemas.EventResponse.properties ?? {})).toEqual(expect.arrayContaining(["rrule", "seriesId", "recurrenceInstanceStart"]));
    expect(Object.keys(schemas.RoomAvailabilityRequestBody.properties ?? {})).toEqual(
      expect.arrayContaining(["rrule", "editScope", "instanceStart"]),
    );
  });

  test("create: a series stores its rule in canonical form, and a window read returns every occurrence with its instance key", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", ...timed("2027-01-04T10:00:00"), rrule: "COUNT=6;INTERVAL=1;FREQ=WEEKLY" });
    expect(Object.keys(master).sort()).toEqual(EVENT_KEYS);
    expect(master.rrule).toBe("FREQ=WEEKLY;COUNT=6");
    expect(master.seriesId).toBeNull();
    expect(master.recurrenceInstanceStart).toBeNull();
    expect(master.startAt).toBe(K[0]);

    const single = await createEvent(org.member, { title: "One-off", ...timed("2027-01-05T10:00:00") });
    expect(single.rrule).toBeNull();

    const listed = await window(org.member);
    const occurrences = listed.filter((e) => e.seriesId === master.id);
    expect(occurrences.map((e) => [e.id, e.startAt, e.recurrenceInstanceStart, e.rrule, e.title])).toEqual(
      K.map((k) => [master.id, k, k, "FREQ=WEEKLY;COUNT=6", "Platform standup"]),
    );
    expect(occurrences[2].startLocal).toBe("2027-01-18T10:00:00");
    for (const e of listed) expect(Object.keys(e).sort()).toEqual(EVENT_KEYS);

    // Paging one at a time gives the same list, with no gap and no repeat.
    const paged = await allPages<CalendarEvent>(target(), org.member.cookie, `/v1/calendar/events${query(JAN)}`, 1);
    expect(paged.map((e) => `${e.id}@${e.startAt}`)).toEqual(listed.map((e) => `${e.id}@${e.startAt}`));
    expect(new Set(paged.map((e) => `${e.id}@${e.startAt}`)).size).toBe(7);
  });

  test("create: rule errors are 400 on /rrule with the subset's codes, and nothing is written", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const bad = async (body: Record<string, unknown>) => call(org.member, "POST", "/v1/calendar/events", { title: "Bad rule", ...body });
    expect(await codesOf(await bad(weekly({ rrule: "FREQ=HOURLY;COUNT=2" })))).toEqual(["unsupported"]);
    expect(await codesOf(await bad(weekly({ rrule: "FREQ=WEEKLY;BYDAY=TU;COUNT=2" })))).toEqual(["start_not_in_rule"]);
    expect(await codesOf(await bad(weekly({ rrule: "FREQ=DAILY;COUNT=501" })))).toEqual(["out_of_range"]);
    expect(await codesOf(await bad(weekly({ rrule: "FREQ=WEEKLY", roomId: room.id })))).toEqual(["room_series_unbounded"]);
    expect(await fieldsOf(await bad(weekly({ rrule: "FREQ=WEEKLY;COUNT=60", roomId: room.id })))).toEqual(["/rrule"]);
    await expectErrorEnvelope(await bad(weekly({ rrule: 7 })), "invalid_request");
    expect(await window(org.member)).toEqual([]);
    expect(count(await auditActions(target(), org.orgId), "calendar.event_created")).toBe(0);
  });

  test("this: moving one occurrence returns the exception, the read shows it where it now sits, and cancelling one hides it", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", ...weekly() });

    const res = await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, {
      editScope: "this",
      instanceStart: K[1],
      startLocal: "2027-01-12T15:00:00",
      title: "Platform standup (moved)",
    });
    const exception = await json<CalendarEvent>(res, 200);
    expect(Object.keys(exception).sort()).toEqual(EVENT_KEYS);
    expect(exception.id).not.toBe(master.id);
    expect(exception.seriesId).toBe(master.id);
    expect(exception.recurrenceInstanceStart).toBe(K[1]);
    expect(exception.rrule).toBeNull();
    expect(exception.startAt).toBe("2027-01-12T08:00:00.000Z");

    expect((await call(org.member, "DELETE", `/v1/calendar/events/${master.id}${query({ editScope: "this", instanceStart: K[3] })}`)).status).toBe(204);
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${master.id}${query({ editScope: "this", instanceStart: K[3] })}`)).status).toBe(204);

    const listed = (await window(org.member)).filter((e) => e.seriesId === master.id);
    expect(listed.map((e) => [e.id, e.startAt, e.recurrenceInstanceStart])).toEqual([
      [master.id, K[0], K[0]],
      [exception.id, "2027-01-12T08:00:00.000Z", K[1]],
      [master.id, K[2], K[2]],
      [master.id, K[4], K[4]],
      [master.id, K[5], K[5]],
    ]);

    // The exception is addressable on its own, and a cancelled occurrence cannot be edited.
    const got = await json<CalendarEvent>(await call(org.member, "GET", `/v1/calendar/events/${exception.id}`), 200);
    expect(got.title).toBe("Platform standup (moved)");
    await expectErrorEnvelope(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[3], title: "x" }),
      "conflict",
    );
    const actions = await auditActions(target(), org.orgId);
    expect(count(actions, "calendar.event_updated")).toBe(1);
    expect(count(actions, "calendar.event_cancelled")).toBe(1);
  });

  test("scope addressing: each wrong combination is 400 on its field and writes nothing", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", ...weekly() });
    const single = await createEvent(org.member, { title: "One-off", ...timed("2027-01-05T10:00:00") });
    const exception = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], title: "Moved" }),
      200,
    );
    const patch = (id: string, body: Record<string, unknown>) => call(org.member, "PATCH", `/v1/calendar/events/${id}`, body);

    expect(await fieldsOf(await patch(single.id, { editScope: "all", title: "x" }))).toEqual(["/editScope"]);
    expect(await fieldsOf(await patch(single.id, { instanceStart: K[0], title: "x" }))).toEqual(["/instanceStart"]);
    expect(await fieldsOf(await patch(master.id, { title: "x" }))).toEqual(["/editScope"]);
    expect(await fieldsOf(await patch(master.id, { editScope: "this", title: "x" }))).toEqual(["/instanceStart"]);
    expect(await fieldsOf(await patch(master.id, { editScope: "all", instanceStart: K[0], title: "x" }))).toEqual(["/instanceStart"]);
    expect(await fieldsOf(await patch(master.id, { editScope: "sometimes", instanceStart: K[0], title: "x" }))).toEqual(["/editScope"]);
    expect(await fieldsOf(await patch(master.id, { editScope: "this", instanceStart: "2027-01-05T03:00:00.000Z", title: "x" }))).toEqual(["/instanceStart"]);
    expect(await codesOf(await patch(master.id, { editScope: "this", instanceStart: "2027-01-05T03:00:00.000Z", title: "x" }))).toEqual(["not_an_occurrence"]);
    expect(await fieldsOf(await patch(master.id, { editScope: "this", instanceStart: K[2], rrule: "FREQ=DAILY;COUNT=2" }))).toEqual(["/rrule"]);
    expect(await fieldsOf(await patch(exception.id, { editScope: "following", title: "x" }))).toEqual(["/editScope"]);
    expect(await fieldsOf(await patch(exception.id, { rrule: "FREQ=DAILY;COUNT=2" }))).toEqual(["/rrule"]);
    await expectErrorEnvelope(await call(org.member, "DELETE", `/v1/calendar/events/${master.id}`), "invalid_request");
    await expectErrorEnvelope(await call(org.member, "DELETE", `/v1/calendar/events/${master.id}${query({ editScope: "this" })}`), "invalid_request");

    // Someone who cannot see the series gets 404, as for a single event.
    await expectErrorEnvelope(
      await call(org.admin, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "all", title: "x" }),
      "not_found",
    );
    const actions = await auditActions(target(), org.orgId);
    expect(count(actions, "calendar.event_updated")).toBe(1);
    expect(count(actions, "calendar.event_cancelled")).toBe(0);
  });

  test("following: the series splits at the occurrence, the old rule is capped, and the new series takes the patch", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", ...weekly() });
    const res = await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, {
      editScope: "following",
      instanceStart: K[3],
      title: "Platform sync",
      startLocal: "2027-01-25T13:00:00",
    });
    const next = await json<CalendarEvent>(res, 200);
    expect(next.id).not.toBe(master.id);
    expect(next.seriesId).toBeNull();
    expect(next.rrule).toBe("FREQ=WEEKLY;COUNT=3");
    expect(next.startAt).toBe("2027-01-25T06:00:00.000Z");
    const old = await json<CalendarEvent>(await call(org.member, "GET", `/v1/calendar/events/${master.id}`), 200);
    expect(old.rrule).toBe("FREQ=WEEKLY;COUNT=3");

    // Cancelling this-and-following twice is idempotent: the second finds no occurrence left there.
    const tail = query({ editScope: "following", instanceStart: "2027-02-01T06:00:00.000Z" });
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${next.id}${tail}`)).status).toBe(204);
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${next.id}${tail}`)).status).toBe(204);

    const listed = await window(org.member);
    expect(listed.map((e) => [e.title, e.startAt])).toEqual([
      ["Platform standup", K[0]],
      ["Platform standup", K[1]],
      ["Platform standup", K[2]],
      ["Platform sync", "2027-01-25T06:00:00.000Z"],
    ]);
    const shortened = await json<CalendarEvent>(await call(org.member, "GET", `/v1/calendar/events/${next.id}`), 200);
    expect(shortened.rrule).toBe("FREQ=WEEKLY;COUNT=1");

    // An unbounded series split keeps no COUNT: the old one gets UNTIL at the occurrence before.
    const open = await createEvent(org.member, { title: "Office hours", ...timed("2027-01-06T16:00:00"), rrule: "FREQ=WEEKLY" });
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${open.id}`, { editScope: "following", instanceStart: "2027-01-20T09:00:00.000Z", location: "Room 4" }), 200);
    const capped = await json<CalendarEvent>(await call(org.member, "GET", `/v1/calendar/events/${open.id}`), 200);
    expect(capped.rrule).toBe("FREQ=WEEKLY;UNTIL=20270113T090000Z");
  });

  test("all and cancel all: exceptions are cleared, the master changes, and cancelling all hides every occurrence", async () => {
    const org = await orgWithRoles(target());
    const master = await createEvent(org.member, { title: "Platform standup", ...weekly() });
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], title: "Moved" }), 200);
    const updated = await json<CalendarEvent>(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "all", title: "Platform weekly", rrule: "FREQ=WEEKLY;COUNT=4" }),
      200,
    );
    expect(updated.id).toBe(master.id);
    expect(updated.rrule).toBe("FREQ=WEEKLY;COUNT=4");
    expect((await window(org.member)).map((e) => [e.id, e.title, e.startAt])).toEqual(K.slice(0, 4).map((k) => [master.id, "Platform weekly", k]));

    expect((await call(org.member, "DELETE", `/v1/calendar/events/${master.id}${query({ editScope: "all" })}`)).status).toBe(204);
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${master.id}${query({ editScope: "all" })}`)).status).toBe(204);
    expect(await window(org.member)).toEqual([]);
    expect(count(await auditActions(target(), org.orgId), "calendar.event_cancelled")).toBe(1);
  });

  test("rooms: a series clashing with one booking is 409 with one audit row; availability lists each clashing occurrence and ignores the series' own holds", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const blocker = await createEvent(org.admin, { title: "Board meeting", roomId: room.id, ...timed("2027-01-18T10:30:00", 30) });

    const refused = await call(org.member, "POST", "/v1/calendar/events", { title: "Platform standup", roomId: room.id, ...weekly() });
    const body = await expectErrorEnvelope(refused, "room_booking_conflict");
    expect(Object.keys(body.error).sort()).toEqual(["code", "message", "requestId"]);
    expect(count(await auditActions(target(), org.orgId), CONFLICT)).toBe(1);
    expect((await window(org.member)).filter((e) => e.organizerId === org.member.userId)).toEqual([]);

    const avail = await json<RoomAvailability>(
      await call(org.member, "POST", "/v1/calendar/rooms/availability", { roomId: room.id, ...slotOf(weekly()) }),
      200,
    );
    expect(avail.isAvailable).toBe(false);
    expect(avail.conflicts.map((c) => [c.startAt, c.endAt, c.bookedById])).toEqual([["2027-01-18T03:30:00.000Z", "2027-01-18T04:00:00.000Z", org.admin.userId]]);

    expect((await call(org.admin, "DELETE", `/v1/calendar/events/${blocker.id}`)).status).toBe(204);
    const master = await createEvent(org.member, { title: "Platform standup", roomId: room.id, ...weekly() });
    const own = await json<RoomAvailability>(
      await call(org.member, "POST", "/v1/calendar/rooms/availability", {
        roomId: room.id,
        ...slotOf(weekly({ startLocal: "2027-01-04T10:30:00" })),
        excludeEventId: master.id,
        editScope: "all",
      }),
      200,
    );
    expect(own).toEqual({ roomId: room.id, isAvailable: true, conflicts: [] });
    const others = await json<RoomAvailability>(
      await call(org.admin, "POST", "/v1/calendar/rooms/availability", { roomId: room.id, ...slotOf(timed("2027-01-25T10:00:00", 30)), excludeEventId: master.id }),
      200,
    );
    expect(others.isAvailable).toBe(false);

    // Moving one occurrence into a slot another booking holds is 409 and changes nothing.
    await createEvent(org.admin, { title: "Board meeting", roomId: room.id, ...timed("2027-01-12T10:00:00", 60) });
    await expectErrorEnvelope(
      await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[1], startLocal: "2027-01-12T10:00:00" }),
      "room_booking_conflict",
    );
    expect(count(await auditActions(target(), org.orgId), CONFLICT)).toBe(2);
    expect((await window(org.member)).filter((e) => e.seriesId === master.id).map((e) => e.startAt)).toEqual(K);
  });

  test("rooms: availability without rrule uses the stored rule for following and all checks, limited to the remaining tail", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const master = await createEvent(org.member, { title: "Platform standup", ...weekly() });
    // One blocker before the tail (Jan 11), one inside it (Jan 25) and one past the series end (Feb 15).
    await createEvent(org.admin, { title: "Team review", roomId: room.id, ...timed("2027-01-11T10:30:00", 30) });
    await createEvent(org.admin, { title: "Board meeting", roomId: room.id, ...timed("2027-01-25T10:30:00", 30) });
    await createEvent(org.admin, { title: "Later meeting", roomId: room.id, ...timed("2027-02-15T10:30:00", 30) });

    const following = await json<RoomAvailability>(
      await call(org.member, "POST", "/v1/calendar/rooms/availability", {
        roomId: room.id,
        ...slotOf(timed("2027-01-18T10:00:00")),
        excludeEventId: master.id,
        editScope: "following",
        instanceStart: K[2],
      }),
      200,
    );
    expect(following.isAvailable).toBe(false);
    expect(following.conflicts.map((c) => [c.startAt, c.bookedById])).toEqual([["2027-01-25T03:30:00.000Z", org.admin.userId]]);

    const all = await json<RoomAvailability>(
      await call(org.member, "POST", "/v1/calendar/rooms/availability", {
        roomId: room.id,
        ...slotOf(timed("2027-01-04T10:00:00")),
        excludeEventId: master.id,
        editScope: "all",
      }),
      200,
    );
    expect(all.conflicts.map((c) => c.startAt)).toEqual(["2027-01-11T03:30:00.000Z", "2027-01-25T03:30:00.000Z"]);
  });

  test("rooms: availability without rrule adds no tail dates for a caller who does not organize the series", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const master = await createEvent(org.member, { title: "Platform standup", ...weekly() });
    await createEvent(org.admin, { title: "Board meeting", roomId: room.id, ...timed("2027-01-25T10:30:00", 30) });
    // A free Monday slot, so only a tail of the series could clash, on Jan 25.
    const body = { roomId: room.id, ...slotOf(timed("2027-01-18T15:00:00", 30)), excludeEventId: master.id, editScope: "all" };

    for (const scoped of [body, { ...body, editScope: "following", instanceStart: K[2] }]) {
      const asOther = await json<RoomAvailability>(await call(org.admin, "POST", "/v1/calendar/rooms/availability", scoped), 200);
      expect(asOther).toEqual({ roomId: room.id, isAvailable: true, conflicts: [] });
    }
    // The organizer's check of the same body lists the Jan 25 clash, so the empty result above comes from the organizer rule.
    const asOrganizer = await json<RoomAvailability>(await call(org.member, "POST", "/v1/calendar/rooms/availability", body), 200);
    expect(asOrganizer.conflicts.map((c) => c.startAt)).toEqual(["2027-01-25T03:30:00.000Z"]);
  });

  test("rooms: availability without rrule adds no tail dates for a series of another org", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    await createEvent(org.admin, { title: "Board meeting", roomId: room.id, ...timed("2027-01-25T10:30:00", 30) });
    const foreign = await createEvent(other.member, { title: "Platform standup", ...weekly() });
    const own = await createEvent(org.member, { title: "Platform standup", ...weekly() });
    const body = { roomId: room.id, ...slotOf(timed("2027-01-18T15:00:00", 30)), editScope: "all" };

    const asForeign = await json<RoomAvailability>(
      await call(org.member, "POST", "/v1/calendar/rooms/availability", { ...body, excludeEventId: foreign.id }),
      200,
    );
    expect(asForeign).toEqual({ roomId: room.id, isAvailable: true, conflicts: [] });
    // The same body with the caller's own series lists the Jan 25 clash.
    const asOwn = await json<RoomAvailability>(
      await call(org.member, "POST", "/v1/calendar/rooms/availability", { ...body, excludeEventId: own.id }),
      200,
    );
    expect(asOwn.conflicts.map((c) => c.startAt)).toEqual(["2027-01-25T03:30:00.000Z"]);
  });

  test("free/busy: a teammate sees expanded occurrences as busy rows, without cancelled or free ones", async () => {
    const org = await orgWithRoles(target());
    const teammate = await person(target(), "member", org.orgId);
    await team(org.owner, org.member, [teammate]);
    const master = await createEvent(org.member, { title: "Acquisition review", ...timed("2027-01-04T10:00:00"), rrule: "FREQ=WEEKLY;COUNT=4" });
    expect((await call(org.member, "DELETE", `/v1/calendar/events/${master.id}${query({ editScope: "this", instanceStart: K[1] })}`)).status).toBe(204);
    await json(await call(org.member, "PATCH", `/v1/calendar/events/${master.id}`, { editScope: "this", instanceStart: K[2], showAs: "free" }), 200);

    const [entry] = await freeBusy(teammate, [org.member.userId], JAN.fromAt, JAN.toAt);
    expect(entry.visibility).toBe("busy");
    for (const row of entry.busy) expect(Object.keys(row).sort()).toEqual(BUSY_KEYS);
    expect(entry.busy.map((r) => [r.startAt, r.showAs])).toEqual([
      [K[0], "busy"],
      [K[3], "busy"],
    ]);
    expect(JSON.stringify(entry)).not.toContain("Acquisition");

    const outsider = await person(target(), "member", org.orgId);
    const [hidden] = await freeBusy(outsider, [org.member.userId], JAN.fromAt, JAN.toAt);
    expect(hidden).toEqual({ userId: org.member.userId, visibility: "hidden", busy: [] });
  });

  test("DST: a stored daily series keeps its wall clock through the New York gap and overlap", async () => {
    const org = await orgWithRoles(target());
    const ny = (startLocal: string) => ({ ...timed(startLocal, 60, "America/New_York"), rrule: "FREQ=DAILY;COUNT=3" });
    await createEvent(org.member, { title: "Spring", ...ny("2027-03-13T02:30:00") });
    await createEvent(org.member, { title: "Fall", ...ny("2027-11-06T01:30:00") });
    const spring = await window(org.member, { fromAt: "2027-03-01T00:00:00.000Z", toAt: "2027-04-01T00:00:00.000Z" });
    expect(spring.map((e) => [e.startAt, e.endAt])).toEqual([
      ["2027-03-13T07:30:00.000Z", "2027-03-13T08:30:00.000Z"],
      ["2027-03-14T07:30:00.000Z", "2027-03-14T08:30:00.000Z"],
      ["2027-03-15T06:30:00.000Z", "2027-03-15T07:30:00.000Z"],
    ]);
    const fall = await window(org.member, { fromAt: "2027-11-01T00:00:00.000Z", toAt: "2027-12-01T00:00:00.000Z" });
    expect(fall.map((e) => [e.startAt, e.endAt])).toEqual([
      ["2027-11-06T05:30:00.000Z", "2027-11-06T06:30:00.000Z"],
      ["2027-11-07T05:30:00.000Z", "2027-11-07T06:30:00.000Z"],
      ["2027-11-08T06:30:00.000Z", "2027-11-08T07:30:00.000Z"],
    ]);
  });

  test("window reads still refuse more than 93 days for series", async () => {
    const org = await orgWithRoles(target());
    await createEvent(org.member, { title: "Platform standup", ...weekly() });
    await expectErrorEnvelope(
      await call(org.member, "GET", `/v1/calendar/events${query({ fromAt: "2027-01-01T00:00:00.000Z", toAt: "2027-04-04T00:00:00.001Z" })}`),
      "invalid_request",
    );
  });

  test("guests: a personal series is allowed, a room series or room availability is 403 with one blocked row, an edit that adds a room is 403", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const own = await createEvent(org.guest, { title: "Client check-in", ...weekly() });
    expect(own.rrule).toBe("FREQ=WEEKLY;COUNT=6");

    await expectErrorEnvelope(await call(org.guest, "POST", "/v1/calendar/events", { title: "x", roomId: room.id, ...weekly() }), "permission_denied");
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(1);
    await expectErrorEnvelope(
      await call(org.guest, "PATCH", `/v1/calendar/events/${own.id}`, { editScope: "following", instanceStart: K[2], roomId: room.id }),
      "permission_denied",
    );
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(2);
    await expectErrorEnvelope(
      await call(org.guest, "POST", "/v1/calendar/rooms/availability", { roomId: room.id, ...slotOf(weekly()), editScope: "all", excludeEventId: own.id }),
      "permission_denied",
    );
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(3);
    // The guard runs before the body is read: a malformed scope still gets 403, not 400.
    await expectErrorEnvelope(
      await call(org.guest, "PATCH", `/v1/calendar/events/${own.id}`, { editScope: 7, layer: "rooms" }),
      "permission_denied",
    );
    expect((await call(org.guest, "DELETE", `/v1/calendar/events/${own.id}${query({ editScope: "this", instanceStart: K[1] })}`)).status).toBe(204);
    expect((await window(org.guest)).map((e) => e.startAt)).toEqual([K[0], K[2], K[3], K[4], K[5]]);
  });
});
