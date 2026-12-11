// W2-11 acceptance: dissolve a group chat, restore it, and assign an owner to a group nobody can run.
// Runs on the server and the demo transport. The admin list is in chat-w2-dissolve-admin, and the
// races and audit metadata (server only) in chat-w2-dissolve-races.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, deactivateInDb, invitedPerson, json, orgWithRoles, person, type Person, signIn } from "./org-fixtures.ts";
import {
  createChannel,
  deliverSentinel,
  externalPair,
  getConversation,
  INSTANT,
  listAll,
  markRead,
  type Member,
  type Message,
  messagesPage,
  openDm,
  readyBlob,
  say,
  send,
} from "./chat-fixtures.ts";
import { getMessage, messageOk, nextEvent, pin, pinsPage, react, reply, repliesPage, seen, unpin, unreact } from "./chat-w2-actions.ts";
import { ackBuzz, buzz, buzzOk, listBuzzes, pendingBuzzes, sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { adminList, assignOwner, auditCount, dissolve, restore } from "./chat-w2-dissolve-actions.ts";
import { connectContacts, createExternalGroup, leaveConversation } from "./chat-w2-pr3b-actions.ts";
import { listAllNotifications, unreadCount, waitForNotifications } from "./notify-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

const NIL = "00000000-0000-0000-0000-000000000000";

describeContract("chat", (target) => {
  const archive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
  const unarchive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/unarchive`, { cookie: who.cookie });
  const setRole = (who: Person, id: string, userId: string, role: string) =>
    api(target(), "PATCH", `/v1/conversations/${id}/members/${userId}`, { cookie: who.cookie, body: { role } });
  const deactivate = (admin: Person, who: Person) =>
    api(target(), "POST", `/v1/admin/users/${who.userId}/deactivate`, { cookie: admin.cookie });
  const reactivate = (admin: Person, who: Person) =>
    api(target(), "POST", `/v1/admin/users/${who.userId}/reactivate`, { cookie: admin.cookie });
  const dissolved = (id: string) => target().fixtures.conversationDissolve(id);
  const archived = (id: string) => target().fixtures.conversationArchive(id);
  const roles = async (who: Person, id: string) =>
    Object.fromEntries((await allPages<Member>(target(), who.cookie, `/v1/conversations/${id}/members`)).map((m) => [m.userId, m.role]));
  const notFound = (res: Response | Promise<Response>) => Promise.resolve(res).then((r) => expectErrorEnvelope(r, "not_found"));

  /** A channel owned by a plain org member, with a second member and a guest. */
  async function group() {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId, org.guest.userId]);
    return { org, lead, room };
  }

  test("D1: the owner dissolves; every member is removed, told why, and loses the group, which stays archived", async () => {
    const { org, lead, room } = await group();
    const sent = await sendWithMentions(target(), lead, room.id, { body: "@member look", mentionUserIds: [org.member.userId] });
    expect(sent.status).toBe(201);
    const [note] = await waitForNotifications(target(), org.member, (l) => l.length === 1);
    expect(note.isRestricted).toBe(false);
    const unreadBefore = await unreadCount(target(), org.member);
    const sockets = await Promise.all([connect(target(), lead), connect(target(), org.member), connect(target(), org.guest)]);
    try {
      const res = await dissolve(target(), lead, room.id);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      for (const socket of sockets) {
        const left = await nextEvent(socket, "conversation.left", room.id);
        expect(left.tenantId).toBe(org.orgId);
        expect(left.data).toEqual({ conversationId: room.id, reason: "dissolved" });
      }
    } finally {
      for (const socket of sockets) socket.close();
    }

    for (const who of [lead, org.member, org.guest]) {
      await notFound(api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: who.cookie }));
      await notFound(messagesPage(target(), who, room.id));
      await notFound(api(target(), "GET", `/v1/conversations/${room.id}/members`, { cookie: who.cookie }));
      expect((await listAll(target(), who)).map((c) => c.id)).not.toContain(room.id);
    }
    const state = await dissolved(room.id);
    expect(state.dissolvedAt).toMatch(INSTANT);
    expect(state.dissolvedBy).toBe(lead.userId);
    // Dissolving an active group archives it too, by the same person.
    expect((await archived(room.id)).archivedBy).toBe(lead.userId);
    expect(await auditCount(target(), org.orgId, "conversation.dissolved")).toBe(1);

    // The mention stays, restricted like any notification its recipient can no longer open.
    const [after] = await listAllNotifications(target(), org.member);
    expect(after).toMatchObject({ id: note.id, isRestricted: true, actorId: null, target: null, preview: null });
    expect(JSON.stringify(after)).not.toContain(room.id);
    // W2-14: the count follows visibility, so the restricted mention no longer counts.
    expect(await unreadCount(target(), org.member)).toBe(unreadBefore - 1);
  });

  test("D2: the owner or an org admin of the channel's org may dissolve; nobody else may", async () => {
    const { org, lead, room } = await group();
    await json(await setRole(lead, room.id, org.member.userId, "admin"), 200);
    await expectErrorEnvelope(await dissolve(target(), org.member, room.id), "permission_denied");
    await expectErrorEnvelope(await dissolve(target(), org.guest, room.id), "permission_denied");
    const plain = await person(target(), "member", org.orgId);
    await json(await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: lead.cookie, body: { userIds: [plain.userId] } }), 200);
    await expectErrorEnvelope(await dissolve(target(), plain, room.id), "permission_denied");

    const other = await orgWithRoles(target());
    await notFound(dissolve(target(), other.admin, room.id));
    await notFound(dissolve(target(), other.owner, room.id));
    await notFound(dissolve(target(), await person(target(), "member", org.orgId), room.id));

    await expectErrorEnvelope(await dissolve(target(), lead, "not-a-uuid"), "invalid_request");
    await notFound(dissolve(target(), lead, NIL));
    await expectErrorEnvelope(await dissolve(target(), lead, room.id, { reason: "tidy" }), "invalid_request");
    await expectErrorEnvelope(await dissolve(target(), lead, room.id, []), "invalid_request");
    expect((await dissolved(room.id)).dissolvedAt).toBeNull();

    // An org admin who is not a member may dissolve a channel of their own org.
    expect((await dissolve(target(), org.admin, room.id, {})).status).toBe(204);
    expect((await dissolved(room.id)).dissolvedBy).toBe(org.admin.userId);
    const second = await createChannel(target(), lead, [org.member.userId]);
    expect((await dissolve(target(), org.owner, second.id)).status).toBe(204);

    // Direct conversations cannot be dissolved, and an org admin outside one learns nothing about it.
    const dm = await json<{ id: string }>(await openDm(target(), lead, "dm", org.member.userId), 201);
    await expectErrorEnvelope(await dissolve(target(), lead, dm.id), "conflict");
    await notFound(dissolve(target(), org.admin, dm.id));
    const [a, b] = await externalPair(target());
    const ext = await json<{ id: string }>(await openDm(target(), a, "ext_dm", b.userId), 201);
    await expectErrorEnvelope(await dissolve(target(), a, ext.id), "conflict");
    await notFound(dissolve(target(), await person(target(), "admin", a.orgId), ext.id));
    expect(await auditCount(target(), org.orgId, "conversation.dissolved")).toBe(2);
  });

  test("D3: after a dissolve every conversation route is 404, for former members and org admins alike", async () => {
    const { org, lead, room } = await group();
    const blob = await readyBlob(target(), lead);
    const said = await json<Message>(await send(target(), lead, room.id, { body: "with file", attachmentIds: [blob.id] }), 201);
    const pinned = await say(target(), lead, room.id, "pinned");
    expect((await pin(target(), lead, room.id, pinned.id)).status).toBe(200);
    expect((await react(target(), org.member, room.id, said.id, "👍")).status).toBe(200);
    await buzzOk(target(), lead, room.id, said.id, { recipientIds: [org.member.userId] });
    expect((await json<{ data: { buzzId: string }[] }>(await pendingBuzzes(target(), org.member), 200)).data).toHaveLength(1);
    expect((await dissolve(target(), lead, room.id)).status).toBe(204);

    const m = org.member;
    const id = room.id;
    const path = (rest: string) => `/v1/conversations/${id}${rest}`;
    await notFound(getMessage(target(), m, id, said.id));
    await notFound(repliesPage(target(), m, id, said.id));
    await notFound(pinsPage(target(), m, id));
    await notFound(listBuzzes(target(), m, id, said.id));
    await notFound(api(target(), "GET", path(`/attachments/${blob.id}/download`), { cookie: m.cookie }));
    await notFound(send(target(), m, id, { body: "still here?" }));
    await notFound(reply(target(), m, id, said.id, "a reply"));
    await notFound(react(target(), m, id, said.id, "🎉"));
    await notFound(unreact(target(), m, id, said.id, "👍"));
    await notFound(pin(target(), lead, id, said.id));
    await notFound(unpin(target(), lead, id, pinned.id));
    await notFound(buzz(target(), lead, id, said.id, { isAll: true }));
    await notFound(ackBuzz(target(), m, id, said.id));
    await notFound(markRead(target(), m, id, said.seq));
    await notFound(api(target(), "POST", path("/leave"), { cookie: m.cookie }));
    await notFound(api(target(), "POST", path("/leave"), { cookie: org.guest.cookie }));
    await notFound(api(target(), "DELETE", path(`/members/${org.guest.userId}`), { cookie: lead.cookie }));
    await notFound(setRole(lead, id, m.userId, "admin"));
    await notFound(api(target(), "POST", path("/transfer-ownership"), { cookie: lead.cookie, body: { userId: m.userId } }));
    await notFound(api(target(), "POST", path("/members"), { cookie: lead.cookie, body: { userIds: [org.admin.userId] } }));
    for (const who of [lead, org.admin, org.owner]) {
      await notFound(archive(who, id));
      await notFound(unarchive(who, id));
      await notFound(dissolve(target(), who, id));
    }
    expect((await json<{ data: { conversationId: string }[] }>(await pendingBuzzes(target(), m), 200)).data).toEqual([]);
    expect(await auditCount(target(), org.orgId, "conversation.dissolved")).toBe(1);
  });

  test("D4: dissolving an archived group keeps who archived it; after a restore it is archived and orphaned", async () => {
    const { org, lead, room } = await group();
    expect((await archive(lead, room.id)).status).toBe(204);
    const before = await archived(room.id);
    const watcher = await connect(target(), org.member);
    try {
      expect((await dissolve(target(), org.admin, room.id)).status).toBe(204);
      expect((await nextEvent(watcher, "conversation.left", room.id)).data).toEqual({ conversationId: room.id, reason: "dissolved" });
    } finally {
      watcher.close();
    }
    expect(await archived(room.id)).toEqual(before);
    expect((await dissolved(room.id)).dissolvedBy).toBe(org.admin.userId);

    expect((await restore(target(), org.admin, room.id)).status).toBe(204);
    expect(await dissolved(room.id)).toEqual({ dissolvedAt: null, dissolvedBy: null });
    expect(await archived(room.id)).toEqual(before);
    const row = (await adminList(target(), org.admin, "archived")).find((r) => r.id === room.id);
    expect(row).toMatchObject({ state: "archived", isOrphaned: true, memberCount: 0, ownerId: null, archivedBy: lead.userId, dissolvedAt: null });
    expect((await adminList(target(), org.admin, "orphaned")).find((r) => r.id === room.id)?.state).toBe("orphaned");
    expect((await adminList(target(), org.admin, "dissolved")).map((r) => r.id)).not.toContain(room.id);
  });

  test("R1: restore, assign yourself and unarchive: the whole history comes back, and only to the new owner", async () => {
    const { org, lead, room } = await group();
    const root = await say(target(), lead, room.id, "root");
    expect((await reply(target(), org.member, room.id, root.id, "a reply")).status).toBe(201);
    expect((await react(target(), org.member, room.id, root.id, "👍")).status).toBe(200);
    expect((await pin(target(), lead, room.id, root.id)).status).toBe(200);
    const last = await say(target(), lead, room.id, "last");
    expect((await dissolve(target(), lead, room.id)).status).toBe(204);

    expect((await restore(target(), org.admin, room.id, {})).status).toBe(204);
    await notFound(api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: lead.cookie }));
    await notFound(api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: org.member.cookie }));
    expect((await assignOwner(target(), org.admin, room.id, { userId: org.admin.userId })).status).toBe(204);

    const seenByAdmin = await getConversation(target(), org.admin, room.id);
    expect(seenByAdmin.memberCount).toBe(1);
    expect(seenByAdmin.archivedAt).toMatch(INSTANT);
    // The new owner starts with nothing unread.
    expect(seenByAdmin.unreadCount).toBe(0);
    expect(seenByAdmin.lastReadSeq).toBe(seenByAdmin.lastSeq);
    const history = await json<{ data: Message[] }>(await messagesPage(target(), org.admin, room.id), 200);
    expect(history.data.map((m) => m.id)).toEqual(expect.arrayContaining([root.id, last.id]));
    const kept = await messageOk(target(), org.admin, room.id, root.id);
    expect(kept.replyCount).toBe(1);
    expect(kept.reactions.map((r) => r.emoji)).toEqual(["👍"]);
    expect((await json<{ data: Message[] }>(await pinsPage(target(), org.admin, room.id), 200)).data.map((m) => m.id)).toEqual([root.id]);

    expect((await unarchive(org.admin, room.id)).status).toBe(204);
    expect((await send(target(), org.admin, room.id, { body: "back" })).status).toBe(201);
    await notFound(api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: org.member.cookie }));
    expect(await auditCount(target(), org.orgId, "conversation.restored")).toBe(1);
    expect(await auditCount(target(), org.orgId, "conversation.owner_assigned")).toBe(1);
  });

  test("R2: restore is for org admins of the channel's org; anything not dissolved is a no-op", async () => {
    const { org, lead, room } = await group();
    expect((await restore(target(), org.admin, room.id)).status).toBe(204);
    expect((await archive(lead, room.id)).status).toBe(204);
    const before = await archived(room.id);
    expect((await restore(target(), org.owner, room.id)).status).toBe(204);
    expect(await archived(room.id)).toEqual(before);
    expect(await auditCount(target(), org.orgId, "conversation.restored")).toBe(0);

    expect((await dissolve(target(), lead, room.id)).status).toBe(204);
    // The body is checked before the role, as on /v1/admin/users.
    await expectErrorEnvelope(await restore(target(), org.member, room.id, { force: true }), "invalid_request");
    await expectErrorEnvelope(await restore(target(), org.member, room.id), "permission_denied");
    await expectErrorEnvelope(await restore(target(), org.guest, room.id), "permission_denied");
    await expectErrorEnvelope(await restore(target(), lead, room.id), "permission_denied");
    const other = await orgWithRoles(target());
    await notFound(restore(target(), other.admin, room.id));
    await expectErrorEnvelope(await restore(target(), org.admin, "not-a-uuid"), "invalid_request");
    await expectErrorEnvelope(await restore(target(), org.admin, room.id, []), "invalid_request");
    await notFound(restore(target(), org.admin, NIL));
    await notFound(restore(target(), org.admin, Bun.randomUUIDv7()));
    const dm = await json<{ id: string }>(await openDm(target(), lead, "dm", org.member.userId), 201);
    await notFound(restore(target(), org.admin, dm.id));
    expect((await dissolved(room.id)).dissolvedBy).toBe(lead.userId);
    expect(await auditCount(target(), org.orgId, "conversation.restored")).toBe(0);
  });

  test("O1: an org admin assigns themselves owner of a group its last member left, and can then unarchive it", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await say(target(), lead, room.id, "alone");
    expect((await api(target(), "POST", `/v1/conversations/${room.id}/leave`, { cookie: lead.cookie })).status).toBe(204);
    await expectErrorEnvelope(await unarchive(org.admin, room.id), "conflict");

    const socket = await connect(target(), org.admin);
    try {
      expect((await assignOwner(target(), org.admin, room.id, { userId: org.admin.userId })).status).toBe(204);
      expect((await nextEvent(socket, "conversation.members_added", room.id)).data).toEqual({ conversationId: room.id, userIds: [org.admin.userId] });
      expect((await nextEvent(socket, "conversation.owner_transferred", room.id)).data).toEqual({
        conversationId: room.id,
        fromUserId: null,
        toUserId: org.admin.userId,
        reason: "assigned",
      });
    } finally {
      socket.close();
    }
    expect(await roles(org.admin, room.id)).toEqual({ [org.admin.userId]: "owner" });
    expect(await auditCount(target(), org.orgId, "conversation.owner_assigned")).toBe(1);
    expect((await unarchive(org.admin, room.id)).status).toBe(204);
    expect((await send(target(), org.admin, room.id, { body: "running again" })).status).toBe(201);
  });

  test("O2: a group left without an owner by a deactivation gets one of its members as owner", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const second = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [second.userId]);
    // With `second` deactivated too, nobody is eligible to take over, so the hook leaves no owner.
    expect((await deactivate(org.admin, second)).status).toBe(200);
    expect((await deactivate(org.admin, lead)).status).toBe(200);
    expect((await reactivate(org.admin, second)).status).toBe(200);
    // Deactivation revoked the session; sign in again.
    second.cookie = await signIn(target(), second.email);
    expect(await roles(second, room.id)).toEqual({ [lead.userId]: "member", [second.userId]: "member" });
    const updatedAt = async () =>
      (await json<{ updatedAt: string }>(await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: second.cookie }), 200)).updatedAt;
    const before = await updatedAt();

    const socket = await connect(target(), second);
    try {
      expect((await assignOwner(target(), org.admin, room.id, { userId: second.userId })).status).toBe(204);
      expect((await nextEvent(socket, "conversation.owner_transferred", room.id)).data).toEqual({
        conversationId: room.id,
        fromUserId: null,
        toUserId: second.userId,
        reason: "assigned",
      });
      await deliverSentinel(target(), second, socket);
      expect(seen(socket, "conversation.members_added", room.id)).toEqual([]);
    } finally {
      socket.close();
    }
    expect(await roles(second, room.id)).toEqual({ [lead.userId]: "member", [second.userId]: "owner" });
    // Assigning an owner writes roster rows only, never the conversation row.
    expect(await updatedAt()).toBe(before);
    // Assigning someone else does not add the admin.
    await notFound(api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: org.admin.cookie }));
  });

  test("O4: a member whose roster row is in a guest org cannot be assigned owner of an external group", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    // The contact comes first: the contacts endpoint refuses a pair that already shares an org.
    const both = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), lead, both);
    const room = await json<{ id: string }>(await createExternalGroup(target(), lead, [both.userId]), 201);
    // Joining the host org later leaves the roster row in the guest org, which never holds a role.
    await target().fixtures.addMembership(org.orgId, both.userId, "member");
    expect((await leaveConversation(target(), lead, room.id)).status).toBe(204);

    await expectErrorEnvelope(await assignOwner(target(), org.admin, room.id, { userId: both.userId }), "conflict");
    expect(await auditCount(target(), org.orgId, "conversation.owner_assigned")).toBe(0);
    expect((await assignOwner(target(), org.admin, room.id, { userId: org.admin.userId })).status).toBe(204);
  });

  test("O2b: an owner who can no longer run the group is replaced and drops to member", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId]);
    // Deactivated behind the API, so no hand-over ran and the owner is still the owner.
    await deactivateInDb(target(), org.orgId, lead.userId);
    const socket = await connect(target(), org.member);
    try {
      expect((await assignOwner(target(), org.admin, room.id, { userId: org.member.userId })).status).toBe(204);
      expect((await nextEvent(socket, "conversation.owner_transferred", room.id)).data).toEqual({
        conversationId: room.id,
        fromUserId: lead.userId,
        toUserId: org.member.userId,
        reason: "assigned",
      });
    } finally {
      socket.close();
    }
    expect(await roles(org.member, room.id)).toEqual({ [lead.userId]: "member", [org.member.userId]: "owner" });
  });

  test("O3: assign-owner refuses ineligible targets, groups with an owner who can run them, and dissolved groups", async () => {
    const { org, lead, room } = await group();
    // The target already owns it: nothing to do, checked before the group's own owner rule.
    expect((await assignOwner(target(), org.admin, room.id, { userId: lead.userId })).status).toBe(204);
    // The group has an owner who can run it.
    await expectErrorEnvelope(await assignOwner(target(), org.admin, room.id, { userId: org.member.userId }), "conflict");
    await expectErrorEnvelope(await assignOwner(target(), org.member, room.id, { userId: org.member.userId }), "permission_denied");
    await expectErrorEnvelope(await assignOwner(target(), org.guest, room.id, { userId: org.guest.userId }), "permission_denied");
    const other = await orgWithRoles(target());
    await notFound(assignOwner(target(), other.admin, room.id, { userId: other.admin.userId }));
    await expectErrorEnvelope(await assignOwner(target(), org.admin, "not-a-uuid", { userId: lead.userId }), "invalid_request");
    for (const body of [{}, { userId: "nope" }, { userId: lead.userId, role: "owner" }, []]) {
      await expectErrorEnvelope(await assignOwner(target(), org.admin, room.id, body), "invalid_request");
    }
    await notFound(assignOwner(target(), org.admin, Bun.randomUUIDv7(), { userId: lead.userId }));
    const dm = await json<{ id: string }>(await openDm(target(), lead, "dm", org.member.userId), 201);
    await notFound(assignOwner(target(), org.admin, dm.id, { userId: org.admin.userId }));

    // A group without an owner: its only other member is a guest.
    const solo = await person(target(), "member", org.orgId);
    const ownerless = await createChannel(target(), solo, [org.guest.userId]);
    expect((await deactivate(org.admin, solo)).status).toBe(200);
    const gone = await person(target(), "member", org.orgId);
    expect((await deactivate(org.admin, gone)).status).toBe(200);
    const invited = await invitedPerson(target(), org.orgId);
    for (const userId of [org.guest.userId, gone.userId, invited.userId]) {
      await expectErrorEnvelope(await assignOwner(target(), org.admin, ownerless.id, { userId }), "conflict");
    }
    await notFound(assignOwner(target(), org.admin, ownerless.id, { userId: Bun.randomUUIDv7() }));
    await notFound(assignOwner(target(), org.admin, ownerless.id, { userId: other.member.userId }));
    expect(await roles(org.guest, ownerless.id)).toEqual({ [solo.userId]: "member", [org.guest.userId]: "member" });

    // A dissolved group must be restored first, whoever the target is.
    expect((await dissolve(target(), lead, room.id)).status).toBe(204);
    await expectErrorEnvelope(await assignOwner(target(), org.admin, room.id, { userId: org.admin.userId }), "conflict");
    await expectErrorEnvelope(await assignOwner(target(), org.admin, room.id, { userId: Bun.randomUUIDv7() }), "conflict");
    expect(await auditCount(target(), org.orgId, "conversation.owner_assigned")).toBe(0);
  });
});
