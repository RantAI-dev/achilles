// Contract for the sample events in `achilles-server seed-dev <path>`: calendar.json `events` load
// with their fixed ids and instants, attendees and room holds, the key is optional, and a bad or
// conflicting event stops the seed before any write. Written by the lead before the build; do not
// edit to make them pass.
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dropCreatedDatabases, expectQuietSuccess, FIXTURES, fixture, freshDatabase, ORG, query, run, seed, SLOW, snapshot } from "./seed-fixtures.ts";

interface EventFixture {
  id: string;
  organizerId: string;
  title: string;
  layer?: string;
  teamId?: string;
  kind?: string;
  showAs?: string;
  visibility?: string;
  roomId?: string;
  attendeeIds?: string[];
  isAllDay: boolean;
  startLocal?: string;
  timeZone?: string;
  durationMinutes?: number;
  startOn?: string;
  endOn?: string;
  rrule?: string;
  exceptions?: { originalStartLocal: string; startLocal?: string; title?: string }[];
}

const CALENDAR = fixture<{ events: EventFixture[]; [key: string]: unknown }>("calendar.json");
const EVENTS = CALENDAR.events;
// An exception is its own calendar_events row (series_id set) with a copy of the attendees.
const EXCEPTIONS = EVENTS.flatMap((e) => (e.exceptions ?? []).map(() => e));
const dirs: string[] = [];

function fixturesWith(edit: (calendar: typeof CALENDAR) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "achilles-fixtures-"));
  dirs.push(dir);
  cpSync(FIXTURES, dir, { recursive: true });
  const copy = structuredClone(CALENDAR);
  edit(copy);
  writeFileSync(join(dir, "calendar.json"), JSON.stringify(copy));
  return dir;
}

function seedFrom(db: string, dir: string) {
  return run(["seed-dev", dir], db, { ACHILLES_ENV: "development" });
}

async function eventTableCounts(db: string): Promise<number[]> {
  const out: number[] = [];
  for (const table of ["calendar_events", "calendar_event_attendees", "room_bookings"]) {
    const [row] = await query<{ n: number }>(db, `SELECT count(*)::int AS n FROM ${table}`);
    out.push(row.n);
  }
  return out;
}

afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  await dropCreatedDatabases();
}, SLOW);

