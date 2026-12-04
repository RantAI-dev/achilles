// W2-10 acceptance: archive racing the writes it must stop. Server only: each test holds a row lock
// in its own transaction to force one interleaving, then checks that no request acts on a state it
// did not lock.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { allPages, api, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, type Member, rows, say, send } from "./chat-fixtures.ts";
import { react } from "./chat-w2-actions.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  const archive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
  const leave = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/leave`, { cookie: who.cookie });
  const add = (who: Person, id: string, userIds: string[]) =>
    api(target(), "POST", `/v1/conversations/${id}/members`, { cookie: who.cookie, body: { userIds } });
  const archiveAudits = (conversationId: string) =>
    rows<{ actor_id: string | null }>(
      "SELECT actor_id FROM audit_logs WHERE action = 'conversation.archived' AND object_id = $1",
      conversationId,
    );
  const archivedBy = async (conversationId: string) =>
    (await rows<{ archived_by: string | null }>("SELECT archived_by FROM conversations WHERE id = $1", conversationId))[0].archived_by;
  const rosterIds = async (who: Person, id: string) =>
    (await allPages<Member>(target(), who.cookie, `/v1/conversations/${id}/members`)).map((m) => m.userId);

  async function withDb<T>(run: (db: InstanceType<typeof import("bun").SQL>) => Promise<T>): Promise<T> {
    const { SQL } = await import("bun");
    const db = new SQL(process.env.TEST_DATABASE_URL as string);
    try {
      return await run(db);
    } finally {
      await db.close();
    }
  }

  test("R1 (server): a send waiting for the counter row sees an archive that committed under it", async () => {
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
        // An archive commits while it holds the counter row, as the archive route does.
        await tx`UPDATE conversations SET archived_at = now(), archived_by = ${org.member.userId} WHERE id = ${room.id}`;
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("conversation_archived");
    expect(await rows("SELECT 1 FROM messages WHERE conversation_id = $1", room.id)).toEqual([]);
  });

  test("R2 (server): a reaction that passed its pre-check before the archive is refused once it gets its locks", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "react to me");
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM messages WHERE id = ${msg.id} FOR UPDATE`;
        const inFlight = react(target(), org.admin, room.id, msg.id, "👍");
        await Bun.sleep(500);
        await tx`UPDATE conversations SET archived_at = now(), archived_by = ${org.member.userId} WHERE id = ${room.id}`;
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("conversation_archived");
    expect(await rows("SELECT 1 FROM message_reactions WHERE message_id = $1", msg.id)).toEqual([]);
  });

  test("R3 (server): adding a member never lands after the adder's own leave archived the group", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        // The lead's leave holds its roster row, deletes it and auto-archives.
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${lead.userId} FOR UPDATE`;
        const inFlight = add(lead, room.id, [org.member.userId]);
        await Bun.sleep(500);
        await tx`DELETE FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${lead.userId}`;
        await tx`UPDATE conversations SET archived_at = now() WHERE id = ${room.id}`;
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(404);
    expect(await rows("SELECT 1 FROM conversation_members WHERE conversation_id = $1", room.id)).toEqual([]);
  });

  test("R3b (server): adding a member waits for an archive that holds the roster and is then refused", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const outsider = await person(target(), "member", org.orgId);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        // The archive route takes the counter row, then the roster, then updates the conversation.
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} ORDER BY id FOR UPDATE`;
        const inFlight = add(org.admin, room.id, [outsider.userId]);
        await Bun.sleep(500);
        await tx`UPDATE conversations SET archived_at = now(), archived_by = ${org.member.userId} WHERE id = ${room.id}`;
        return { pending: inFlight };
      }),
    );
    const res = await pending;
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("conversation_archived");
    expect(await rosterIds(org.member, room.id)).not.toContain(outsider.userId);
  });

  test("R4 (server): two archives at once give two 204s, one audit and one archiver", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    const { pending } = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${room.id} FOR UPDATE`;
        const first = archive(lead, room.id);
        await Bun.sleep(300);
        const second = archive(org.admin, room.id);
        await Bun.sleep(300);
        return { pending: Promise.all([first, second]) };
      }),
    );
    expect((await pending).map((r) => r.status)).toEqual([204, 204]);
    expect(await archiveAudits(room.id)).toEqual([{ actor_id: lead.userId }]);
    expect(await archivedBy(room.id)).toBe(lead.userId);
  });

  test("R5 (server): a manual archive and the last leave agree on who archived the group, whichever wins", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);

    // The leave queues first: the system archives, and the org admin's archive is a no-op.
    const leaveFirst = await createChannel(target(), lead, []);
    const a = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${leaveFirst.id} FOR UPDATE`;
        const left = leave(lead, leaveFirst.id);
        await Bun.sleep(300);
        const archived = archive(org.admin, leaveFirst.id);
        await Bun.sleep(300);
        return { pending: Promise.all([left, archived]) };
      }),
    );
    expect((await a.pending).map((r) => r.status)).toEqual([204, 204]);
    expect(await archivedBy(leaveFirst.id)).toBeNull();
    expect(await archiveAudits(leaveFirst.id)).toEqual([{ actor_id: null }]);

    // The archive queues first: the org admin archives, and the leave keeps that.
    const archiveFirst = await createChannel(target(), lead, []);
    const b = await withDb((db) =>
      db.begin(async (tx) => {
        await tx`SELECT 1 FROM chat_channel_counters WHERE conversation_id = ${archiveFirst.id} FOR UPDATE`;
        const archived = archive(org.admin, archiveFirst.id);
        await Bun.sleep(300);
        const left = leave(lead, archiveFirst.id);
        await Bun.sleep(300);
        return { pending: Promise.all([archived, left]) };
      }),
    );
    expect((await b.pending).map((r) => r.status)).toEqual([204, 204]);
    expect(await archivedBy(archiveFirst.id)).toBe(org.admin.userId);
    expect(await archiveAudits(archiveFirst.id)).toEqual([{ actor_id: org.admin.userId }]);
  });
});
