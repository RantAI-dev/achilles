// Contract for the calendar part of `achilles-server seed-dev <path>`: calendar.json loads the
// primary org's settings, holidays and rooms with their fixed ids and dates, the file is optional,
// a second run changes nothing, and conflicting rows stop the seed before any write. Written by the
// lead before the build; do not edit to make them pass.
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  dropCreatedDatabases,
  expectQuietSuccess,
  FIXTURES,
  fixture,
  freshDatabase,
  ORG,
  query,
  run,
  seed,
  SLOW,
  snapshot,
} from "./seed-fixtures.ts";

interface CalendarFixture {
  settings: { id: string; workingHours: { days: number[]; start: string; end: string }; weekStartsOn: string; defaultTimeZone: string };
  holidays: { id: string; occursOn: string; name: string; kind: string }[];
  rooms: {
    id: string;
    name: string;
    floor: string;
    capacity: number;
    equipment: string[];
    color: string;
    isApprovalRequired: boolean;
    notes: string;
  }[];
}

const CALENDAR = fixture<CalendarFixture>("calendar.json");
const dirs: string[] = [];

/** A copy of the fixtures folder; `edit` may change or remove calendar.json in it. */
function fixturesCopy(edit: (dir: string) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "achilles-fixtures-"));
  dirs.push(dir);
  cpSync(FIXTURES, dir, { recursive: true });
  edit(dir);
  return dir;
}

function seedFrom(db: string, dir: string) {
  return run(["seed-dev", dir], db, { ACHILLES_ENV: "development" });
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function mask(days: number[]): number {
  return days.reduce((acc, d) => acc | (1 << (d - 1)), 0);
}

const calendarTables = ["org_calendar_settings", "org_holidays", "meeting_rooms"];

async function rowCounts(db: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of calendarTables) {
    const [row] = await query<{ n: number }>(db, `SELECT count(*)::int AS n FROM ${table}`);
    out[table] = row.n;
  }
  return out;
}

afterAll(async () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  await dropCreatedDatabases();
}, SLOW);

