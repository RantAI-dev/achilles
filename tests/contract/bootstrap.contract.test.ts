// Contract for `achilles-server bootstrap --org <name> --owner <email> [--json]` (W1-4 plan,
// behaviours 36 to 39). Bootstrap refuses to run once any organization exists, and the shared
// contract database is full of them, so every test here makes its own temporary database on the
// TEST_DATABASE_URL server, runs the binary that scripts/contract.sh built against it, and drops it
// afterwards. Written by the lead before the build; do not edit to make them pass.
import { afterAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { resolve } from "node:path";

import { PASSWORD, WEB_ORIGIN } from "./fixtures.ts";

const ROOT = resolve(import.meta.dir, "../..");
const BIN = resolve(ROOT, process.env.CARGO_TARGET_DIR ?? "target", "debug", "achilles-server");
const LINK = new RegExp(`^${WEB_ORIGIN.replaceAll(".", "\\.")}/invite/([A-Za-z0-9_-]{43})$`);
const SLOW = 60_000;

function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return url;
}

const created: string[] = [];

/** A new empty database with every migration applied; returns its URL. */
async function freshDatabase(): Promise<string> {
  const name = `achilles_bootstrap_${Bun.randomUUIDv7().replaceAll("-", "")}`;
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

function env(databaseUrl: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "/tmp",
    DATABASE_URL: databaseUrl,
    ACHILLES_WEB_ORIGIN: WEB_ORIGIN,
  };
}

function run(args: string[], databaseUrl: string): Run {
  const out = Bun.spawnSync([BIN, ...args], { env: env(databaseUrl), stdout: "pipe", stderr: "pipe" });
  return { exitCode: out.exitCode ?? -1, stdout: out.stdout.toString(), stderr: out.stderr.toString() };
}