describe("seed-dev calendar events (server binary)", () => {
  test("the fixture covers every layer, an ooo day range, a private event, a room hold and a guest", () => {
    expect(new Set(EVENTS.map((e) => e.layer ?? "personal"))).toEqual(new Set(["personal", "team", "rooms"]));
    expect(EVENTS.some((e) => e.kind === "ooo" && e.isAllDay)).toBe(true);
    expect(EVENTS.some((e) => e.visibility === "private")).toBe(true);
    expect(EVENTS.filter((e) => e.roomId).length).toBeGreaterThanOrEqual(2);
    for (const e of EVENTS) {
      if (e.startLocal) expect(e.startLocal.startsWith("2026-12-")).toBe(true);
      if (e.startOn) expect(e.startOn.startsWith("2026-12-")).toBe(true);
    }
  });

  test("the first run loads every event with its fixed id, instants, attendees and room holds", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));
    const rows = await query<Record<string, unknown>>(
      db,
      `SELECT id::text, org_id::text, organizer_id::text, layer, kind, show_as, visibility, room_id::text, team_id::text, is_all_day,
              to_char(start_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start_at,
              to_char(end_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS end_at,
              start_on::text AS start_on, end_on::text AS end_on, cancelled_at
       FROM calendar_events WHERE series_id IS NULL ORDER BY id`,
    );
    expect(rows.map((r) => r.id)).toEqual(EVENTS.map((e) => e.id).sort());
    for (const r of rows) expect(r.org_id).toBe(ORG.id);
    const byTitle = (title: string) => {
      const e = EVENTS.find((x) => x.title === title);
      if (!e) throw new Error(`fixture event ${title} is missing`);
      return rows.find((r) => r.id === e.id);
    };
    expect(byTitle("Sprint planning")).toMatchObject({ layer: "rooms", start_at: "2026-12-14T03:00:00Z", end_at: "2026-12-14T04:00:00Z", is_all_day: false });
    expect(byTitle("Northstar partner check-in")).toMatchObject({ start_at: "2026-12-16T02:00:00Z", end_at: "2026-12-16T02:30:00Z" });
    expect(byTitle("Year-end leave")).toMatchObject({ kind: "ooo", show_as: "ooo", is_all_day: true, start_on: "2026-12-21", end_on: "2026-12-24", start_at: null });

    const attendees = await query<{ event_id: string; user_id: string; rsvp: string }>(
      db,
      `SELECT event_id::text, user_id::text, rsvp FROM calendar_event_attendees
       WHERE event_id IN (SELECT id FROM calendar_events WHERE series_id IS NULL) ORDER BY event_id, user_id`,
    );
    const expected = EVENTS.flatMap((e) => [
      { event_id: e.id, user_id: e.organizerId, rsvp: "accepted" },
      ...(e.attendeeIds ?? []).map((u) => ({ event_id: e.id, user_id: u, rsvp: "needs_action" })),
    ]).sort((a, b) => (a.event_id + a.user_id).localeCompare(b.event_id + b.user_id));
    expect(attendees).toEqual(expected);

    const holds = await query<{ event_id: string; room_id: string; slot: string }>(
      db,
      "SELECT event_id::text, room_id::text, recurrence_instance_start, \
              to_char(lower(slot) AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS slot FROM room_bookings ORDER BY event_id",
    );
    expect(holds.map((h) => [h.event_id, h.room_id])).toEqual(
      EVENTS.filter((e) => e.roomId).map((e) => [e.id, e.roomId]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    for (const h of holds) expect((h as Record<string, unknown>).recurrence_instance_start).toBeNull();

    const exceptionRows = await query<{ series_id: string }>(
      db,
      "SELECT series_id::text FROM calendar_events WHERE series_id IS NOT NULL ORDER BY series_id",
    );
    expect(exceptionRows.map((r) => r.series_id)).toEqual(EXCEPTIONS.map((e) => e.id).sort());
  }, SLOW);

  test("without an events key the rest of calendar.json still loads, and adding it later loads the events", async () => {
    const db = await freshDatabase();
    const without = fixturesWith((c) => {
      delete (c as Record<string, unknown>).events;
    });
    expectQuietSuccess(seedFrom(db, without));
    expect(await eventTableCounts(db)).toEqual([0, 0, 0]);
    const [rooms] = await query<{ n: number }>(db, "SELECT count(*)::int AS n FROM meeting_rooms");
    expect(rooms.n).toBeGreaterThan(0);
    expectQuietSuccess(seed(db));
    const attendeesOf = (e: EventFixture) => 1 + (e.attendeeIds?.length ?? 0);
    const attendeeRows = [...EVENTS, ...EXCEPTIONS].reduce((n, e) => n + attendeesOf(e), 0);
    expect(await eventTableCounts(db)).toEqual([
      EVENTS.length + EXCEPTIONS.length,
      attendeeRows,
      EVENTS.filter((e) => e.roomId).length,
    ]);
    const before = await snapshot(db);
    expectQuietSuccess(seed(db));
    expect(await snapshot(db)).toEqual(before);
  }, SLOW);

  test("a bad event stops the seed before any write", async () => {
    const roomed = EVENTS.filter((e) => e.roomId && !e.isAllDay);
    const bad: ((c: typeof CALENDAR) => void)[] = [
      (c) => { c.events[0].timeZone = "Mars/Olympus"; },
      (c) => { c.events[0].organizerId = "00000000-0000-4000-8000-000000000000"; },
      (c) => { c.events[1].id = c.events[0].id; },
      (c) => { (c.events[0] as Record<string, unknown>).unknownField = true; },
      (c) => { c.events[0].attendeeIds = ["00000000-0000-4000-8000-000000000000"]; },
      // Two fixture events holding one room at one time.
      (c) => {
        const [a, b] = [c.events.find((e) => e.id === roomed[0].id), c.events.find((e) => e.id === roomed[1].id)];
        if (!a || !b) throw new Error("fixture needs two roomed events");
        b.roomId = a.roomId;
        b.startLocal = a.startLocal;
        b.timeZone = a.timeZone;
      },
    ];
    const db = await freshDatabase();
    const before = await snapshot(db);
    for (const edit of bad) {
      const out = seedFrom(db, fixturesWith(edit));
      expect(out.exitCode, out.stderr).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr.split("\n").filter((line) => line.startsWith("seed-dev error: ")).length).toBe(1);
      expect(await snapshot(db)).toEqual(before);
    }
  }, SLOW * 2);

  test("an existing event with the fixture's id and other content stops the seed before any write", async () => {
    const db = await freshDatabase();
    const without = fixturesWith((c) => {
      delete (c as Record<string, unknown>).events;
    });
    expectQuietSuccess(seedFrom(db, without));
    const e = EVENTS.find((x) => !x.isAllDay && !x.roomId && !x.teamId);
    if (!e) throw new Error("fixture needs a plain timed event");
    await query(
      db,
      `INSERT INTO calendar_events (id, org_id, organizer_id, layer, kind, show_as, visibility, title, is_all_day,
                                    start_local, time_zone, duration_minutes, start_at, end_at, sort_at)
       VALUES ($1, $2, $3, 'personal', 'event', 'busy', 'default', 'Renamed', false,
               '2026-12-30 09:00', 'UTC', 30, '2026-12-30T09:00Z', '2026-12-30T09:30Z', '2026-12-30T09:00Z')`,
      e.id,
      ORG.id,
      e.organizerId,
    );
    const before = await snapshot(db);
    const out = seed(db);
    expect(out.exitCode, out.stderr).toBe(1);
    expect(out.stderr.split("\n").filter((line) => line.startsWith("seed-dev error: ")).length).toBe(1);
    expect(await snapshot(db)).toEqual(before);
  }, SLOW);
});
