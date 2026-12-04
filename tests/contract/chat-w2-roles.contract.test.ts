// W2-9 acceptance: group roles (owner, admin, member), member removal, role changes, ownership
// transfer, the owner's leave rule and auto-transfer on deactivation. Runs on the server and the
// demo transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { EVIL_ORIGIN, freshIp } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, getConversation, listAll, type Member, openDm, rows, say } from "./chat-fixtures.ts";
import { connect, type Frame, type Socket } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

type GroupRole = "owner" | "admin" | "member";
type RoleMember = Member & { role: GroupRole };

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
  const members = (who: Person, id: string) => allPages<RoleMember>(target(), who.cookie, `/v1/conversations/${id}/members`);
  const roles = async (who: Person, id: string): Promise<Record<string, GroupRole>> =>
    Object.fromEntries((await members(who, id)).map((m) => [m.userId, m.role]));
  const add = async (who: Person, id: string, userIds: string[]) =>
    json(await api(target(), "POST", `/v1/conversations/${id}/members`, { cookie: who.cookie, body: { userIds } }), 200);
  const remove = (who: Person, id: string, userId: string) =>
    api(target(), "DELETE", `/v1/conversations/${id}/members/${userId}`, { cookie: who.cookie });
  const setRole = (who: Person, id: string, userId: string, role: unknown) =>
    api(target(), "PATCH", `/v1/conversations/${id}/members/${userId}`, { cookie: who.cookie, body: { role } });
  const transfer = (who: Person, id: string, userId: unknown) =>
    api(target(), "POST", `/v1/conversations/${id}/transfer-ownership`, { cookie: who.cookie, body: { userId } });
  const leave = (who: Person, id: string, body?: unknown) =>
    api(target(), "POST", `/v1/conversations/${id}/leave`, { cookie: who.cookie, body });
  const deactivate = async (admin: Person, userId: string) =>
    json(await api(target(), "POST", `/v1/admin/users/${userId}/deactivate`, { cookie: admin.cookie }), 200);

  test("G1: the creator is the owner, everyone else is a member, and a dm has only members", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    expect(await roles(org.guest, room.id)).toEqual({
      [org.member.userId]: "owner",
      [org.admin.userId]: "member",
      [org.guest.userId]: "member",
    });
    await add(org.admin, room.id, [org.owner.userId]);
    expect((await roles(org.member, room.id))[org.owner.userId]).toBe("member");

    const dm = await json<{ id: string }>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    expect(Object.values(await roles(org.member, dm.id))).toEqual(["member", "member"]);
  });

  test("G2: only the owner promotes and demotes; the change is broadcast and audited", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId, org.guest.userId]);
    const watcher = await connect(target(), org.guest);
    try {
      const promoted = await json<RoleMember>(await setRole(org.member, room.id, org.admin.userId, "admin"), 200);
      expect(promoted.userId).toBe(org.admin.userId);
      expect(promoted.role).toBe("admin");
      const changed = await nextEvent(watcher, "conversation.member_role_changed", room.id);
      expect(changed.data).toEqual({ conversationId: room.id, userId: org.admin.userId, role: "admin" });
      expect(changed.tenantId).toBe(org.orgId);
    } finally {
      watcher.close();
    }

    // An admin is not the owner: it cannot change roles, not even its own.
    await expectErrorEnvelope(await setRole(org.admin, room.id, org.owner.userId, "admin"), "permission_denied");
    await expectErrorEnvelope(await setRole(org.admin, room.id, org.admin.userId, "member"), "permission_denied");
    await expectErrorEnvelope(await setRole(org.owner, room.id, org.owner.userId, "admin"), "permission_denied");
    await expectErrorEnvelope(await setRole(org.guest, room.id, org.owner.userId, "admin"), "permission_denied");

    const demoted = await json<RoleMember>(await setRole(org.member, room.id, org.admin.userId, "member"), 200);
    expect(demoted.role).toBe("member");
    expect(await roles(org.member, room.id)).toEqual({
      [org.member.userId]: "owner",
      [org.admin.userId]: "member",
      [org.owner.userId]: "member",
      [org.guest.userId]: "member",
    });
    expect((await auditActions(target(), org.orgId)).filter((a) => a === "conversation.role_changed")).toHaveLength(2);
  });

  test("G3: role changes refuse guests, the owner itself, 'owner' as a role and non-roster targets", async () => {
    const org = await orgWithRoles(target());
    const outsider = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    await expectErrorEnvelope(await setRole(org.member, room.id, org.guest.userId, "admin"), "conflict");
    await expectErrorEnvelope(await setRole(org.member, room.id, org.member.userId, "member"), "conflict");
    await expectErrorEnvelope(await setRole(org.member, room.id, org.admin.userId, "owner"), "invalid_request");
    await expectErrorEnvelope(await setRole(org.member, room.id, org.admin.userId, "boss"), "invalid_request");
    await expectErrorEnvelope(await setRole(org.member, room.id, outsider.userId, "admin"), "not_found");
    // A caller outside the roster learns nothing, whatever it asks.
    await expectErrorEnvelope(await setRole(outsider, room.id, org.admin.userId, "admin"), "not_found");
    expect((await setRole(org.member, room.id, "not-a-uuid", "admin")).status).toBe(400);
    expect((await roles(org.member, room.id))[org.guest.userId]).toBe("member");
  });

  test("G4: an admin removes a member; the removed user gets conversation.left 'removed' and loses access", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.admin.userId, org.member.userId, org.guest.userId]);
    await json(await setRole(org.owner, room.id, org.admin.userId, "admin"), 200);
    const removed = await connect(target(), org.member);
    const stayer = await connect(target(), org.guest);
    try {
      const res = await remove(org.admin, room.id, org.member.userId);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      const left = await nextEvent(removed, "conversation.left", room.id);
      expect(left.data).toEqual({ conversationId: room.id, reason: "removed" });
      const gone = await nextEvent(stayer, "conversation.members_removed", room.id);
      expect(gone.data).toEqual({ conversationId: room.id, userIds: [org.member.userId] });
    } finally {
      removed.close();
      stayer.close();
    }
    await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: org.member.cookie }), "not_found");
    expect((await listAll(target(), org.member)).map((c) => c.id)).not.toContain(room.id);
    expect((await getConversation(target(), org.owner, room.id)).memberCount).toBe(3);
    expect(await auditActions(target(), org.orgId)).toContain("conversation.member_removed");
  });

  test("G5: removal rules: an admin cannot remove the owner or another admin; members and guests cannot remove", async () => {
    const org = await orgWithRoles(target());
    const admin2 = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.owner, [org.admin.userId, admin2.userId, org.member.userId, org.guest.userId]);
    await json(await setRole(org.owner, room.id, org.admin.userId, "admin"), 200);
    await json(await setRole(org.owner, room.id, admin2.userId, "admin"), 200);

    await expectErrorEnvelope(await remove(org.admin, room.id, org.owner.userId), "permission_denied");
    await expectErrorEnvelope(await remove(org.admin, room.id, admin2.userId), "permission_denied");
    await expectErrorEnvelope(await remove(org.member, room.id, org.guest.userId), "permission_denied");
    await expectErrorEnvelope(await remove(org.guest, room.id, org.member.userId), "permission_denied");
    // Removing yourself is leaving, which has its own route.
    await expectErrorEnvelope(await remove(org.admin, room.id, org.admin.userId), "conflict");

    // An admin removes a guest; the owner removes an admin.
    expect((await remove(org.admin, room.id, org.guest.userId)).status).toBe(204);
    expect((await remove(org.owner, room.id, admin2.userId)).status).toBe(204);
    expect(Object.keys(await roles(org.owner, room.id)).sort()).toEqual([org.admin.userId, org.member.userId, org.owner.userId].sort());
  });

  test("G6: removal checks access first: a non-member or another org gets 404, a dm gets 409, a non-roster target 404", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const outsider = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.owner, [org.member.userId]);
    await expectErrorEnvelope(await remove(outsider, room.id, org.member.userId), "not_found");
    await expectErrorEnvelope(await remove(other.owner, room.id, org.member.userId), "not_found");
    await expectErrorEnvelope(await remove(org.owner, room.id, outsider.userId), "not_found");
    expect((await remove(org.owner, room.id, "not-a-uuid")).status).toBe(400);

    const dm = await json<{ id: string }>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    await expectErrorEnvelope(await remove(org.member, dm.id, org.admin.userId), "conflict");

    const evil = await target().fetch(`/v1/conversations/${room.id}/members/${org.member.userId}`, {
      method: "DELETE",
      headers: { origin: EVIL_ORIGIN, cookie: `achilles_session=${org.owner.cookie}`, "x-forwarded-for": freshIp() },
    });
    expect(evil.status).toBe(403);
    expect((await roles(org.owner, room.id))[org.member.userId]).toBe("member");
  });

  test("G7: the owner transfers ownership and becomes an admin; the event says 'manual'", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.admin.userId, org.member.userId]);
    const watcher = await connect(target(), org.member);
    try {
      const res = await transfer(org.owner, room.id, org.member.userId);
      expect(res.status).toBe(204);
      const moved = await nextEvent(watcher, "conversation.owner_transferred", room.id);
      expect(moved.data).toEqual({
        conversationId: room.id,
        fromUserId: org.owner.userId,
        toUserId: org.member.userId,
        reason: "manual",
      });
    } finally {
      watcher.close();
    }
    expect(await roles(org.admin, room.id)).toEqual({
      [org.owner.userId]: "admin",
      [org.admin.userId]: "member",
      [org.member.userId]: "owner",
    });
    expect(await auditActions(target(), org.orgId)).toContain("conversation.owner_transferred");
    // The former owner is now an admin, so it cannot transfer again.
    await expectErrorEnvelope(await transfer(org.owner, room.id, org.admin.userId), "permission_denied");
  });

  test("G8: transfer refuses non-owners, guests, deactivated members, yourself and non-roster targets", async () => {
    const org = await orgWithRoles(target());
    const sleeper = await person(target(), "member", org.orgId);
    const outsider = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.owner, [org.admin.userId, org.guest.userId, sleeper.userId]);
    await json(await setRole(org.owner, room.id, org.admin.userId, "admin"), 200);
    await deactivate(org.owner, sleeper.userId);

    await expectErrorEnvelope(await transfer(org.admin, room.id, org.admin.userId), "permission_denied");
    await expectErrorEnvelope(await transfer(org.guest, room.id, org.guest.userId), "permission_denied");
    await expectErrorEnvelope(await transfer(org.owner, room.id, org.guest.userId), "conflict");
    await expectErrorEnvelope(await transfer(org.owner, room.id, sleeper.userId), "conflict");
    await expectErrorEnvelope(await transfer(org.owner, room.id, org.owner.userId), "conflict");
    await expectErrorEnvelope(await transfer(org.owner, room.id, outsider.userId), "not_found");
    await expectErrorEnvelope(await transfer(outsider, room.id, org.admin.userId), "not_found");
    expect((await transfer(org.owner, room.id, "not-a-uuid")).status).toBe(400);
    expect((await roles(org.owner, room.id))[org.owner.userId]).toBe("owner");
  });

  test("G9: the owner cannot leave while others remain, but can hand over and leave in one call", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.admin.userId, org.member.userId]);
    await expectErrorEnvelope(await leave(org.owner, room.id), "owner_transfer_required");
    expect((await roles(org.owner, room.id))[org.owner.userId]).toBe("owner");

    // Only the owner may name a successor.
    await expectErrorEnvelope(await leave(org.member, room.id, { transferTo: org.admin.userId }), "permission_denied");
    expect((await roles(org.owner, room.id))[org.member.userId]).toBe("member");

    const watcher = await connect(target(), org.admin);
    try {
      expect((await leave(org.owner, room.id, { transferTo: org.member.userId })).status).toBe(204);
      const moved = await nextEvent(watcher, "conversation.owner_transferred", room.id);
      expect(moved.data).toEqual({
        conversationId: room.id,
        fromUserId: org.owner.userId,
        toUserId: org.member.userId,
        reason: "left",
      });
    } finally {
      watcher.close();
    }
    expect(await roles(org.admin, room.id)).toEqual({ [org.admin.userId]: "member", [org.member.userId]: "owner" });
  });

  test("G10: the last member leaves even as owner; an owner with only guests left may leave too", async () => {
    const org = await orgWithRoles(target());
    const alone = await createChannel(target(), org.owner, []);
    expect((await leave(org.owner, alone.id)).status).toBe(204);

    // Nobody else could take over, so the owner leaves and the group has no owner.
    const withGuest = await createChannel(target(), org.owner, [org.guest.userId]);
    expect((await leave(org.owner, withGuest.id)).status).toBe(204);
    expect(await roles(org.guest, withGuest.id)).toEqual({ [org.guest.userId]: "member" });

    // A guest always may leave.
    const room = await createChannel(target(), org.owner, [org.member.userId, org.guest.userId]);
    expect((await leave(org.guest, room.id)).status).toBe(204);
    // Naming a guest or a non-roster user as successor is refused like a transfer.
    const room2 = await createChannel(target(), org.owner, [org.member.userId, org.guest.userId]);
    await expectErrorEnvelope(await leave(org.owner, room2.id, { transferTo: org.guest.userId }), "conflict");
    await expectErrorEnvelope(await leave(org.owner, room2.id, { transferTo: org.admin.userId }), "not_found");
    await expectErrorEnvelope(await leave(org.owner, room2.id, { transferTo: "nope" }), "invalid_request");
  });

  test("G11: deactivating the owner hands the group to the oldest active admin", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const early = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await add(lead, room.id, [early.userId]);
    await add(lead, room.id, [org.member.userId]);
    await add(lead, room.id, [org.admin.userId]);
    // The admin joined after the member, but an admin outranks any member.
    await json(await setRole(lead, room.id, org.admin.userId, "admin"), 200);
    await json(await setRole(lead, room.id, org.member.userId, "admin"), 200);

    const watcher = await connect(target(), early);
    try {
      await deactivate(org.owner, lead.userId);
      const moved = await nextEvent(watcher, "conversation.owner_transferred", room.id);
      expect(moved.data).toEqual({
        conversationId: room.id,
        fromUserId: lead.userId,
        toUserId: org.member.userId,
        reason: "deactivated",
      });
    } finally {
      watcher.close();
    }
    const after = await roles(early, room.id);
    expect(after[org.member.userId]).toBe("owner");
    expect(after[lead.userId]).toBe("member");
    expect(after[org.admin.userId]).toBe("admin");
  });

  test("G12: with no admin, the oldest active internal member takes over, skipping guests and deactivated members", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const sleeper = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await add(lead, room.id, [org.guest.userId]);
    await add(lead, room.id, [sleeper.userId]);
    await add(lead, room.id, [org.member.userId]);
    await add(lead, room.id, [org.admin.userId]);
    await deactivate(org.owner, sleeper.userId);

    await deactivate(org.owner, lead.userId);
    const after = await roles(org.admin, room.id);
    expect(after[org.member.userId]).toBe("owner");
    expect(after[lead.userId]).toBe("member");
    expect(after[org.guest.userId]).toBe("member");
    expect(after[org.admin.userId]).toBe("member");
  });

  test("G13: when nobody can take over, the deactivated owner's group stays without an owner", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.guest.userId]);
    await deactivate(org.owner, lead.userId);
    expect(Object.values(await roles(org.guest, room.id))).toEqual(["member", "member"]);
    // A deactivated non-owner changes nothing.
    const room2 = await createChannel(target(), org.owner, [org.member.userId]);
    await deactivate(org.owner, org.member.userId);
    expect((await roles(org.owner, room2.id))[org.owner.userId]).toBe("owner");
    await say(target(), org.owner, room2.id, "still mine");
  });

  test("G14 (server): one owner per channel in SQL, and audits name the actor and both users", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.owner, [org.member.userId]);
    expect(await rows("SELECT role FROM conversation_members WHERE conversation_id = $1 AND role = 'owner'", room.id)).toHaveLength(1);
    await expect(rows("UPDATE conversation_members SET role = 'owner' WHERE conversation_id = $1", room.id)).rejects.toThrow();

    expect((await transfer(org.owner, room.id, org.member.userId)).status).toBe(204);
    const audit = await rows<{ actor_id: string; metadata: Record<string, string> }>(
      "SELECT actor_id::text, metadata FROM audit_logs WHERE org_id = $1 AND action = 'conversation.owner_transferred'",
      org.orgId,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_id).toBe(org.owner.userId);
    expect(audit[0].metadata).toMatchObject({
      conversationId: room.id,
      fromUserId: org.owner.userId,
      toUserId: org.member.userId,
      reason: "manual",
    });
  });

  test("G15 (server): the migration backfill picks the creator, else the oldest eligible member, else nobody", async () => {
    if (target().name !== "server") return;
    const sqlText = await Bun.file(new URL("../../migrations/20261205090000_chat_group_roles.sql", import.meta.url)).text();
    const backfill = sqlText.split("-- backfill:start")[1]?.split("-- backfill:end")[0];
    if (!backfill) throw new Error("the migration lost its backfill markers");

    const org = await orgWithRoles(target());
    const creatorStays = await createChannel(target(), org.owner, [org.member.userId]);
    const creatorGone = await createChannel(target(), org.admin, [org.guest.userId]);
    await add(org.admin, creatorGone.id, [org.member.userId]);
    await add(org.admin, creatorGone.id, [org.owner.userId]);
    const guestsOnly = await createChannel(target(), org.member, [org.guest.userId]);
    // Bun's SQL sends arrays as text, so pass the PostgreSQL array literal itself.
    const ids = `{${[creatorStays.id, creatorGone.id, guestsOnly.id].join(",")}}`;
    // Rewind the three channels to the pre-migration state: no roles, and two creators gone.
    await rows("UPDATE conversation_members SET role = 'member' WHERE conversation_id = ANY($1::uuid[])", ids);
    await rows("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2", creatorGone.id, org.admin.userId);
    await rows("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2", guestsOnly.id, org.member.userId);
    await rows(backfill);

    const owners = await rows<{ conversation_id: string; user_id: string }>(
      "SELECT conversation_id::text, user_id::text FROM conversation_members WHERE conversation_id = ANY($1::uuid[]) AND role = 'owner'",
      ids,
    );
    const byRoom = Object.fromEntries(owners.map((o) => [o.conversation_id, o.user_id]));
    expect(byRoom).toEqual({ [creatorStays.id]: org.owner.userId, [creatorGone.id]: org.member.userId });
  });
});
