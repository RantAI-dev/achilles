// Helpers for the suites that run `achilles-server seed-dev` (W1-4a, W1-7): a fresh migrated
// database per test, the binary that scripts/contract.sh built, and the fixtures it loads.
import { expect } from "bun:test";
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { WEB_ORIGIN } from "./fixtures.ts";

export const ROOT = resolve(import.meta.dir, "../..");
export const BIN = resolve(ROOT, process.env.CARGO_TARGET_DIR ?? "target", "debug", "achilles-server");
export const FIXTURES = resolve(ROOT, "apps/web/src/demo/fixtures");
export const DEV_PASSWORD = "achilles-dev-password";
export const SLOW = 120_000;

export interface OrgFixture {
  id: string;
  name: string;
}
export interface UserFixture {
  id: string;
  name: string;
  email: string;
  orgRole: string;
  managerId?: string;
  orgId?: string;
}
export interface TeamFixture {
  id: string;
  name: string;
  handle: string;
  description: string;
  leadId: string;
  memberIds: string[];
}
export interface ContactFixture {
  requesterUserId: string;
  recipientUserId: string;
  requesterRowId: string;
  recipientRowId: string;
  status: string;
}
export interface ExternalFixture {
  organizations: OrgFixture[];
  users: UserFixture[];
  contacts: ContactFixture[];
}

export function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(FIXTURES, name), "utf8")) as T;
}

export const ORG = fixture<OrgFixture>("org.json");
export const USERS = fixture<UserFixture[]>("users.json").map((u) => ({ ...u, orgId: ORG.id }));
export const TEAMS = fixture<TeamFixture[]>("teams.json");
export const EXTERNAL = fixture<ExternalFixture>("external.json");
export const ALL_ORGS = [ORG, ...EXTERNAL.organizations];
export const ALL_USERS = [...USERS, ...EXTERNAL.users];

function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return url;
}

const created: string[] = [];

