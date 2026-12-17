// Contract for the query helper in seed-fixtures.ts. Repeated calls reuse one PostgreSQL connection: a
// connection per call left a TIME_WAIT socket on the PostgreSQL port for every query, which is how one
// calendar run made about 15,000 connections. A pool also holds its connections for as long as the test
// process lives, so the helper caps each pool at one connection and lets idle ones close. This file
// creates and drops its own databases (achilles_seed_pool_*) and never touches another test's rows.
import { afterAll, describe, expect, test } from "bun:test";

import { closePools, query, SLOW } from "./seed-fixtures.ts";

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? "";
// The helper's limit for one database while it is in use: its pool has max 1.
const PER_DATABASE = 1;
const created: string[] = [];

function urlFor(name: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

async function createDatabase(): Promise<string> {
  const name = `achilles_seed_pool_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  await query(ADMIN_URL, `CREATE DATABASE "${name}"`);
  created.push(name);
  return name;
}

/** Backend connections this user holds to the named databases, counted by the server. */
async function heldBy(names: string[]): Promise<number> {
  const [row] = await query<{ n: number }>(
    ADMIN_URL,
    "SELECT count(*)::int AS n FROM pg_stat_activity \
     WHERE usename = current_user AND datname = ANY(string_to_array($1, ','))",
    names.join(","),
  );
  return row.n;
}

afterAll(async () => {
  await closePools();
  for (const name of created) await query(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await closePools();
}, SLOW);

describe("query", () => {
  test("repeated calls reuse one backend connection", async () => {
    const url = process.env.TEST_DATABASE_URL ?? "";
    const pids = new Set<number>();
    for (let i = 0; i < 100; i++) {
      const [row] = await query<{ pid: number }>(url, "SELECT pg_backend_pid() AS pid");
      pids.add(row.pid);
    }
    expect(pids.size).toBe(1);
  });

  test("a query longer than two seconds completes through the helper", async () => {
    const started = Date.now();
    const rows = await query<{ slept: string }>(ADMIN_URL, "SELECT pg_sleep(3) AS slept");
    expect(rows.length).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(3000);
  }, SLOW);

  test("a burst of concurrent queries on one database holds one connection", async () => {
    const name = await createDatabase();
    await Promise.all(Array.from({ length: 30 }, (_, i) => query(urlFor(name), "SELECT $1::int AS i", i)));
    expect(await heldBy([name])).toBeLessThanOrEqual(PER_DATABASE);
  }, SLOW);

  test("30 fresh databases hold one connection each while in use, and none after closePools()", async () => {
    const names: string[] = [];
    for (let i = 1; i <= 30; i++) {
      const name = await createDatabase();
      names.push(name);
      await query(urlFor(name), "SELECT 1");
      expect(await heldBy([name]), `database ${i} while in use`).toBeLessThanOrEqual(PER_DATABASE);
    }
    await closePools();
    expect(await heldBy(names)).toBe(0);
  }, SLOW);
});