describe("seed-dev calendar (server binary)", () => {
  test("the fixture is non-trivial and names only the primary org's data", () => {
    expect(CALENDAR.holidays.length).toBeGreaterThanOrEqual(2);
    expect(CALENDAR.rooms.length).toBeGreaterThanOrEqual(4);
    for (const h of CALENDAR.holidays) expect(h.occursOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test("the first run loads settings, holidays and rooms with their fixed ids and values", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));

    const settings = await query<Record<string, unknown>>(
      db,
      "SELECT id::text, org_id::text, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone FROM org_calendar_settings",
    );
    const s = CALENDAR.settings;
    expect(settings).toEqual([
      {
        id: s.id,
        org_id: ORG.id,
        work_days: mask(s.workingHours.days),
        work_start_min: minutes(s.workingHours.start),
        work_end_min: minutes(s.workingHours.end),
        week_starts_on: s.weekStartsOn,
        default_time_zone: s.defaultTimeZone,
      },
    ]);

    const holidays = await query<Record<string, unknown>>(
      db,
      "SELECT id::text, org_id::text, occurs_on::text AS occurs_on, name, kind FROM org_holidays ORDER BY id",
    );
    expect(holidays).toEqual(
      [...CALENDAR.holidays]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((h) => ({ id: h.id, org_id: ORG.id, occurs_on: h.occursOn, name: h.name, kind: h.kind })),
    );

    const rooms = await query<Record<string, unknown>>(
      db,
      "SELECT id::text, org_id::text, name, floor, capacity, equipment, color, approval_required, notes, archived_at \
       FROM meeting_rooms ORDER BY id",
    );
    expect(rooms).toEqual(
      [...CALENDAR.rooms]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((r) => ({
          id: r.id,
          org_id: ORG.id,
          name: r.name,
          floor: r.floor,
          capacity: r.capacity,
          equipment: r.equipment,
          color: r.color,
          approval_required: r.isApprovalRequired,
          notes: r.notes,
          archived_at: null,
        })),
    );
  }, SLOW);

  test("a second run exits 0 and changes no row", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));
    const before = await snapshot(db);
    expectQuietSuccess(seed(db));
    expect(await snapshot(db)).toEqual(before);
  }, SLOW);

  test("without calendar.json the seed succeeds and writes no calendar row; adding it later loads it", async () => {
    const db = await freshDatabase();
    const without = fixturesCopy((dir) => rmSync(join(dir, "calendar.json")));
    expectQuietSuccess(seedFrom(db, without));
    expect(await rowCounts(db)).toEqual({ org_calendar_settings: 0, org_holidays: 0, meeting_rooms: 0 });
    expectQuietSuccess(seed(db));
    expect(await rowCounts(db)).toEqual({
      org_calendar_settings: 1,
      org_holidays: CALENDAR.holidays.length,
      meeting_rooms: CALENDAR.rooms.length,
    });
  }, SLOW);

  test("a malformed calendar.json stops the seed before any write", async () => {
    const bad: ((c: CalendarFixture) => void)[] = [
      (c) => {
        c.rooms[0].capacity = 0;
      },
      (c) => {
        c.holidays[0].occursOn = "2026-02-30";
      },
      (c) => {
        c.settings.defaultTimeZone = "Mars/Olympus";
      },
      (c) => {
        c.rooms[1].id = c.rooms[0].id;
      },
      (c) => {
        c.holidays[1].occursOn = c.holidays[0].occursOn;
      },
      (c) => {
        (c.rooms[0] as Record<string, unknown>).unknownField = true;
      },
    ];
    // A rejected fixture writes nothing, so one database serves every case.
    const db = await freshDatabase();
    const before = await snapshot(db);
    for (const edit of bad) {
      const dir = fixturesCopy((d) => {
        const copy = structuredClone(CALENDAR);
        edit(copy);
        writeFileSync(join(d, "calendar.json"), JSON.stringify(copy));
      });
      const out = seedFrom(db, dir);
      expect(out.exitCode, out.stderr).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr.split("\n").filter((line) => line.startsWith("seed-dev error: ")).length).toBe(1);
      expect(await snapshot(db)).toEqual(before);
    }
  }, SLOW * 2);

  test("rows that conflict with calendar.json stop the seed before any write", async () => {
    const room = CALENDAR.rooms[0];
    const holiday = CALENDAR.holidays[0];
    const conflicts: string[] = [
      // Same room id, other content.
      `INSERT INTO meeting_rooms (id, org_id, name, capacity, color) VALUES ('${room.id}', '${ORG.id}', 'Renamed room', 3, 'blue')`,
      // Same active room name under another id.
      `INSERT INTO meeting_rooms (id, org_id, name, capacity, color) VALUES (gen_random_uuid(), '${ORG.id}', '${room.name.toUpperCase()}', 3, 'blue')`,
      // The fixture room exists but is archived.
      `INSERT INTO meeting_rooms (id, org_id, name, floor, capacity, equipment, color, approval_required, notes, archived_at)
         VALUES ('${room.id}', '${ORG.id}', '${room.name}', '${room.floor}', ${room.capacity},
                 ARRAY[${room.equipment.map((e) => `'${e}'`).join(", ")}]::text[], '${room.color}', ${room.isApprovalRequired}, '${room.notes}', now())`,
      // A holiday on a fixture day under another id.
      `INSERT INTO org_holidays (id, org_id, occurs_on, name, kind) VALUES (gen_random_uuid(), '${ORG.id}', '${holiday.occursOn}', 'Other', 'public')`,
      // Same holiday id, other content.
      `INSERT INTO org_holidays (id, org_id, occurs_on, name, kind) VALUES ('${holiday.id}', '${ORG.id}', '2030-01-02', '${holiday.name}', '${holiday.kind}')`,
      // Settings saved with the fixture's values under another id.
      `INSERT INTO org_calendar_settings (id, org_id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone)
         VALUES (gen_random_uuid(), '${ORG.id}', ${mask(CALENDAR.settings.workingHours.days)}, ${minutes(CALENDAR.settings.workingHours.start)},
                 ${minutes(CALENDAR.settings.workingHours.end)}, '${CALENDAR.settings.weekStartsOn}', '${CALENDAR.settings.defaultTimeZone}')`,
      // Settings already saved with other values.
      `INSERT INTO org_calendar_settings (id, org_id, work_days, work_start_min, work_end_min, week_starts_on, default_time_zone)
         VALUES (gen_random_uuid(), '${ORG.id}', 1, 0, 60, 'sunday', 'UTC')`,
    ];
    const without = fixturesCopy((dir) => rmSync(join(dir, "calendar.json")));
    // One seeded database; each case adds its conflicting row, checks the refusal, then removes it.
    const db = await freshDatabase();
    expectQuietSuccess(seedFrom(db, without));
    for (const sql of conflicts) {
      await query(db, sql);
      const before = await snapshot(db);
      const out = seed(db);
      expect(out.exitCode, `${sql}\n${out.stderr}`).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr.split("\n").filter((line) => line.startsWith("seed-dev error: ")).length).toBe(1);
      expect(await snapshot(db)).toEqual(before);
      await query(db, `DELETE FROM meeting_rooms WHERE org_id = $1`, ORG.id);
      await query(db, `DELETE FROM org_holidays WHERE org_id = $1`, ORG.id);
      await query(db, `DELETE FROM org_calendar_settings WHERE org_id = $1`, ORG.id);
      expect(await rowCounts(db)).toEqual({ org_calendar_settings: 0, org_holidays: 0, meeting_rooms: 0 });
    }
  }, SLOW * 2);
});
