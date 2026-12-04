// W2-11 acceptance: dissolve, restore and assign-owner racing the writes around them, plus what the
// dissolve writes to the audit log and the outbox. Server only: each race holds a row lock in its own
// transaction to force one interleaving, then checks that no request acts on a state it did not lock.
// The lock order under test is plan decision 10.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, rows, say, send, tuple } from "./chat-fixtures.ts";
import { nextEvent } from "./chat-w2-actions.ts";
import { assignOwner, dissolve, restore } from "./chat-w2-dissolve-actions.ts";
import { connectContacts, createExternalGroup } from "./chat-w2-pr3b-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

type Db = InstanceType<typeof import("bun").SQL>;

describeContract("chat", (target) => {
  const archive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
  const add = (who: Person, id: string, userIds: string[]) =>
    api(target(), "POST", `/v1/conversations/${id}/members`, { cookie: who.cookie, body: { userIds } });
  const deactivate = (admin: Person, who: Person) =>
    api(target(), "POST", `/v1/admin/users/${who.userId}/deactivate`, { cookie: admin.cookie });
  const audits = (action: string, conversationId: string) =>
    rows<{ actor_id: string | null; metadata: Record<string, unknown> | null }>(
      "SELECT actor_id::text, metadata FROM audit_logs WHERE action = $1 AND object_id = $2",
      action,
      conversationId,
    );
  const roster = (conversationId: string) =>
    rows<{ user_id: string; role: string }>(
      "SELECT user_id::text, role FROM conversation_members WHERE conversation_id = $1 ORDER BY user_id",
      conversationId,
    );
  const memberTuples = (conversationId: string, userId: string) =>
    rows(
      "SELECT 1 FROM permission_tuples WHERE object_type = 'conversation' AND object_id = $1 AND subject_id = $2",
      conversationId,
      userId,
    );
  const ownerTransfers = (conversationId: string) =>
    rows("SELECT 1 FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'conversation.owner_transferred'", conversationId);

  async function withDb<T>(run: (db: Db) => Promise<T>): Promise<T> {
    const { SQL } = await import("bun");
    const db = new SQL(process.env.TEST_DATABASE_URL as string);
    try {
      return await run(db);
    } finally {
      await db.close();
    }
  }

  /** What a committed dissolve leaves behind, written by hand inside a test's transaction. */
  async function dissolveInTx(tx: Db, conversationId: string, by: string): Promise<void> {
    await tx`DELETE FROM conversation_members WHERE conversation_id = ${conversationId}`;
    await tx`DELETE FROM permission_tuples WHERE object_type = 'conversation' AND object_id = ${conversationId} AND relation = 'member'`;
    await tx`UPDATE conversations SET dissolved_at = now(), dissolved_by = ${by}, archived_at = coalesce(archived_at, now()),
             archived_by = coalesce(archived_by, ${by}::uuid) WHERE id = ${conversationId}`;
  }

  /** Resolves to "timeout" when `p` has not settled within `ms`. */
  const within = <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> =>
    Promise.race([p, Bun.sleep(ms).then(() => "timeout" as const)]);

  test("D1m (server): the dissolve audits who was removed and sends each of them a targeted left event", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId, org.guest.userId]);
    expect((await dissolve(target(), org.admin, room.id)).status).toBe(204);

    const [audit, ...more] = await audits("conversation.dissolved", room.id);
    expect(more).toEqual([]);
    expect(audit.actor_id).toBe(org.admin.userId);
    const metadata = audit.metadata as { userIds: string[] } & Record<string, unknown>;
    expect({ ...metadata, userIds: [...metadata.userIds].sort() } as Record<string, unknown>).toEqual({
      conversationId: room.id,
      reason: "manual",
      memberCount: 3,
      userIds: [lead.userId, org.member.userId, org.guest.userId].sort(),
      wasArchived: false,
    });

    const left = await rows<{ target_user_id: string; payload: Record<string, unknown> }>(
      "SELECT target_user_id::text, payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'conversation.left' ORDER BY target_user_id",
      room.id,
    );
    expect(left.map((r) => r.target_user_id)).toEqual([lead.userId, org.member.userId, org.guest.userId].sort());
    for (const row of left) expect(row.payload).toMatchObject({ conversationId: room.id, reason: "dissolved" });
    expect(await roster(room.id)).toEqual([]);
    for (const p of [lead, org.member, org.guest]) expect(await memberTuples(room.id, p.userId)).toEqual([]);
    const [flags] = await rows<{ dissolved_by: string; archived_by: string }>(
      "SELECT dissolved_by::text, archived_by::text FROM conversations WHERE id = $1",
      room.id,
    );
    expect(flags).toEqual({ dissolved_by: org.admin.userId, archived_by: org.admin.userId });
  });

  test("D1x: dissolving an external group removes and tells the members of both orgs", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), lead, contact);
    const room = await json<{ id: string }>(await createExternalGroup(target(), lead, [org.member.userId, contact.userId]), 201);

    const socket = await connect(target(), contact);
    try {
      expect((await dissolve(target(), lead, room.id)).status).toBe(204);
      expect((await nextEvent(socket, "conversation.left", room.id)).data).toMatchObject({ conversationId: room.id, reason: "dissolved" });
    } finally {
      socket.close();
    }
    for (const p of [lead, org.member, contact]) {
      expect((await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: p.cookie })).status).toBe(404);
    }
    if (target().name !== "server") return;
    // Each removed row's tuple lives in that row's org, the contact's in the guest org.
    expect(await roster(room.id)).toEqual([]);
    for (const p of [lead, org.member, contact]) expect(await memberTuples(room.id, p.userId)).toEqual([]);
  });

  test("X1 (server): a send waiting for the counter row gets 404 once a dissolve commits under it", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    // The request is wrapped in an object: a bare promise returned from begin() would be awaited
    // inside the transaction and deadlock on the lock it holds.
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        const inFlight = send(target(), org.admin, room.id, { body: "late" });
        await Bun.sleep(500);
        await dissolveInTx(tx, room.id, org.member.userId);
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
    expect(await rows("SELECT 1 FROM messages WHERE conversation_id = $1", room.id)).toEqual([]);
  });

  test("X1b (server): an org admin's archive waiting for the counter row gets 404 once a dissolve commits", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, []);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        const inFlight = archive(org.admin, room.id);
        await Bun.sleep(500);
        await dissolveInTx(tx, room.id, org.member.userId);
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
    expect((await audits("conversation.archived", room.id)).map((a) => a.actor_id)).not.toContain(org.admin.userId);
  });

  test("X1c (server): a member added after the dissolve read the roster, reacting at that moment, does not deadlock it", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const late = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };
    const [aLocked, aRelease, bLocked, bStep] = [gate(), gate(), gate(), gate()];
    let waited = Number.NaN;
    await withDb((dbA) =>
      withDb(async (dbB) => {
        // A holds one roster row so the dissolve stops inside its roster lock, after the counter.
        const txA = dbA.begin(async (tx) => {
          await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${lead.userId} FOR SHARE`;
          aLocked.open();
          await aRelease.opened;
        });
        await aLocked.opened;
        const inFlight = dissolve(target(), org.admin, room.id);
        await Bun.sleep(300);
        // A new roster row commits behind the dissolve's roster read, as an add members that won its race would.
        await rows(
          "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) VALUES ($1, $2, $3, $4)",
          Bun.randomUUIDv7(),
          room.id,
          org.orgId,
          late.userId,
        );
        await tuple(org.orgId, room.id, "user", late.userId);
        // B is a reaction by the new member: it holds that member's roster row and next wants the
        // conversations row, as decision 10 orders a reaction.
        const txB = dbB.begin(async (tx) => {
          await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${late.userId} FOR SHARE`;
          bLocked.open();
          await bStep.opened;
          // The dissolve now waits on this roster row. It must not hold the conversations row while it waits.
          const started = performance.now();
          await tx`SELECT 1 FROM conversations WHERE id = ${room.id} FOR SHARE`;
          waited = performance.now() - started;
        });
        await bLocked.opened;
        aRelease.open();
        await txA;
        await Bun.sleep(300);
        bStep.open();
        await txB;
        expect((await inFlight).status).toBe(204);
      }),
    );
    expect(waited).toBeLessThan(500);
    // The dissolve's delete caught the row added after its roster read.
    expect(await roster(room.id)).toEqual([]);
    expect(await memberTuples(room.id, late.userId)).toEqual([]);
  });

  test("X2 (server): adding a member while a dissolve holds the roster lands nothing", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const outsider = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} ORDER BY id FOR UPDATE`;
        const inFlight = add(lead, room.id, [outsider.userId]);
        await Bun.sleep(500);
        await dissolveInTx(tx, room.id, lead.userId);
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
    expect(await roster(room.id)).toEqual([]);
    expect(await memberTuples(room.id, outsider.userId)).toEqual([]);
  });

  test("X3 (server): two dissolves at once give one 204, one 404 and one audit", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        const first = dissolve(target(), lead, room.id);
        await Bun.sleep(300);
        const second = dissolve(target(), org.admin, room.id);
        await Bun.sleep(300);
        return { pending: Promise.all([first, second]) };
      }),
    );
    const [first, second] = await pending;
    expect([first.status, second.status]).toEqual([204, 404]);
    expect((await second.json()).error.code).toBe("not_found");
    expect((await audits("conversation.dissolved", room.id)).map((a) => a.actor_id)).toEqual([lead.userId]);
    expect(await target().fixtures.conversationDissolve(room.id)).toMatchObject({ dissolvedBy: lead.userId });
  });

  /** A channel whose owner is deactivated behind the API: still owner, no longer eligible. */
  async function ownerless(org: Awaited<ReturnType<typeof orgWithRoles>>): Promise<{ id: string; solo: Person }> {
    const solo = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), solo, [org.guest.userId]);
    await target().fixtures.setMembership(org.orgId, solo.userId, { deactivated: true });
    return { id: room.id, solo };
  }

  test("X4 (server): assign-owner waiting on its target's membership row is refused once that target's deactivation commits", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await ownerless(org);
    const heir = await person(target(), "member", org.orgId);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM org_members WHERE org_id = ${org.orgId} AND user_id = ${heir.userId} FOR NO KEY UPDATE`;
        const inFlight = assignOwner(target(), org.admin, room.id, { userId: heir.userId });
        await Bun.sleep(500);
        await tx`UPDATE org_members SET deactivated_at = now() WHERE org_id = ${org.orgId} AND user_id = ${heir.userId}`;
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("conflict");
    expect(await roster(room.id)).toEqual(
      [
        { user_id: room.solo.userId, role: "owner" },
        { user_id: org.guest.userId, role: "member" },
      ].sort((x, y) => x.user_id.localeCompare(y.user_id)),
    );
    expect(await audits("conversation.owner_assigned", room.id)).toEqual([]);
  });

  test("X4b (server): an assign-owner that locked its target first ends with the owner handed over by the deactivation", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await ownerless(org);
    const heir = await person(target(), "member", org.orgId);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        // Assign-owner takes the counter and its target's membership row, then waits here for the roster.
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} ORDER BY id FOR SHARE`;
        const assigning = assignOwner(target(), org.admin, room.id, { userId: heir.userId });
        await Bun.sleep(400);
        // The deactivation waits on the membership row the assign-owner holds.
        const deactivating = deactivate(org.owner, heir);
        await Bun.sleep(400);
        return { pending: Promise.all([assigning, deactivating]) };
      }),
    );
    const [assigned, deactivated] = await pending;
    expect(assigned.status).toBe(204);
    expect(deactivated.status).toBe(200);
    const after = await roster(room.id);
    expect(after.find((r) => r.user_id === heir.userId)).toEqual({ user_id: heir.userId, role: "member" });
    expect(after.filter((r) => r.role === "owner")).toEqual([]);
    expect(await audits("conversation.owner_assigned", room.id)).toHaveLength(1);
  });

  test("X5 (server): a dissolve never waits on the owner's membership row", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    await withDb((db) =>
      db.begin(async (tx) => {
        // A deactivation of the owner holds the owner's membership row first.
        await tx`SELECT 1 FROM org_members WHERE org_id = ${org.orgId} AND user_id = ${lead.userId} FOR NO KEY UPDATE`;
        const res = await within(dissolve(target(), org.admin, room.id), 5_000);
        expect(res === "timeout" ? "timeout" : res.status).toBe(204);
      }),
    );
    expect((await deactivate(org.admin, lead)).status).toBe(200);
    expect(await ownerTransfers(room.id)).toEqual([]);
    expect(await audits("conversation.owner_transferred", room.id)).toEqual([]);
  });

  test("X5b (server): an owner's deactivation waiting on the roster finds the dissolved channel empty and skips it", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} ORDER BY id FOR UPDATE`;
        const inFlight = deactivate(org.admin, lead);
        await Bun.sleep(500);
        await dissolveInTx(tx, room.id, org.admin.userId);
        return { pending: inFlight };
      }),
    );
    expect((await pending).status).toBe(200);
    expect(await roster(room.id)).toEqual([]);
    expect(await ownerTransfers(room.id)).toEqual([]);
    expect(await audits("conversation.owner_transferred", room.id)).toEqual([]);
  });

  test("X6 (server): two restores at once give two 204s and one audit", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    await say(target(), lead, room.id, "before");
    expect((await dissolve(target(), lead, room.id)).status).toBe(204);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        const first = restore(target(), org.admin, room.id);
        await Bun.sleep(300);
        const second = restore(target(), org.owner, room.id);
        await Bun.sleep(300);
        return { pending: Promise.all([first, second]) };
      }),
    );
    expect((await pending).map((r) => r.status)).toEqual([204, 204]);
    expect((await audits("conversation.restored", room.id)).map((a) => a.actor_id)).toEqual([org.admin.userId]);
    expect(await target().fixtures.conversationDissolve(room.id)).toEqual({ dissolvedAt: null, dissolvedBy: null });
    expect(await rows("SELECT 1 FROM messages WHERE conversation_id = $1", room.id)).not.toEqual([]);
  });
});
