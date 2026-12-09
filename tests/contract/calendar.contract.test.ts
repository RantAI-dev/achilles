// Contract for calendar settings, holidays and meeting rooms (docs/calendar-meetings.md "Calendar"):
// owners and admins manage them, members read them, guests read settings and holidays but never reach
// a room, every guest attempt on a room is audited, and one org never reaches another org's rows.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, json, orgWithRoles, type Page, type Person } from "./org-fixtures.ts";

interface Settings {
  workingHours: { days: number[]; start: string; end: string };
  weekStartsOn: "monday" | "sunday";
  defaultTimeZone: string;
  updatedAt: string | null;
}

interface Holiday {
  id: string;
  occursOn: string;
  name: string;
  kind: "public" | "company";
  createdAt: string;
  updatedAt: string;
}

interface Room {
  id: string;
  name: string;
  floor: string;
  capacity: number;
  equipment: string[];
  color: string;
  isApprovalRequired: boolean;
  notes: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DEFAULTS = {
  workingHours: { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" },
  weekStartsOn: "monday",
  defaultTimeZone: "Asia/Jakarta",
  updatedAt: null,
};
const SETTINGS_KEYS = ["defaultTimeZone", "updatedAt", "weekStartsOn", "workingHours"];
const HOLIDAY_KEYS = ["createdAt", "id", "kind", "name", "occursOn", "updatedAt"];
const ROOM_KEYS = ["archivedAt", "capacity", "color", "coverMediaId", "createdAt", "equipment", "floor", "id", "isApprovalRequired", "mediaCount", "name", "notes", "updatedAt"];
const BLOCKED = "calendar.room_booking_blocked";

function unique(prefix: string): string {
  return `${prefix} ${Bun.randomUUIDv7().slice(-8)}`;
}

setDefaultTimeout(30_000);

describeContract("calendar.settings", (target) => {
  const call = (caller: Person, method: string, path: string, body?: unknown) => api(target(), method, path, { cookie: caller.cookie, body });
  const raw = (caller: Person, method: string, path: string, rawBody: string) => api(target(), method, path, { cookie: caller.cookie, rawBody });

  async function fieldsOf(res: Response): Promise<string[]> {
    return ((await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? []).sort();
  }

  async function createRoom(caller: Person, body: Record<string, unknown> = {}): Promise<Room> {
    return json<Room>(await call(caller, "POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 6, ...body }), 201);
  }

  async function createHoliday(caller: Person, occursOn: string, kind = "company"): Promise<Holiday> {
    return json<Holiday>(await call(caller, "POST", "/v1/calendar/holidays", { occursOn, name: unique("Holiday"), kind }), 201);
  }

  function count(actions: string[], action: string): number {
    return actions.filter((a) => a === action).length;
  }

  test("openapi.json documents every calendar path", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([
        "/v1/calendar/settings",
        "/v1/calendar/holidays",
        "/v1/calendar/holidays/{holidayId}",
        "/v1/calendar/rooms",
        "/v1/calendar/rooms/{roomId}",
        "/v1/calendar/rooms/{roomId}/archive",
        "/v1/calendar/rooms/{roomId}/unarchive",
      ]),
    );
  });

  // Settings

  test("settings: every role, guests included, reads the defaults before anyone saved", async () => {
    const org = await orgWithRoles(target());
    for (const who of [org.owner, org.admin, org.member, org.guest]) {
      const body = await json<Settings>(await call(who, "GET", "/v1/calendar/settings"), 200);
      expect(Object.keys(body).sort()).toEqual(SETTINGS_KEYS);
      expect(body).toEqual(DEFAULTS as Settings);
      expectCamelCaseKeys(body);
    }
  });

  test("settings: an admin patches one key, the others stay, everyone reads it, and it is audited", async () => {
    const org = await orgWithRoles(target());
    const first = await json<Settings>(await call(org.admin, "PATCH", "/v1/calendar/settings", { weekStartsOn: "sunday" }), 200);
    expect(first.weekStartsOn).toBe("sunday");
    expect(first.workingHours).toEqual(DEFAULTS.workingHours);
    expect(first.defaultTimeZone).toBe("Asia/Jakarta");
    expect(first.updatedAt).toMatch(ISO);

    const full = { workingHours: { days: [7, 1, 2, 3, 4], start: "08:30", end: "17:00" }, defaultTimeZone: "Asia/Makassar" };
    const second = await json<Settings>(await call(org.owner, "PATCH", "/v1/calendar/settings", full), 200);
    expect(second.workingHours).toEqual({ days: [1, 2, 3, 4, 7], start: "08:30", end: "17:00" });
    expect(second.defaultTimeZone).toBe("Asia/Makassar");
    expect(second.weekStartsOn).toBe("sunday");

    for (const who of [org.member, org.guest]) {
      expect(await json<Settings>(await call(who, "GET", "/v1/calendar/settings"), 200)).toEqual(second);
    }
    expect(count(await auditActions(target(), org.orgId), "calendar.settings_updated")).toBe(2);
  });

  test("settings: every bad field is reported together, and nothing is saved", async () => {
    const org = await orgWithRoles(target());
    const res = await call(org.admin, "PATCH", "/v1/calendar/settings", {
      workingHours: { days: [0, 8], start: "25:00", end: "18:00" },
      weekStartsOn: "friday",
      defaultTimeZone: "Mars/Olympus",
    });
    expect(await fieldsOf(res)).toEqual(["/defaultTimeZone", "/weekStartsOn", "/workingHours/days", "/workingHours/start"]);
    expect(await json<Settings>(await call(org.member, "GET", "/v1/calendar/settings"), 200)).toEqual(DEFAULTS as Settings);
  });

  test("settings: end before start, a zone off the allowlist, a null key and an unknown key are 400", async () => {
    const org = await orgWithRoles(target());
    expect(await fieldsOf(await call(org.admin, "PATCH", "/v1/calendar/settings", { workingHours: { days: [1], start: "18:00", end: "09:00" } }))).toEqual([
      "/workingHours/end",
    ]);
    for (const zone of ["America/Coyhaique", "asia/jakarta", "GMT+7", ""]) {
      expect(await fieldsOf(await call(org.admin, "PATCH", "/v1/calendar/settings", { defaultTimeZone: zone }))).toEqual(["/defaultTimeZone"]);
    }
    for (const body of [{ weekStartsOn: null }, { workingHours: null }, { defaultTimeZone: null }, { id: Bun.randomUUIDv7() }]) {
      await expectErrorEnvelope(await call(org.admin, "PATCH", "/v1/calendar/settings", body), "invalid_request");
    }
  });

  test("settings: a member or a guest cannot change them, and no room audit is written", async () => {
    const org = await orgWithRoles(target());
    for (const who of [org.member, org.guest]) {
      await expectErrorEnvelope(await call(who, "PATCH", "/v1/calendar/settings", { weekStartsOn: "sunday" }), "permission_denied");
    }
    const actions = await auditActions(target(), org.orgId);
    expect(count(actions, "calendar.settings_updated")).toBe(0);
    expect(count(actions, BLOCKED)).toBe(0);
  });

  // Holidays

  test("holidays: an admin creates one; exact shape, trimmed name, audited, everyone including a guest lists it", async () => {
    const org = await orgWithRoles(target());
    const created = await json<Holiday>(
      await call(org.admin, "POST", "/v1/calendar/holidays", { occursOn: "2027-08-17", name: "  Independence Day  ", kind: "public" }),
      201,
    );
    expect(Object.keys(created).sort()).toEqual(HOLIDAY_KEYS);
    expect(created.name).toBe("Independence Day");
    expect(created.occursOn).toBe("2027-08-17");
    expect(created.kind).toBe("public");
    expect(created.createdAt).toMatch(ISO);
    expectCamelCaseKeys(created);
    expect(await auditActions(target(), org.orgId)).toContain("calendar.holiday_created");
    for (const who of [org.owner, org.member, org.guest]) {
      const page = await json<Page<Holiday>>(await call(who, "GET", "/v1/calendar/holidays"), 200);
      expect(Object.keys(page).sort()).toEqual(["data", "nextCursor"]);
      expect(page.data).toEqual([created]);
      expect(page.nextCursor).toBeNull();
    }
  });

  test("holidays: listed by date then id, pages of one walk them in order, and fromOn/toOn are inclusive", async () => {
    const org = await orgWithRoles(target());
    const dates = ["2027-03-01", "2027-01-01", "2027-12-31", "2027-02-28"];
    for (const d of dates) await createHoliday(org.admin, d);
    const walked = await allPages<Holiday>(target(), org.member.cookie, "/v1/calendar/holidays", 1);
    expect(walked.map((h) => h.occursOn)).toEqual(["2027-01-01", "2027-02-28", "2027-03-01", "2027-12-31"]);
    const window = await allPages<Holiday>(target(), org.guest.cookie, "/v1/calendar/holidays?fromOn=2027-02-28&toOn=2027-03-01", 1);
    expect(window.map((h) => h.occursOn)).toEqual(["2027-02-28", "2027-03-01"]);
    const from = await json<Page<Holiday>>(await call(org.member, "GET", "/v1/calendar/holidays?fromOn=2027-03-01"), 200);
    expect(from.data.map((h) => h.occursOn)).toEqual(["2027-03-01", "2027-12-31"]);
  });

  test("holidays: bad query values are 400 on that parameter", async () => {
    const org = await orgWithRoles(target());
    const cases: [string, string[]][] = [
      ["fromOn=2027-02-30", ["fromOn"]],
      ["toOn=27-01-01", ["toOn"]],
      ["fromOn=2027-03-02&toOn=2027-03-01", ["toOn"]],
      ["limit=0", ["limit"]],
      ["cursor=not-a-cursor", ["cursor"]],
    ];
    for (const [query, fields] of cases) {
      expect(await fieldsOf(await call(org.member, "GET", `/v1/calendar/holidays?${query}`)), query).toEqual(fields);
    }
  });

  test("holidays: every bad body field together; one holiday per day is 409; an id in the body is 400", async () => {
    const org = await orgWithRoles(target());
    expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/holidays", { occursOn: "2027-13-01", name: "   ", kind: "bank" }))).toEqual([
      "/kind",
      "/name",
      "/occursOn",
    ]);
    expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/holidays", { occursOn: "2027-05-01", name: "x".repeat(121), kind: "public" }))).toEqual([
      "/name",
    ]);
    for (const occursOn of ["2026-12-25T10:00:00", "20261225", "+002026-01-01", "0000-01-01", "2027-02-29", "2027-5-01", ""]) {
      expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/holidays", { occursOn, name: "Day", kind: "public" })), occursOn).toEqual([
        "/occursOn",
      ]);
    }
    await createHoliday(org.admin, "2027-05-01");
    await expectErrorEnvelope(
      await call(org.owner, "POST", "/v1/calendar/holidays", { occursOn: "2027-05-01", name: "Labour Day", kind: "public" }),
      "conflict",
    );
    await expectErrorEnvelope(
      await call(org.owner, "POST", "/v1/calendar/holidays", { id: Bun.randomUUIDv7(), occursOn: "2027-05-02", name: "Chosen", kind: "public" }),
      "invalid_request",
    );
  });

  test("holidays: an admin patches and deletes; both audited; moving onto a taken day is 409", async () => {
    const org = await orgWithRoles(target());
    const a = await createHoliday(org.admin, "2027-06-01");
    await createHoliday(org.admin, "2027-06-02");
    const renamed = await json<Holiday>(await call(org.owner, "PATCH", `/v1/calendar/holidays/${a.id}`, { name: "Founders Day", kind: "public" }), 200);
    expect(renamed).toMatchObject({ id: a.id, occursOn: "2027-06-01", name: "Founders Day", kind: "public" });
    await expectErrorEnvelope(await call(org.owner, "PATCH", `/v1/calendar/holidays/${a.id}`, { occursOn: "2027-06-02" }), "conflict");
    await expectErrorEnvelope(await call(org.owner, "PATCH", `/v1/calendar/holidays/${a.id}`, { name: null }), "invalid_request");
    const updatesBefore = count(await auditActions(target(), org.orgId), "calendar.holiday_updated");
    expect(await json<Holiday>(await call(org.owner, "PATCH", `/v1/calendar/holidays/${a.id}`, { name: "Founders Day" }), 200)).toEqual(renamed);
    expect(count(await auditActions(target(), org.orgId), "calendar.holiday_updated")).toBe(updatesBefore);
    await expectErrorEnvelope(await call(org.owner, "PATCH", "/v1/calendar/holidays/not-a-uuid", { name: "x" }), "invalid_request");
    const del = await call(org.admin, "DELETE", `/v1/calendar/holidays/${a.id}`);
    expect(del.status).toBe(204);
    await expectErrorEnvelope(await call(org.admin, "DELETE", `/v1/calendar/holidays/${a.id}`), "not_found");
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("calendar.holiday_updated");
    expect(actions).toContain("calendar.holiday_deleted");
  });

  test("holidays: members and guests cannot write them", async () => {
    const org = await orgWithRoles(target());
    const h = await createHoliday(org.admin, "2027-07-01");
    for (const who of [org.member, org.guest]) {
      await expectErrorEnvelope(await call(who, "POST", "/v1/calendar/holidays", { occursOn: "2027-07-02", name: "Nope", kind: "company" }), "permission_denied");
      await expectErrorEnvelope(await call(who, "PATCH", `/v1/calendar/holidays/${h.id}`, { name: "Nope" }), "permission_denied");
      await expectErrorEnvelope(await call(who, "DELETE", `/v1/calendar/holidays/${h.id}`), "permission_denied");
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(0);
  });

  // Rooms

  test("rooms: an admin creates one with defaults; exact shape, trimmed values, audited", async () => {
    const org = await orgWithRoles(target());
    const room = await json<Room>(
      await call(org.admin, "POST", "/v1/calendar/rooms", { name: "  Room A · Boardroom  ", capacity: 12, equipment: [" 4K Display ", "Whiteboard"] }),
      201,
    );
    expect(Object.keys(room).sort()).toEqual(ROOM_KEYS);
    expect(room).toMatchObject({
      name: "Room A · Boardroom",
      floor: "",
      capacity: 12,
      equipment: ["4K Display", "Whiteboard"],
      color: "blue",
      isApprovalRequired: false,
      notes: "",
      archivedAt: null,
    });
    expect(room.createdAt).toMatch(ISO);
    expectCamelCaseKeys(room);
    const full = await createRoom(org.owner, { floor: "Floor 2", color: "emerald", isApprovalRequired: true, notes: "Ask facilities for the key." });
    expect(full).toMatchObject({ floor: "Floor 2", color: "emerald", isApprovalRequired: true, notes: "Ask facilities for the key." });
    expect(count(await auditActions(target(), org.orgId), "calendar.room_created")).toBe(2);
  });

  test("rooms: every bad field together; a duplicate active name ignoring case is 409; an id in the body is 400", async () => {
    const org = await orgWithRoles(target());
    const res = await call(org.admin, "POST", "/v1/calendar/rooms", {
      name: "",
      capacity: 0,
      equipment: ["Display", "display"],
      color: "red",
      floor: "f".repeat(81),
      notes: "n".repeat(501),
    });
    expect(await fieldsOf(res)).toEqual(["/capacity", "/color", "/equipment", "/floor", "/name", "/notes"]);
    const tooMany = Array.from({ length: 21 }, (_, i) => `Item ${i}`);
    expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 4, equipment: tooMany }))).toEqual([
      "/equipment",
    ]);
    expect(await fieldsOf(await call(org.admin, "POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 1001 }))).toEqual(["/capacity"]);
    await createRoom(org.admin, { name: "Focus Pod" });
    await expectErrorEnvelope(await call(org.owner, "POST", "/v1/calendar/rooms", { name: "focus pod", capacity: 2 }), "conflict");
    await expectErrorEnvelope(await call(org.owner, "POST", "/v1/calendar/rooms", { id: Bun.randomUUIDv7(), name: unique("Room"), capacity: 2 }), "invalid_request");
  });

  test("rooms: members list and read them; members cannot write them", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const listed = await allPages<Room>(target(), org.member.cookie, "/v1/calendar/rooms");
    expect(listed).toEqual([room]);
    expect(await json<Room>(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}`), 200)).toEqual(room);
    await expectErrorEnvelope(await call(org.member, "POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 2 }), "permission_denied");
    await expectErrorEnvelope(await call(org.member, "PATCH", `/v1/calendar/rooms/${room.id}`, { capacity: 3 }), "permission_denied");
    await expectErrorEnvelope(await call(org.member, "POST", `/v1/calendar/rooms/${room.id}/archive`), "permission_denied");
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(0);
  });

  test("rooms: pages of one walk every room in id order", async () => {
    const org = await orgWithRoles(target());
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await createRoom(org.admin)).id);
    const walked = await allPages<Room>(target(), org.member.cookie, "/v1/calendar/rooms", 1);
    expect(walked.map((r) => r.id)).toEqual([...ids].sort());
  });

  test("rooms: an admin patches one; null is 400; audited", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const patched = await json<Room>(await call(org.owner, "PATCH", `/v1/calendar/rooms/${room.id}`, { capacity: 10, equipment: ["Video Bar"], isApprovalRequired: true }), 200);
    expect(patched).toMatchObject({ id: room.id, name: room.name, capacity: 10, equipment: ["Video Bar"], isApprovalRequired: true });
    await expectErrorEnvelope(await call(org.owner, "PATCH", `/v1/calendar/rooms/${room.id}`, { name: null }), "invalid_request");
    await expectErrorEnvelope(await call(org.owner, "PATCH", `/v1/calendar/rooms/${room.id}`, { capacity: -1 }), "invalid_request");
    expect(await auditActions(target(), org.orgId)).toContain("calendar.room_updated");
  });

  test("rooms: archive hides a room from the default list, frees its name, blocks edits, and is idempotent", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin, { name: "Hybrid Lounge" });
    const archived = await json<Room>(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/archive`), 200);
    expect(archived.archivedAt).toMatch(ISO);
    const again = await json<Room>(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/archive`), 200);
    expect(again.archivedAt).toBe(archived.archivedAt);
    expect(count(await auditActions(target(), org.orgId), "calendar.room_archived")).toBe(1);

    expect(await allPages<Room>(target(), org.member.cookie, "/v1/calendar/rooms")).toEqual([]);
    expect((await allPages<Room>(target(), org.member.cookie, "/v1/calendar/rooms?includeArchived=true")).map((r) => r.id)).toEqual([room.id]);
    expect((await json<Room>(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}`), 200)).archivedAt).toBe(archived.archivedAt);
    await expectErrorEnvelope(await call(org.admin, "PATCH", `/v1/calendar/rooms/${room.id}`, { capacity: 9 }), "conflict");

    const replacement = await createRoom(org.admin, { name: "hybrid lounge" });
    await expectErrorEnvelope(await call(org.admin, "POST", `/v1/calendar/rooms/${room.id}/unarchive`), "conflict");
    await json(await call(org.admin, "POST", `/v1/calendar/rooms/${replacement.id}/archive`), 200);
    const restored = await json<Room>(await call(org.owner, "POST", `/v1/calendar/rooms/${room.id}/unarchive`), 200);
    expect(restored.archivedAt).toBeNull();
    await json(await call(org.owner, "POST", `/v1/calendar/rooms/${room.id}/unarchive`), 200);
    expect(count(await auditActions(target(), org.orgId), "calendar.room_unarchived")).toBe(1);
  });

  test("rooms: a body over 16 KiB is 413 and a non-UTF-8 room id is 400 on roomId for an admin", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    await expectErrorEnvelope(await call(org.admin, "POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 2, notes: "x".repeat(20_000) }), "payload_too_large");
    await expectErrorEnvelope(await call(org.admin, "PATCH", `/v1/calendar/rooms/${room.id}`, { notes: "x".repeat(20_000) }), "payload_too_large");
    expect(await fieldsOf(await call(org.admin, "GET", "/v1/calendar/rooms/%FF"))).toEqual(["roomId"]);
  });

  test("rooms: a bad includeArchived, limit or cursor is 400 on that parameter", async () => {
    const org = await orgWithRoles(target());
    for (const [query, field] of [
      ["includeArchived=yes", "includeArchived"],
      ["limit=-1", "limit"],
      ["cursor=%%%", "cursor"],
    ]) {
      expect(await fieldsOf(await call(org.member, "GET", `/v1/calendar/rooms?${query}`)), query).toEqual([field]);
    }
  });

  // Guest isolation

  test("guests: every rooms route is 403 before any lookup or parsing, and each attempt writes one blocked audit row", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const foreign = await createRoom(other.admin);
    const before = count(await auditActions(target(), org.orgId), BLOCKED);
    expect(before).toBe(0);
    const attempts: [string, string, unknown?][] = [
      ["GET", "/v1/calendar/rooms"],
      ["GET", "/v1/calendar/rooms?includeArchived=true"],
      ["GET", `/v1/calendar/rooms/${room.id}`],
      ["GET", `/v1/calendar/rooms/${foreign.id}`],
      ["GET", `/v1/calendar/rooms/${Bun.randomUUIDv7()}`],
      ["GET", "/v1/calendar/rooms/not-a-uuid"],
      ["GET", "/v1/calendar/rooms/00000000-0000-0000-0000-000000000000"],
      ["GET", "/v1/calendar/rooms?limit=bad&cursor=%%%"],
      ["POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 2 }],
      ["POST", "/v1/calendar/rooms", {}],
      ["POST", "/v1/calendar/rooms", "not an object"],
      ["PATCH", `/v1/calendar/rooms/${room.id}`, { unknownField: true }],
      ["POST", "/v1/calendar/rooms", { name: unique("Room"), capacity: 2, notes: "x".repeat(20_000) }],
      ["PATCH", `/v1/calendar/rooms/${room.id}`, { notes: "x".repeat(20_000) }],
      ["GET", "/v1/calendar/rooms/%FF"],
      ["POST", "/v1/calendar/rooms/%FF/archive"],
      ["PATCH", `/v1/calendar/rooms/${room.id}`, { capacity: 3 }],
      ["POST", `/v1/calendar/rooms/${room.id}/archive`],
      ["POST", `/v1/calendar/rooms/${room.id}/unarchive`],
    ];
    for (const [method, path, body] of attempts) {
      await expectErrorEnvelope(await call(org.guest, method, path, body), "permission_denied");
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(attempts.length);
    expect(count(await auditActions(target(), other.orgId), BLOCKED)).toBe(0);
    expect(await json<Room>(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}`), 200)).toEqual(room);
  });

  test("guests: a method or sub-path under rooms with no route is still 403 and audited; an admin keeps 404 and 405", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const attempts: [string, string, unknown?][] = [
      ["DELETE", `/v1/calendar/rooms/${room.id}`],
      ["PUT", "/v1/calendar/rooms", { name: unique("Room"), capacity: 2 }],
      ["DELETE", "/v1/calendar/rooms"],
      ["GET", `/v1/calendar/rooms/${room.id}/x`],
      ["GET", `/v1/calendar/rooms/${room.id}/archive`],
      ["POST", `/v1/calendar/rooms/${room.id}/archive/x`],
      ["GET", "/v1/calendar/rooms/%FF/x"],
      ["GET", "/v1/calendar/rooms/"],
      ["GET", `/v1/calendar/rooms/${room.id}/`],
      ["POST", `/v1/calendar/rooms/${room.id}/archive/`],
      ["POST", "/v1/calendar/rooms//archive"],
      ["GET", "/v1/calendar/rooms//"],
    ];
    for (const [method, path, body] of attempts) {
      await expectErrorEnvelope(await call(org.guest, method, path, body), "permission_denied");
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(attempts.length);

    await expectErrorEnvelope(await call(org.admin, "DELETE", `/v1/calendar/rooms/${room.id}`), "method_not_allowed");
    await expectErrorEnvelope(await call(org.admin, "PUT", "/v1/calendar/rooms", { name: unique("Room"), capacity: 2 }), "method_not_allowed");
    await expectErrorEnvelope(await call(org.admin, "GET", `/v1/calendar/rooms/${room.id}/archive`), "method_not_allowed");
    await expectErrorEnvelope(await call(org.admin, "GET", `/v1/calendar/rooms/${room.id}/x`), "not_found");
    await expectErrorEnvelope(await call(org.member, "POST", `/v1/calendar/rooms/${room.id}/archive/x`), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", "/v1/calendar/rooms/"), "not_found");
    await expectErrorEnvelope(await call(org.member, "GET", `/v1/calendar/rooms/${room.id}/`), "not_found");
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(attempts.length);
  });

  test("members and guests: settings and holiday writes are 403 before the path id or the body is read", async () => {
    const org = await orgWithRoles(target());
    const h = await createHoliday(org.admin, "2027-08-01");
    const big = "x".repeat(20_000);
    for (const who of [org.member, org.guest]) {
      for (const [method, path, body] of [
        ["PATCH", "/v1/calendar/settings", { defaultTimeZone: big }],
        ["PATCH", "/v1/calendar/settings", { unknownField: true }],
        ["POST", "/v1/calendar/holidays", { occursOn: "2027-08-02", name: big, kind: "company" }],
        ["POST", "/v1/calendar/holidays", { unknownField: true }],
        ["PATCH", `/v1/calendar/holidays/${h.id}`, { name: big }],
        ["PATCH", `/v1/calendar/holidays/${h.id}`, { unknownField: true }],
        ["PATCH", "/v1/calendar/holidays/%FF", { name: "Nope" }],
        ["DELETE", "/v1/calendar/holidays/%FF"],
        ["DELETE", "/v1/calendar/holidays/not-a-uuid"],
      ] as [string, string, unknown?][]) {
        const res = await call(who, method, path, body);
        await expectErrorEnvelope(res, "permission_denied");
      }
    }
    expect(count(await auditActions(target(), org.orgId), BLOCKED)).toBe(0);

    await expectErrorEnvelope(await call(org.admin, "PATCH", "/v1/calendar/settings", { defaultTimeZone: big }), "payload_too_large");
    await expectErrorEnvelope(await call(org.admin, "PATCH", `/v1/calendar/holidays/${h.id}`, { name: big }), "payload_too_large");
    expect(await fieldsOf(await call(org.admin, "DELETE", "/v1/calendar/holidays/%FF"))).toEqual(["holidayId"]);
    expect(await fieldsOf(await call(org.admin, "PATCH", "/v1/calendar/holidays/%FF", { name: "Fine" }))).toEqual(["holidayId"]);
  });

  test("members: room, settings and holiday writes are 403 before a path id or an oversized or malformed body is read", async () => {
    const org = await orgWithRoles(target());
    const room = await createRoom(org.admin);
    const h = await createHoliday(org.admin, "2027-08-03");
    const big = JSON.stringify({ name: unique("Room"), capacity: 2, notes: "x".repeat(20_000) });
    for (const [method, path] of [
      ["POST", "/v1/calendar/rooms"],
      ["PATCH", `/v1/calendar/rooms/${room.id}`],
      ["PATCH", "/v1/calendar/settings"],
      ["POST", "/v1/calendar/holidays"],
      ["PATCH", `/v1/calendar/holidays/${h.id}`],
    ]) {
      for (const text of [big, "{not json"]) {
        await expectErrorEnvelope(await raw(org.member, method, path, text), "permission_denied");
      }
    }
    for (const [method, path] of [
      ["PATCH", "/v1/calendar/rooms/%FF"],
      ["POST", "/v1/calendar/rooms/%FF/archive"],
      ["POST", "/v1/calendar/rooms/%FF/unarchive"],
    ]) {
      await expectErrorEnvelope(await call(org.member, method, path, { capacity: 3 }), "permission_denied");
    }
    await expectErrorEnvelope(await raw(org.admin, "POST", "/v1/calendar/rooms", "{not json"), "invalid_request");
    await expectErrorEnvelope(await raw(org.admin, "PATCH", `/v1/calendar/rooms/${room.id}`, big), "payload_too_large");
  });

  // Tenancy

  test("tenancy: another org's room or holiday is 404 for its owner and member, and lists stay apart", async () => {
    const a = await orgWithRoles(target());
    const b = await orgWithRoles(target());
    const room = await createRoom(a.admin);
    const holiday = await createHoliday(a.admin, "2027-09-09");
    for (const [method, path, body] of [
      ["GET", `/v1/calendar/rooms/${room.id}`],
      ["PATCH", `/v1/calendar/rooms/${room.id}`, { capacity: 2 }],
      ["POST", `/v1/calendar/rooms/${room.id}/archive`],
      ["POST", `/v1/calendar/rooms/${room.id}/unarchive`],
      ["PATCH", `/v1/calendar/holidays/${holiday.id}`, { name: "Taken" }],
      ["DELETE", `/v1/calendar/holidays/${holiday.id}`],
    ] as [string, string, unknown?][]) {
      await expectErrorEnvelope(await call(b.owner, method, path, body), "not_found");
    }
    await expectErrorEnvelope(await call(b.member, "GET", `/v1/calendar/rooms/${room.id}`), "not_found");
    expect(await allPages<Room>(target(), b.member.cookie, "/v1/calendar/rooms?includeArchived=true")).toEqual([]);
    expect(await allPages<Holiday>(target(), b.guest.cookie, "/v1/calendar/holidays")).toEqual([]);
    await json(await call(b.admin, "PATCH", "/v1/calendar/settings", { weekStartsOn: "sunday" }), 200);
    expect((await json<Settings>(await call(a.member, "GET", "/v1/calendar/settings"), 200)).weekStartsOn).toBe("monday");
    // Org b may reuse org a's holiday date and room name.
    await createHoliday(b.admin, "2027-09-09");
    await createRoom(b.admin, { name: room.name });
  });

  test("an unauthenticated caller gets 401 on every calendar route", async () => {
    for (const [method, path] of [
      ["GET", "/v1/calendar/settings"],
      ["GET", "/v1/calendar/holidays"],
      ["GET", "/v1/calendar/rooms"],
      ["PATCH", "/v1/calendar/settings"],
      ["DELETE", "/v1/calendar/holidays/%FF"],
      ["DELETE", `/v1/calendar/rooms/${Bun.randomUUIDv7()}`],
      ["GET", `/v1/calendar/rooms/${Bun.randomUUIDv7()}/x`],
      ["GET", "/v1/calendar/rooms/"],
    ]) {
      await expectErrorEnvelope(await api(target(), method, path), "unauthenticated");
    }
  });
});
