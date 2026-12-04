// Contract for `achilles-server seed-dev <path>` (W1-4a plan, behaviours 1 and 3 to 6). Every test
// makes its own temporary database on the TEST_DATABASE_URL server, runs the binary that
// scripts/contract.sh built against it, and drops it afterwards. Expectations are read from the
// fixtures themselves, so the test follows them. Written by the lead before the build; do not edit
// to make them pass.
import { afterAll, describe, expect, test } from "bun:test";

import { WEB_ORIGIN } from "./fixtures.ts";
import {
  ALL_ORGS,
  ALL_USERS,
  EXTERNAL,
  FIXTURES,
  ORG,
  SLOW,
  TEAMS,
  USERS,
  dropCreatedDatabases,
  expectQuietSuccess,
  fixture,
  freshDatabase,
  login,
  query,
  run,
  seed,
  snapshot,
  startServer,
} from "./seed-fixtures.ts";

afterAll(dropCreatedDatabases, SLOW);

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
