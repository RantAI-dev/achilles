// Contract for `achilles-server seed-dev <path>` (W1-4a plan, behaviours 1 and 3 to 6). Every test
// makes its own temporary database on the TEST_DATABASE_URL server, runs the binary that
// scripts/contract.sh built against it, and drops it afterwards. Expectations are read from the
// fixtures themselves, so the test follows them. Written by the lead before the build; do not edit
// to make them pass.
import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { WEB_ORIGIN } from "./fixtures.ts";

const ROOT = resolve(import.meta.dir, "../..");
const BIN = resolve(ROOT, process.env.CARGO_TARGET_DIR ?? "target", "debug", "achilles-server");
const FIXTURES = resolve(ROOT, "apps/web/src/demo/fixtures");
const DEV_PASSWORD = "achilles-dev-password";
const SLOW = 120_000;

interface OrgFixture {
  id: string;
  name: string;
}
interface UserFixture {
  id: string;
  name: string;
  email: string;
  orgRole: string;
  managerId?: string;
  orgId?: string;
}
interface TeamFixture {
  id: string;
  name: string;
  handle: string;
  description: string;
  leadId: string;
  memberIds: string[];
}
interface ContactFixture {
  requesterUserId: string;
  recipientUserId: string;
  requesterRowId: string;
  recipientRowId: string;
  status: string;
}
interface ExternalFixture {
  organizations: OrgFixture[];
  users: UserFixture[];
  contacts: ContactFixture[];
}

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(FIXTURES, name), "utf8")) as T;
}

const ORG = fixture<OrgFixture>("org.json");
const USERS = fixture<UserFixture[]>("users.json").map((u) => ({ ...u, orgId: ORG.id }));
const TEAMS = fixture<TeamFixture[]>("teams.json");
const EXTERNAL = fixture<ExternalFixture>("external.json");
const ALL_ORGS = [ORG, ...EXTERNAL.organizations];
const ALL_USERS = [...USERS, ...EXTERNAL.users];

function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return url;
}

const created: string[] = [];

/** A new empty database with every migration applied; returns its URL. */
async function freshDatabase(): Promise<string> {
  const name = `achilles_seed_${Bun.randomUUIDv7().replaceAll("-", "")}`;
  const admin = new SQL(adminUrl());
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.close();
  }
  created.push(name);
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  const migrated = run(["migrate"], url.toString());
  expect(migrated.exitCode, migrated.stderr).toBe(0);
  return url.toString();
}

afterAll(async () => {
  const admin = new SQL(adminUrl());
  try {
    for (const name of created) await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.close();
  }
}, SLOW);

interface Run {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], databaseUrl: string, extra: Record<string, string> = {}): Run {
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

function seed(databaseUrl: string, env = "development"): Run {
  return run(["seed-dev", FIXTURES], databaseUrl, { ACHILLES_ENV: env });
}

async function query<T>(databaseUrl: string, text: string, ...params: unknown[]): Promise<T[]> {
  const db = new SQL(databaseUrl);
  try {
    return (await db.unsafe(text, params)) as T[];
  } finally {
    await db.close();
  }
}

/** Every application table's full content, as one md5 per table. */
async function snapshot(databaseUrl: string): Promise<Record<string, string>> {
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

/** Starts a server on a free port against `databaseUrl`; returns its base URL and a stop function. */
async function startServer(databaseUrl: string): Promise<{ base: string; stop: () => void }> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  const proc = Bun.spawn([BIN], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      DATABASE_URL: databaseUrl,
      ACHILLES_WEB_ORIGIN: WEB_ORIGIN,
      ACHILLES_HOST: "127.0.0.1",
      PORT: String(port),
    },
    stdout: "ignore",
    stderr: "ignore",
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) return { base, stop: () => proc.kill() };
    } catch {
      // not up yet
    }
    await Bun.sleep(100);
  }
  proc.kill();
  throw new Error("the seed-dev test server did not answer /health within 15 s");
}