/** A new empty database with every migration applied; returns its URL. */
export async function freshDatabase(): Promise<string> {
  const name = `achilles_seed_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  // Recorded before CREATE is sent: a CREATE that fails on the client can still have created the
  // database, and the DROP is IF EXISTS.
  created.push(name);
  await pool(adminUrl()).unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  const migrated = run(["migrate"], url.toString());
  expect(migrated.exitCode, migrated.stderr).toBe(0);
  return url.toString();
}

/** Drops each named database, trying every name even after a failure. Throws, listing every failure. */
export async function dropDatabases(names: readonly string[]): Promise<void> {
  const admin = pool(adminUrl());
  const failures: string[] = [];
  for (const name of names) {
    try {
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`could not drop ${failures.length} of ${names.length} databases:\n${failures.join("\n")}`);
  }
}

/** Drops every database freshDatabase made in this file; register it with afterAll(..., SLOW). */
export async function dropCreatedDatabases(): Promise<void> {
  await closePools();
  try {
    await dropDatabases(created);
  } finally {
    await closePools();
  }
}

export interface Run {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function run(args: string[], databaseUrl: string, extra: Record<string, string> = {}): Run {
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "/tmp",
    DATABASE_URL: databaseUrl,
    ACHILLES_WEB_ORIGIN: WEB_ORIGIN,
    ...extra,
  };
  const out = Bun.spawnSync([BIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { exitCode: out.exitCode ?? -1, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
}

export function seed(databaseUrl: string, env = "development"): Run {
  return run(["seed-dev", FIXTURES], databaseUrl, { ACHILLES_ENV: env });
}

// One pool per URL, so repeated queries reuse one connection. A new client per call opened a socket for
// every query, and snapshot() queries once per table: one seed-dev calendar run made about 15,000
// connections to PostgreSQL, which left that many TIME_WAIT sockets on the port.
// A Bun SQL pool opens up to ten connections per URL by default. Each fresh database a test touched
// therefore held ten of PostgreSQL's 100 slots, and CI could not start the server's migrate ("too many
// clients already"). max 1 keeps one connection per URL. The pool sets no idle or lifetime limit, so
// a connection stays open until closePools() runs; dropCreatedDatabases and the pool test's afterAll
// call it. Do not add an idle timeout: Bun applies it to a query that is still running and cuts it.
const pools = new Map<string, SQL>();

function pool(databaseUrl: string): SQL {
  let db = pools.get(databaseUrl);
  if (!db) {
    db = new SQL(databaseUrl, { max: 1 });
    pools.set(databaseUrl, db);
  }
  return db;
}

/** Closes every pool this process opened; the next query opens a new one. */
export async function closePools(): Promise<void> {
  const open = [...pools.values()];
  pools.clear();
  await Promise.all(open.map((db) => db.close()));
}

export async function query<T>(databaseUrl: string, text: string, ...params: unknown[]): Promise<T[]> {
  return (await pool(databaseUrl).unsafe(text, params)) as T[];
}

/** Every application table's full content, as one md5 per table. */
export async function snapshot(databaseUrl: string): Promise<Record<string, string>> {
  const tables = await query<{ name: string }>(
    databaseUrl,
    "SELECT table_name AS name FROM information_schema.tables \
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name NOT LIKE '\\_sqlx%' ORDER BY 1",
  );
  expect(tables.length).toBeGreaterThan(5);
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const [row] = await query<{ digest: string }>(
      databaseUrl,
      `SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest FROM "${name}" t`,
    );
    out[name] = row.digest;
  }
  return out;
}

/** A port the OS says is free right now. Between this and a bind the port can be taken again;
 * callers that must survive that race wait for proof of the bind (startServer). */
export function freePort(): number {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  return port;
}

export interface StartServerOpts {
  /** Bind exactly this port, with no retry. Default: a fresh free port per attempt. */
  port?: number;
  /** Extra environment variables for the server process, over the suite defaults. */
  env?: Record<string, string>;
}

/** Starts a server against `databaseUrl` on a port and returns its base URL and a stop function
 * (which resolves with the exit code)
 * once the process itself proves it owns the port: its startup log names this port, /health on it
 * answers 200, and it has not exited. A /health answer alone is not proof: when two suites pick the
 * same port, the loser exits at the bind while the winner answers the loser's poll, and the test
 * silently talks to the wrong server and database. */
export async function startServer(
  databaseUrl: string,
  opts: StartServerOpts = {},
): Promise<{ base: string; stop: () => Promise<number> }> {
  let lastError: unknown;
  for (let attempt = 0; attempt < (opts.port === undefined ? 3 : 1); attempt++) {
    try {
      return await spawnServer(databaseUrl, opts.port ?? freePort(), opts.env);
    } catch (error) {
      // Only an unbound free port is worth trying again; an explicit port must fail loudly.
      if (opts.port !== undefined || !(error instanceof Error) || !error.message.includes("failed to bind listener")) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

/** One start attempt: spawns the binary and waits up to 15 s for all three proofs of ownership. */
async function spawnServer(
  databaseUrl: string,
  port: number,
  extraEnv: Record<string, string> | undefined,
): Promise<{ base: string; stop: () => Promise<number> }> {
  const proc = Bun.spawn([BIN], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: databaseUrl,
      ACHILLES_WEB_ORIGIN: WEB_ORIGIN,
      ACHILLES_HOST: "127.0.0.1",
      PORT: String(port),
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const base = `http://127.0.0.1:${port}`;
  // The pipes must be drained for the server's whole lifetime or a full pipe buffer would block it.
  let output = "";
  const drain = async (stream: ReadableStream<Uint8Array>, decoder: TextDecoder) => {
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      output += decoder.decode(value);
    }
  };
  const drained = Promise.all([drain(proc.stdout, new TextDecoder()), drain(proc.stderr, new TextDecoder())]);
  let exited = false;
  const exitCode = proc.exited.then((code) => {
    exited = true;
    return code;
  });
  const started = (): boolean =>
    output.split("\n").some((line) => {
      try {
        const log = JSON.parse(line) as { msg?: string; port?: number };
        return log.msg === "server started" && log.port === port;
      } catch {
        return false;
      }
    });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (exited) {
      await drained;
      throw new Error(`achilles-server exited with code ${await exitCode} before it was ready. Its output:\n${output}`);
    }
    if (started()) {
      let healthy = false;
      try {
        healthy = (await fetch(`${base}/health`)).ok;
      } catch {
        healthy = false;
      }
      if (healthy && proc.exitCode === null) {
        return {
          base,
          stop: () => {
            proc.kill();
            return exitCode;
          },
        };
      }
    }
    await Bun.sleep(100);
  }
  proc.kill();
  await drained;
  throw new Error(`achilles-server did not prove it owns port ${port} within 15 s. Its output:\n${output}`);
}

export async function login(base: string, email: string): Promise<{ status: number; cookie: string; body: unknown }> {
  const res = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: WEB_ORIGIN },
    body: JSON.stringify({ email, password: DEV_PASSWORD }),
  });
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  return { status: res.status, cookie, body: await res.json() };
}

export function expectQuietSuccess(out: Run) {
  expect(out.exitCode, out.stderr).toBe(0);
  expect(out.stdout).toBe("");
  expect(out.stderr).not.toContain(DEV_PASSWORD);
  expect(out.stderr).not.toContain("/invite/");
  for (const user of ALL_USERS) expect(out.stderr.toLowerCase()).not.toContain(user.email.toLowerCase());
}