async function runAsync(args: string[], databaseUrl: string): Promise<Run> {
  const proc = Bun.spawn([BIN, ...args], { env: env(databaseUrl), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { exitCode, stdout, stderr };
}

async function query<T>(databaseUrl: string, text: string, ...params: unknown[]): Promise<T[]> {
  const db = new SQL(databaseUrl);
  try {
    return (await db.unsafe(text, params)) as T[];
  } finally {
    await db.close();
  }
}

/** Starts a server on a free port against `databaseUrl`; returns its base URL and a stop function. */
async function startServer(databaseUrl: string): Promise<{ base: string; stop: () => void }> {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = probe.port;
  probe.stop(true);
  const proc = Bun.spawn([BIN], {
    env: { ...env(databaseUrl), ACHILLES_HOST: "127.0.0.1", PORT: String(port) },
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
  throw new Error("the bootstrap test server did not answer /health within 15 s");
}

const UNREACHABLE = "postgres://nobody:s3cret-pw@127.0.0.1:1/none";

describe("bootstrap (server binary)", () => {
  test("36, 37, 39: bootstrap creates the org and an invited owner, prints only the link, and the link signs the owner in", async () => {
    const db = await freshDatabase();
    const out = run(["bootstrap", "--org", "  Acme Corp  ", "--owner", "  Founder@Acme.test "], db);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(out.stdout.endsWith("\n")).toBe(true);
    const lines = out.stdout.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBe(1);
    const match = LINK.exec(lines[0]);
    expect(match, out.stdout).not.toBeNull();
    const token = match?.[1] ?? "";
    expect(out.stderr).not.toContain(token);

    const orgs = await query<{ name: string }>(db, "SELECT name FROM organizations");
    expect(orgs.map((o) => o.name)).toEqual(["Acme Corp"]);
    const owners = await query<{ role: string; status: string; display_name: string }>(
      db,
      "SELECT om.role, u.status, u.display_name FROM org_members om JOIN users u ON u.id = om.user_id",
    );
    expect(owners).toEqual([{ role: "owner", status: "invited", display_name: "founder" }]);
    const audit = await query<{ action: string; actor_type: string }>(db, "SELECT action, actor_type FROM audit_logs ORDER BY created_at, id");
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["organization.bootstrapped", "member.invited"]));
    for (const row of audit.filter((a) => a.action === "organization.bootstrapped" || a.action === "member.invited")) {
      expect(row.actor_type).toBe("system");
    }

    const server = await startServer(db);
    try {
      const accepted = await fetch(`${server.base}/v1/auth/invites/accept`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: WEB_ORIGIN },
        body: JSON.stringify({ token, password: PASSWORD }),
      });
      expect(accepted.status, await accepted.clone().text()).toBe(200);
      const me = (await accepted.json()) as { organization: { role: string; name: string }; capabilities: string[] };
      expect(me.organization.role).toBe("owner");
      expect(me.organization.name).toBe("Acme Corp");
      expect([...me.capabilities].sort()).toEqual(["admin", "admin.chats", "admin.departments", "admin.groups", "calendar.events", "calendar.notifications", "calendar.recurrence", "calendar.rsvp", "calendar.settings", "chat", "contacts", "contacts.departments", "contacts.groups", "notifications"]);
    } finally {
      server.stop();
    }
  }, SLOW);

  test("36: a second bootstrap refuses with exit 1 and changes nothing", async () => {
    const db = await freshDatabase();
    expect(run(["bootstrap", "--org", "One", "--owner", "one@acme.test"], db).exitCode).toBe(0);
    const again = run(["bootstrap", "--org", "Two", "--owner", "two@acme.test"], db);
    expect(again.exitCode).toBe(1);
    expect(again.stdout).toBe("");
    expect(again.stderr).toContain("bootstrap error: already bootstrapped");
    expect((await query(db, "SELECT 1 FROM organizations")).length).toBe(1);
    expect((await query(db, "SELECT 1 FROM users")).length).toBe(1);
  }, SLOW);

  test("36: two bootstraps at once create exactly one org", async () => {
    const db = await freshDatabase();
    const results = await Promise.all([
      runAsync(["bootstrap", "--org", "A", "--owner", "a@acme.test"], db),
      runAsync(["bootstrap", "--org", "B", "--owner", "b@acme.test"], db),
    ]);
    expect(results.map((r) => r.exitCode).sort()).toEqual([0, 1]);
    expect((await query(db, "SELECT 1 FROM organizations")).length).toBe(1);
  }, SLOW);

  test("37: --json prints one JSON object with the ids and the link", async () => {
    const db = await freshDatabase();
    const out = run(["bootstrap", "--json", "--org", "Json Org", "--owner", "json@acme.test"], db);
    expect(out.exitCode, out.stderr).toBe(0);
    expect(out.stdout.endsWith("\n")).toBe(true);
    const body = JSON.parse(out.stdout) as Record<string, string>;
    expect(Object.keys(body).sort()).toEqual(["inviteLink", "organizationId", "ownerUserId"]);
    expect(body.inviteLink).toMatch(LINK);
    const [org] = await query<{ id: string }>(db, "SELECT id::text FROM organizations");
    expect(body.organizationId).toBe(org.id);
  }, SLOW);

  test("38: bad values exit 1 with one error line and leave the database empty", async () => {
    const db = await freshDatabase();
    for (const args of [
      ["--org", "Acme", "--owner", "not-an-email"],
      ["--org", "   ", "--owner", "ok@acme.test"],
      ["--org", "x".repeat(201), "--owner", "ok@acme.test"],
      ["--org", "Bad\u0007Name", "--owner", "ok@acme.test"],
    ]) {
      const out = run(["bootstrap", ...args], db);
      expect(out.exitCode, `${args.join(" ")}: ${out.stderr}`).toBe(1);
      expect(out.stdout).toBe("");
      expect(out.stderr.split("\n").filter((line) => line.startsWith("bootstrap error: ")).length).toBe(1);
    }
    expect((await query(db, "SELECT 1 FROM organizations")).length).toBe(0);
    expect((await query(db, "SELECT 1 FROM users")).length).toBe(0);
    expect(run(["bootstrap", "--org", "Acme", "--owner", "ok@acme.test"], db).exitCode).toBe(0);
  }, SLOW);

  test("38: wrong usage exits 2 without touching the database", () => {
    for (const args of [
      ["bootstrap"],
      ["bootstrap", "--org", "Acme"],
      ["bootstrap", "--owner", "a@acme.test"],
      ["bootstrap", "--org", "A", "--org", "B", "--owner", "a@acme.test"],
      ["bootstrap", "--org", "A", "--owner", "a@acme.test", "--colour", "red"],
      ["bootstrap", "--org", "A", "--owner", "a@acme.test", "extra"],
      ["bootstrap", "--org"],
    ]) {
      const out = run(args, UNREACHABLE);
      expect(out.exitCode, args.join(" ")).toBe(2);
      expect(out.stdout).toBe("");
      expect(out.stderr).toContain("usage: achilles-server [openapi|migrate]");
      expect(out.stderr).toContain("bootstrap --org <name> --owner <email>");
    }
  });

  test("38: an unreachable database is exit 1 with one error line and no password in it", () => {
    const out = run(["bootstrap", "--org", "Acme", "--owner", "a@acme.test"], UNREACHABLE);
    expect(out.exitCode).toBe(1);
    expect(out.stdout).toBe("");
    expect(out.stderr.split("\n").some((line) => line.startsWith("bootstrap error: "))).toBe(true);
    expect(out.stderr).not.toContain("s3cret-pw");
  });
});
