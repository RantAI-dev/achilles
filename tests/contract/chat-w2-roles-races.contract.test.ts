// W2-9 acceptance: role writes that race each other. Server only: each test holds a row lock in its own
// transaction to force one interleaving, then checks that no request acts on a state it did not lock.
// Written by the lead after the first-pass review; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { allPages, api, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, type Member, rows } from "./chat-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  const roles = async (who: Person, id: string): Promise<Record<string, string>> =>
    Object.fromEntries(
      (await allPages<Member>(target(), who.cookie, `/v1/conversations/${id}/members`)).map((m) => [m.userId, m.role]),
    );
  const ownerAudits = (orgId: string, conversationId: string) =>
    rows<{ reason: string }>(
      "SELECT metadata->>'reason' AS reason FROM audit_logs WHERE org_id = $1 AND action = 'conversation.owner_transferred' AND object_id = $2",
      orgId,
      conversationId,
    );

  async function withDb<T>(run: (db: InstanceType<typeof import("bun").SQL>) => Promise<T>): Promise<T> {
    const { SQL } = await import("bun");
    const db = new SQL(process.env.TEST_DATABASE_URL as string);
    try {
      return await run(db);
    } finally {
      await db.close();
    }
  }

  test("R1 (server): an owner's hand-over to a successor who leaves at the same moment fails instead of leaving no owner", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.member.userId, org.admin.userId]);
    const { pending } = await withDb((db) =>
      // The request is wrapped in an object: a bare promise returned from begin() would be awaited
      // inside the transaction and deadlock on the lock it holds.
      db.begin(async (tx) => {
        // The successor's own leave is in flight: it holds its roster row and is about to delete it.
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${org.member.userId} FOR UPDATE`;
        const inFlight = api(target(), "POST", `/v1/conversations/${room.id}/leave`, {
          cookie: org.owner.cookie,
          body: { transferTo: org.member.userId },
        });
        await Bun.sleep(500);
        await tx`DELETE FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${org.member.userId}`;
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(404);
    expect(await roles(org.admin, room.id)).toEqual({ [org.owner.userId]: "owner", [org.admin.userId]: "member" });
    expect(await ownerAudits(org.orgId, room.id)).toEqual([]);
  });

  test("R2 (server): a deactivation that loses the race to a transfer leaves the new owner alone", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const heir = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: lead.cookie, body: { userIds: [org.admin.userId] } });
    await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: lead.cookie, body: { userIds: [heir.userId] } });
    // An admin who joined before the heir: a stale hand-over would try to make it a second owner.
    await api(target(), "PATCH", `/v1/conversations/${room.id}/members/${org.admin.userId}`, { cookie: lead.cookie, body: { role: "admin" } });

    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} ORDER BY id FOR UPDATE`;
        const inFlight = api(target(), "POST", `/v1/admin/users/${lead.userId}/deactivate`, { cookie: org.owner.cookie });
        await Bun.sleep(500);
        // The lead's transfer to the heir commits while the deactivation waits for the roster.
        await tx`UPDATE conversation_members SET role = 'admin' WHERE conversation_id = ${room.id} AND user_id = ${lead.userId}`;
        await tx`UPDATE conversation_members SET role = 'owner' WHERE conversation_id = ${room.id} AND user_id = ${heir.userId}`;
        return { pending: inFlight };
      }),
    );
    expect((await pending).status).toBe(200);
    expect(await roles(heir, room.id)).toEqual({
      [lead.userId]: "admin",
      [org.admin.userId]: "admin",
      [heir.userId]: "owner",
    });
    expect(await ownerAudits(org.orgId, room.id)).toEqual([]);
  });

  test("R3 (server): a transfer to someone being deactivated at the same moment is refused", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const heir = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.owner, [heir.userId, org.member.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        // The heir's deactivation has updated the membership row and not committed yet.
        await tx`UPDATE org_members SET deactivated_at = now() WHERE org_id = ${org.orgId} AND user_id = ${heir.userId}`;
        const inFlight = api(target(), "POST", `/v1/conversations/${room.id}/transfer-ownership`, {
          cookie: org.owner.cookie,
          body: { userId: heir.userId },
        });
        await Bun.sleep(500);
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await roles(org.owner, room.id))[org.owner.userId]).toBe("owner");
  });

  test("R4 (server): the hand-over passes over a successor whose own deactivation is in flight", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const sleeper = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: lead.cookie, body: { userIds: [sleeper.userId] } });
    await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: lead.cookie, body: { userIds: [org.member.userId] } });
    await api(target(), "PATCH", `/v1/conversations/${room.id}/members/${sleeper.userId}`, { cookie: lead.cookie, body: { role: "admin" } });

    await withDb((db) =>
      db.begin(async (tx) => {
        // The sleeper's deactivation has updated its membership row and not committed yet.
        await tx`UPDATE org_members SET deactivated_at = now() WHERE org_id = ${org.orgId} AND user_id = ${sleeper.userId}`;
        const res = await api(target(), "POST", `/v1/admin/users/${lead.userId}/deactivate`, { cookie: org.owner.cookie });
        expect(res.status).toBe(200);
      }),
    );
    const after = await roles(org.member, room.id);
    expect(after[org.member.userId]).toBe("owner");
    expect(after[sleeper.userId]).toBe("admin");
  });

  test("R5 (server): a transfer that waits on its target's membership row never deadlocks with the deactivation's roster lock", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const heir = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.member, [heir.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        // A deactivation holds the heir's membership row first, then takes the roster in its hand-over.
        await tx`SELECT 1 FROM org_members WHERE org_id = ${org.orgId} AND user_id = ${heir.userId} FOR NO KEY UPDATE`;
        const inFlight = api(target(), "POST", `/v1/conversations/${room.id}/transfer-ownership`, {
          cookie: org.member.cookie,
          body: { userId: heir.userId },
        });
        await Bun.sleep(500);
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} ORDER BY id FOR UPDATE`;
        return { pending: inFlight };
      }),
    );
    expect((await pending).status).toBe(204);
    expect((await roles(heir, room.id))[heir.userId]).toBe("owner");
  });

  test("R6 (server): a removal waits for the counter row, so a send in flight never targets someone removed before it", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.member.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        // A send holds the counter row while it writes its targeted rows.
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        const inFlight = api(target(), "DELETE", `/v1/conversations/${room.id}/members/${org.member.userId}`, {
          cookie: org.owner.cookie,
        });
        await Bun.sleep(500);
        const still = await rows("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2", room.id, org.member.userId);
        expect(still).toHaveLength(1);
        return { pending: inFlight };
      }),
    );
    expect((await pending).status).toBe(204);
  });
});

