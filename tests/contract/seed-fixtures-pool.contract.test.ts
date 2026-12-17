// Contract for the query helper in seed-fixtures.ts: repeated calls reuse one PostgreSQL connection.
// A connection per call left a TIME_WAIT socket on the PostgreSQL port for every query, which is how
// one calendar run made about 15,000 connections. Runs in the normal pool against the migrated
// TEST_DATABASE_URL database and creates nothing.
import { afterAll, describe, expect, test } from "bun:test";

import { closePools, query } from "./seed-fixtures.ts";

afterAll(closePools);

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
});
