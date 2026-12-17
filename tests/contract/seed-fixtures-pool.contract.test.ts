// Contract for the query helper in seed-fixtures.ts. Repeated calls reuse one PostgreSQL connection: a
// connection per call left a TIME_WAIT socket on the PostgreSQL port for every query, which is how one
// calendar run made about 15,000 connections. A pool keeps its connection until closePools(), so the
// helper caps each pool at one connection and closes every pool at the end. A query that runs longer
// than a timeout must still complete. This file creates and drops its own databases (achilles_seed_pool_*)
// and never touches another test's rows.
import { afterAll, describe, expect, test } from "bun:test";

import { closePools, dropDatabases, query, SLOW } from "./seed-fixtures.ts";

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
  // Recorded before CREATE is sent, so a CREATE that fails on the client is still dropped.
  created.push(name);
  await query(ADMIN_URL, `CREATE DATABASE "${name}"`);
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

/** The last count after waiting for zero: a backend can outlive its closed socket for a moment. */
async function heldAfterClose(names: string[]): Promise<number> {
  const deadline = Date.now() + 10_000;
  let held = await heldBy(names);
  while (held > 0 && Date.now() < deadline) {
    await Bun.sleep(50);
    held = await heldBy(names);
  }
  return held;
}

afterAll(async () => {
  await closePools();
  try {
    await dropDatabases(created);
  } finally {
    await closePools();
  }
}, SLOW);

describe("dropDatabases", () => {
  test("a failed DROP does not stop the other drops, and the failure is reported", async () => {
    const first = await createDatabase();
    const second = await createDatabase();
    const bad = 'achilles_seed_pool_bad"name';
    let thrown: unknown;
    try {
      await dropDatabases([first, bad, second]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain(bad);
    const [row] = await query<{ n: number }>(
      ADMIN_URL,
      "SELECT count(*)::int AS n FROM pg_database WHERE datname = ANY(string_to_array($1, ','))",
      [first, second].join(","),
    );
    expect(row.n).toBe(0);
  }, SLOW);
});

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
    expect(await heldAfterClose(names)).toBe(0);
  }, SLOW);
});