async function login(base: string, email: string): Promise<{ status: number; cookie: string; body: unknown }> {
  const res = await fetch(`${base}/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: WEB_ORIGIN },
    body: JSON.stringify({ email, password: DEV_PASSWORD }),
  });
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  return { status: res.status, cookie, body: await res.json() };
}

function expectQuietSuccess(out: Run) {
  expect(out.exitCode, out.stderr).toBe(0);
  expect(out.stdout).toBe("");
  expect(out.stderr).not.toContain(DEV_PASSWORD);
  expect(out.stderr).not.toContain("/invite/");
  for (const user of ALL_USERS) expect(out.stderr.toLowerCase()).not.toContain(user.email.toLowerCase());
}

describe("seed-dev (server binary)", () => {
  test("1: outside development it refuses against a live database and writes nothing", async () => {
    const db = await freshDatabase();
    const before = await snapshot(db);
    for (const env of ["production", "staging", "Development", ""]) {
      const out = seed(db, env);
      expect(out.exitCode, `${env}: ${out.stderr}`).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("ACHILLES_ENV");
    }
    const unset = run(["seed-dev", FIXTURES], db);
    expect(unset.exitCode, unset.stderr).toBe(1);
    expect(await snapshot(db)).toEqual(before);
  }, SLOW);

  test("3: the first run loads every fixture with its UUID, and every person signs in with the dev password", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));

    const orgs = await query<{ id: string; name: string }>(db, "SELECT id::text, name FROM organizations ORDER BY id");
    expect(orgs).toEqual(ALL_ORGS.map((o) => ({ id: o.id, name: o.name })).sort((a, b) => a.id.localeCompare(b.id)));

    const members = await query<{ id: string; org_id: string; role: string; status: string; display_name: string; email: string; manager_id: string | null }>(
      db,
      "SELECT u.id::text, om.org_id::text, om.role, u.status, u.display_name, e.email_normalized AS email, om.manager_id::text \
       FROM users u JOIN org_members om ON om.user_id = u.id \
       JOIN user_emails e ON e.user_id = u.id AND e.is_primary \
       WHERE om.deactivated_at IS NULL ORDER BY u.id",
    );
    expect(members).toEqual(
      ALL_USERS.map((u) => ({
        id: u.id,
        org_id: u.orgId,
        role: u.orgRole,
        status: "active",
        display_name: u.name,
        email: u.email.toLowerCase(),
        manager_id: u.managerId ?? null,
      })).sort((a, b) => a.id.localeCompare(b.id)),
    );

    const teams = await query<{ id: string; org_id: string; handle: string; name: string; description: string; lead_id: string }>(
      db,
      "SELECT id::text, org_id::text, handle, name, description, lead_id::text FROM teams ORDER BY id",
    );
    expect(teams).toEqual(
      TEAMS.map((t) => ({ id: t.id, org_id: ORG.id, handle: t.handle, name: t.name, description: t.description, lead_id: t.leadId })).sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    );
    for (const team of TEAMS) {
      const roster = await query<{ user_id: string }>(db, "SELECT user_id::text FROM team_members WHERE team_id = $1 ORDER BY user_id", team.id);
      const expected = [...new Set([team.leadId, ...team.memberIds])].sort();
      expect(roster.map((r) => r.user_id)).toEqual(expected);
      const tuples = await query<{ relation: string; subject_id: string }>(
        db,
        "SELECT relation, subject_id::text FROM permission_tuples WHERE object_type = 'team' AND object_id = $1 ORDER BY relation, subject_id",
        team.id,
      );
      expect(tuples.filter((t) => t.relation === "lead").map((t) => t.subject_id)).toEqual([team.leadId]);
      expect(tuples.filter((t) => t.relation === "member").map((t) => t.subject_id)).toEqual(expected);
    }

    for (const contact of EXTERNAL.contacts) {
      const requester = ALL_USERS.find((u) => u.id === contact.requesterUserId);
      const recipient = ALL_USERS.find((u) => u.id === contact.recipientUserId);
      const rows = await query<{ id: string; org_id: string; user_id: string; contact_user_id: string; contact_org_id: string; direction: string; status: string }>(
        db,
        "SELECT id::text, org_id::text, user_id::text, contact_user_id::text, contact_org_id::text, direction, status \
         FROM contact_connections WHERE id IN ($1::uuid, $2::uuid) ORDER BY direction DESC",
        contact.requesterRowId,
        contact.recipientRowId,
      );
      expect(rows).toEqual([
        {
          id: contact.requesterRowId,
          org_id: requester?.orgId,
          user_id: contact.requesterUserId,
          contact_user_id: contact.recipientUserId,
          contact_org_id: recipient?.orgId,
          direction: "outgoing",
          status: "accepted",
        },
        {
          id: contact.recipientRowId,
          org_id: recipient?.orgId,
          user_id: contact.recipientUserId,
          contact_user_id: contact.requesterUserId,
          contact_org_id: requester?.orgId,
          direction: "incoming",
          status: "accepted",
        },
      ]);
    }

    // The seed leaves no live session and no unused invite behind.
    expect(await query(db, "SELECT 1 FROM sessions WHERE revoked_at IS NULL")).toEqual([]);
    expect(await query(db, "SELECT 1 FROM auth_tokens WHERE consumed_at IS NULL")).toEqual([]);

    const server = await startServer(db);
    try {
      for (const role of ["owner", "admin", "member", "guest"]) {
        const user = USERS.find((u) => u.orgRole === role);
        expect(user, role).toBeDefined();
        const res = await login(server.base, user?.email ?? "");
        expect(res.status, `${role}: ${JSON.stringify(res.body)}`).toBe(200);
      }
      for (const user of EXTERNAL.users) {
        const res = await login(server.base, user.email);
        expect(res.status, `${user.email}: ${JSON.stringify(res.body)}`).toBe(200);
      }
    } finally {
      server.stop();
    }
  }, SLOW);

  test("4: a second run exits 0 and changes nothing", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));
    const before = await snapshot(db);
    expectQuietSuccess(seed(db));
    expect(await snapshot(db)).toEqual(before);
  }, SLOW);

  test("5: conflicting data stops the seed before any write", async () => {
    const db = await freshDatabase();
    const owner = USERS.find((u) => u.orgRole === "owner");
    const boot = run(["bootstrap", "--org", "Someone Else", "--owner", owner?.email ?? ""], db);
    expect(boot.exitCode, boot.stderr).toBe(0);
    const before = await snapshot(db);
    const out = seed(db);
    expect(out.exitCode, out.stderr).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr.split("\n").filter((line) => line.startsWith("seed-dev error: ")).length).toBe(1);
    expect(await snapshot(db)).toEqual(before);
  }, SLOW);

  test("6: the HTTP API still cannot choose an id", async () => {
    const db = await freshDatabase();
    expectQuietSuccess(seed(db));
    const owner = USERS.find((u) => u.orgRole === "owner");
    const member = USERS.find((u) => u.orgRole === "member");
    const chosen = "00000000-0000-4000-8000-00000000c0de";
    const server = await startServer(db);
    try {
      const session = await login(server.base, owner?.email ?? "");
      expect(session.status).toBe(200);
      const post = (path: string, body: Record<string, unknown>) =>
        fetch(`${server.base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: WEB_ORIGIN, cookie: session.cookie },
          body: JSON.stringify(body),
        });
      const invite = await post("/v1/admin/users/invites", { id: chosen, email: "new@rantai.test", displayName: "New", role: "member" });
      expect(invite.status).toBe(400);
      const team = await post("/v1/teams", { id: chosen, handle: "chosen", name: "Chosen", leadId: member?.id });
      expect(team.status).toBe(400);
      const contact = await post("/v1/contacts/external", { id: chosen, email: "someone@elsewhere.test" });
      expect(contact.status).toBe(400);
    } finally {
      server.stop();
    }
    for (const table of ["users", "teams", "contact_connections", "org_members"]) {
      expect(await query(db, `SELECT 1 FROM ${table} WHERE id = $1`, chosen), table).toEqual([]);
    }
  }, SLOW);
});
