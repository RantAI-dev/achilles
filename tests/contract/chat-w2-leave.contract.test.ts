// W2-1 acceptance (PR1): leaving a channel, and the leave and deactivation events (plan behaviours
// 5-10 and 13). Runs on the server and the demo transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { EVIL_ORIGIN, freshIp } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, type Person } from "./org-fixtures.ts";
import {
  type Conversation,
  createChannel,
  getConversation,
  listAll,
  markRead,
  messagesPage,
  openDm,
  readyBlob,
  rows,
  say,
  send,
} from "./chat-fixtures.ts";
import { connect, type Frame, type Socket } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

interface ChatEvent {
  type: string;
  tenantId: string;
  data: Record<string, unknown>;
}

const isEvent = (type: string, conversationId: string) => (f: Frame) =>
  f.type === "event" &&
  (f.event as ChatEvent).type === type &&
  (f.event as ChatEvent).data.conversationId === conversationId;

async function nextEvent(socket: Socket, type: string, conversationId: string): Promise<ChatEvent> {
  return (await socket.next(isEvent(type, conversationId), 5000)).event as ChatEvent;
}

describeContract("chat", (target) => {
  const leave = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/leave`, { cookie: who.cookie });

  test("L1: after leaving, every route on the channel is 404 and the list omits it", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const blob = await readyBlob(target(), org.member);
    await json(await send(target(), org.member, room.id, { body: "file", attachmentIds: [blob.id] }), 201);

    const res = await leave(org.admin, room.id);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");

    const a = org.admin;
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: a.cookie }), "not_found");
    await expectErrorEnvelope(await messagesPage(target(), a, room.id), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${room.id}/members`, { cookie: a.cookie }), "not_found");
    await expectErrorEnvelope(await send(target(), a, room.id, { body: "still here?" }), "not_found");
    await expectErrorEnvelope(await markRead(target(), a, room.id, 1), "not_found");
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/conversations/${room.id}/attachments/${blob.id}/download`, { cookie: a.cookie }),
      "not_found",
    );
    await expectErrorEnvelope(await leave(a, room.id), "not_found");
    expect((await listAll(target(), a)).map((c) => c.id)).not.toContain(room.id);

    const stayed = await getConversation(target(), org.member, room.id);
    expect(stayed.memberCount).toBe(1);
  });

  test("L2: the leaver gets conversation.left and no later messages; the others get members_removed", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    const sentinelRoom = await createChannel(target(), org.member, [org.admin.userId]);
    const leaver = await connect(target(), org.admin);
    const stayer = await connect(target(), org.guest);
    try {
      expect((await leave(org.admin, room.id)).status).toBe(204);
      const left = await nextEvent(leaver, "conversation.left", room.id);
      expect(left.tenantId).toBe(org.orgId);
      expect(left.data).toEqual({ conversationId: room.id, reason: "left" });
      const removed = await nextEvent(stayer, "conversation.members_removed", room.id);
      expect(removed.data).toEqual({ conversationId: room.id, userIds: [org.admin.userId] });

      await say(target(), org.member, room.id, "after you left");
      await say(target(), org.member, sentinelRoom.id, "sentinel");
      await nextEvent(leaver, "message.created", sentinelRoom.id);
      expect(leaver.frames.filter(isEvent("message.created", room.id))).toEqual([]);
      // The leaver is not told about its own removal as a roster change.
      expect(leaver.frames.filter(isEvent("conversation.members_removed", room.id))).toEqual([]);
    } finally {
      leaver.close();
      stayer.close();
    }
  });

  test("L3: leave checks access before kind: a dm is 404 for a non-member and 409 for a member", async () => {
    const org = await orgWithRoles(target());
    const dm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    await expectErrorEnvelope(await leave(org.owner, dm.id), "not_found");
    await expectErrorEnvelope(await leave(org.member, dm.id), "conflict");
    expect((await getConversation(target(), org.member, dm.id)).id).toBe(dm.id);
  });

  test("L4: a guest leaves a channel and, re-added, sees the history again", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.guest.userId]);
    await say(target(), org.member, room.id, "before");
    expect((await leave(org.guest, room.id)).status).toBe(204);
    expect((await listAll(target(), org.guest)).map((c) => c.id)).not.toContain(room.id);

    await json(
      await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: org.member.cookie, body: { userIds: [org.guest.userId] } }),
      200,
    );
    expect((await listAll(target(), org.guest)).map((c) => c.id)).toContain(room.id);
    const page = await json<{ data: { body: string }[] }>(await messagesPage(target(), org.guest, room.id), 200);
    expect(page.data.map((m) => m.body)).toEqual(["before"]);
  });

  test("L5: leave rejects a bad Origin with 403 and a malformed id with 400", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const evil = await target().fetch(`/v1/conversations/${room.id}/leave`, {
      method: "POST",
      headers: { origin: EVIL_ORIGIN, cookie: `achilles_session=${org.admin.cookie}`, "x-forwarded-for": freshIp() },
    });
    expect(evil.status).toBe(403);
    expect((await leave(org.admin, "not-a-uuid")).status).toBe(400);
    expect((await getConversation(target(), org.admin, room.id)).id).toBe(room.id);
  });

  test("L6: deactivating and reactivating a member emits member_updated only to people who share a conversation", async () => {
    const org = await orgWithRoles(target());
    const shared = await createChannel(target(), org.owner, [org.member.userId, org.guest.userId]);
    const unrelated = await createChannel(target(), org.owner, [org.admin.userId]);
    const peer = await connect(target(), org.guest);
    const bystander = await connect(target(), org.admin);
    try {
      await json(await api(target(), "POST", `/v1/admin/users/${org.member.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
      const off = await nextEvent(peer, "conversation.member_updated", shared.id);
      expect(off.data).toEqual({ conversationId: shared.id, userId: org.member.userId, isActive: false });

      await json(await api(target(), "POST", `/v1/admin/users/${org.member.userId}/reactivate`, { cookie: org.owner.cookie }), 200);
      const on = await nextEvent(peer, "conversation.member_updated", shared.id);
      expect(on.data).toEqual({ conversationId: shared.id, userId: org.member.userId, isActive: true });

      await say(target(), org.owner, unrelated.id, "sentinel");
      await nextEvent(bystander, "message.created", unrelated.id);
      expect(bystander.frames.filter((f) => JSON.stringify(f).includes("conversation.member_updated"))).toEqual([]);
    } finally {
      peer.close();
      bystander.close();
    }
  });

  test("L7 (server): leave deletes the roster row and tuples, audits, and writes targeted outbox rows", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.guest.userId]);
    expect((await leave(org.guest, room.id)).status).toBe(204);
    expect(await rows("SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2", room.id, org.guest.userId)).toEqual([]);
    expect(
      await rows(
        "SELECT 1 FROM permission_tuples WHERE object_type = 'conversation' AND object_id = $1 AND subject_id = $2",
        room.id,
        org.guest.userId,
      ),
    ).toEqual([]);
    const audits = await rows<{ action: string }>(
      "SELECT action FROM audit_logs WHERE org_id = $1 AND actor_id = $2 AND action IN ('conversation.member_left', 'permission.revoked') ORDER BY action",
      org.orgId,
      org.guest.userId,
    );
    expect(audits.map((a) => a.action)).toEqual(["conversation.member_left", "permission.revoked"]);
    const outbox = await rows<{ event_type: string; target_user_id: string | null }>(
      "SELECT event_type, target_user_id::text FROM outbox_events WHERE aggregate_id = $1 AND event_type IN ('conversation.left', 'conversation.members_removed') ORDER BY event_type",
      room.id,
    );
    expect(outbox).toEqual([
      { event_type: "conversation.left", target_user_id: org.guest.userId },
      { event_type: "conversation.members_removed", target_user_id: null },
    ]);
  });

  test("L8 (server): a send that races a leave cannot post after the leave commits", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    // Hold the leaver's roster row so the send blocks on its cursor update, then commit the delete.
    const { SQL } = await import("bun");
    const db = new SQL(process.env.TEST_DATABASE_URL as string);
    try {
      // The send is wrapped in an object: a bare promise returned from begin() would be awaited
      // inside the transaction and deadlock on the lock it holds.
      const { pending } = await db.begin(async (tx) => {
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${org.admin.userId} FOR UPDATE`;
        const inFlight = send(target(), org.admin, room.id, { body: "racing" });
        await Bun.sleep(500);
        await tx`DELETE FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${org.admin.userId}`;
        await tx`DELETE FROM permission_tuples WHERE object_type = 'conversation' AND object_id = ${room.id} AND subject_id = ${org.admin.userId}`;
        return { pending: inFlight };
      });
      await expectErrorEnvelope(await pending, "not_found");
    } finally {
      await db.close();
    }
    expect(await rows("SELECT 1 FROM messages WHERE conversation_id = $1 AND body = 'racing'", room.id)).toEqual([]);
  });
});
