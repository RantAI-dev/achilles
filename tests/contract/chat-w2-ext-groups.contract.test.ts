// W2-1 acceptance (PR3b): external groups, their roster rules, and the member-change routes that
// run in them (behaviours E1-E15). Runs on the server and the demo transport. Written before the
// build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  type Conversation,
  createChannel,
  externalPair,
  fields,
  listAll,
  openDm,
  rows,
  say,
} from "./chat-fixtures.ts";
import { type ChatEvent, messageOk, nextEvent } from "./chat-w2-actions.ts";
import {
  addMembers,
  connectContacts,
  createConversation,
  createExternalGroup,
  displayNameOf,
  expectFieldSet,
  leaveConversation,
  membersOf,
  removeMember,
  systemMessages,
} from "./chat-w2-pr3b-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  test("E1: a member creates an external group with a colleague and an accepted contact", async () => {
    const org = await orgWithRoles(target());
    const colleague = await person(target(), "member", org.orgId);
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);

    const res = await createExternalGroup(target(), org.member, [colleague.userId, contact.userId]);
    const room = await json<Conversation>(res, 201);
    expect(room).toMatchObject({
      kind: "channel",
      isExternal: true,
      hasExternalGuests: true,
      memberCount: 3,
      createdBy: org.member.userId,
    });
  });

  test("E2: the contact sees the group in its list, and the creator's org members are external to it", async () => {
    const org = await orgWithRoles(target());
    const colleague = await person(target(), "member", org.orgId);
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [colleague.userId, contact.userId]), 201);

    expect((await listAll(target(), contact)).map((c) => c.id)).toContain(room.id);
    const members = await membersOf(target(), contact, room.id);
    const byId = new Map(members.map((m) => [m.userId, m]));
    expect(byId.get(org.member.userId)?.isExternal).toBe(true);
    expect(byId.get(colleague.userId)?.isExternal).toBe(true);
    expect(byId.get(contact.userId)?.isExternal).toBe(false);
  });

  test("E3: a non-contact from another org, a guest of the caller's org, and a string isExternal are 400", async () => {
    const org = await orgWithRoles(target());
    const stranger = await person(target(), "member", await target().fixtures.createOrg());

    await expectFieldSet(await createExternalGroup(target(), org.member, [stranger.userId]), ["/memberIds/0"]);
    await expectFieldSet(await createExternalGroup(target(), org.member, [org.guest.userId]), ["/memberIds/0"]);
    await expectFieldSet(
      await createConversation(target(), org.member, { kind: "channel", name: "string flag", isExternal: "yes", memberIds: [] }),
      ["/isExternal"],
    );
  });

  test("E4: a guest cannot create an external group", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    await expectErrorEnvelope(await createExternalGroup(target(), org.guest, [contact.userId]), "permission_denied");
  });

  test("E5: a user who is both a member of the caller's org and the caller's contact joins in the caller's org", async () => {
    const org = await orgWithRoles(target());
    // The contact comes first: the contacts endpoint refuses a pair that already shares an org.
    const both = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, both);
    await target().fixtures.addMembership(org.orgId, both.userId, "member");

    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [both.userId]), 201);
    const member = (await membersOf(target(), org.member, room.id)).find((m) => m.userId === both.userId);
    expect(member?.isExternal).toBe(false);
  });

  test("E6: the external member adds a colleague; every member gets a members_added system message", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    const colleague = await person(target(), "member", contact.orgId);
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);

    const hostSock = await connect(target(), org.member);
    const contactSock = await connect(target(), contact);
    const colleagueSock = await connect(target(), colleague);
    try {
      expect((await addMembers(target(), contact, room.id, { userIds: [colleague.userId] })).status).toBe(200);
      for (const sock of [hostSock, contactSock, colleagueSock]) {
        const ev = await nextEvent(sock, "message.created", room.id);
        const msg = ev.data.message as { kind: string; body: string; system: unknown };
        expect(msg.kind).toBe("system");
        expect(msg.system).toEqual({ type: "members_added", actorId: contact.userId, userIds: [colleague.userId] });
      }
    } finally {
      hostSock.close();
      contactSock.close();
      colleagueSock.close();
    }
  });

  test("E7: the external member adding a host-org member who is not their contact is 400 on /userIds/0", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);

    await expectFieldSet(await addMembers(target(), contact, room.id, { userIds: [org.admin.userId] }), ["/userIds/0"]);
  });

  test("E8: a third-org contact joins only through the host or an org already in the group", async () => {
    const org = await orgWithRoles(target());
    const second = await person(target(), "member", await target().fixtures.createOrg());
    const third = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, second);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [second.userId]), 201);

    // The second org's member has a contact in a third org, but neither the host nor the third org is in the group.
    await connectContacts(target(), second, third);
    await expectFieldSet(await addMembers(target(), second, room.id, { userIds: [third.userId] }), ["/userIds/0"]);

    // The host adds the same third-org person as its own contact.
    await connectContacts(target(), org.member, third);
    expect((await addMembers(target(), org.member, room.id, { userIds: [third.userId] })).status).toBe(200);
  });

  test("E9: route 7 on an internal channel still refuses a contact", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const internal = await createChannel(target(), org.member, []);
    await expectErrorEnvelope(await addMembers(target(), org.member, internal.id, { userIds: [contact.userId] }), "invalid_request");
  });

  test("E10: the creator removes the external member; the removed user is told, then loses the group", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId, org.admin.userId]), 201);

    const removedSock = await connect(target(), contact);
    const adminSock = await connect(target(), org.admin);
    const creatorSock = await connect(target(), org.member);
    try {
      expect((await removeMember(target(), org.member, room.id, contact.userId)).status).toBe(204);

      const left: ChatEvent = await nextEvent(removedSock, "conversation.left", room.id);
      expect(left.data).toEqual({ conversationId: room.id, reason: "removed" });
      await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: contact.cookie }), "not_found");

      const removed = await nextEvent(adminSock, "conversation.members_removed", room.id);
      expect(removed.data).toEqual({ conversationId: room.id, userIds: [contact.userId] });
      const notice = await nextEvent(adminSock, "message.created", room.id);
      const msg = notice.data.message as { kind: string; system: unknown };
      expect(msg.kind).toBe("system");
      expect(msg.system).toEqual({ type: "member_removed", actorId: org.member.userId, userIds: [contact.userId] });
      await nextEvent(creatorSock, "message.created", room.id);
    } finally {
      removedSock.close();
      adminSock.close();
      creatorSock.close();
    }
  });

  test("E11: route 25 checks run in order: malformed id, kind, role, target roster, self, target org", async () => {
    const org = await orgWithRoles(target());
    const b = await person(target(), "member", await target().fixtures.createOrg());
    const bAdmin = await person(target(), "admin", b.orgId);
    const b2 = await person(target(), "member", b.orgId);
    for (const who of [b, bAdmin, b2]) await connectContacts(target(), org.owner, who);
    // The owner creates the group, so org.member (a plain member of the host) is a non-creator.
    const room = await json<Conversation>(
      await createExternalGroup(target(), org.owner, [org.member.userId, org.admin.userId, b.userId, bAdmin.userId, b2.userId]),
      201,
    );

    const malformed = await removeMember(target(), org.owner, room.id, "not-a-uuid");
    expect(malformed.status).toBe(400);
    expect(new Set(await fields(malformed))).toEqual(new Set(["userId"]));

    // An internal channel follows the W2-9 roles: its creator owns it and may remove a member.
    const internal = await createChannel(target(), org.owner, [org.member.userId]);
    expect((await removeMember(target(), org.owner, internal.id, org.member.userId)).status).toBe(204);
    const dm = await json<Conversation>(await openDm(target(), org.owner, "dm", org.member.userId), 201);
    await expectErrorEnvelope(await removeMember(target(), org.owner, dm.id, org.member.userId), "conflict");
    const [x, y] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), x, "ext_dm", y.userId), 201);
    await expectErrorEnvelope(await removeMember(target(), x, ext.id, y.userId), "conflict");

    const stranger = await person(target(), "member", await target().fixtures.createOrg());
    await expectErrorEnvelope(await removeMember(target(), org.owner, room.id, stranger.userId), "not_found");
    await expectErrorEnvelope(await removeMember(target(), org.owner, room.id, org.owner.userId), "conflict");

    // A plain member of the host holds no group role and is not an admin of the org b joined in.
    await expectErrorEnvelope(await removeMember(target(), org.member, room.id, b2.userId), "permission_denied");
    // A host org admin without a group role gets no bypass.
    await expectErrorEnvelope(await removeMember(target(), org.admin, room.id, b2.userId), "permission_denied");
    // An admin of b's org may not remove a host member.
    await expectErrorEnvelope(await removeMember(target(), bAdmin, room.id, org.member.userId), "permission_denied");
    // An admin of b's org removes a member who joined in that same org.
    expect((await removeMember(target(), bAdmin, room.id, b2.userId)).status).toBe(204);
    // The group owner removes a member of another org.
    expect((await removeMember(target(), org.owner, room.id, b.userId)).status).toBe(204);
  });

  test("E12: leaving an external group writes a member_left system message for the remaining members", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId, org.admin.userId]), 201);
    const leaverName = await displayNameOf(target(), org.member, room.id, contact.userId);

    const adminSock = await connect(target(), org.admin);
    try {
      expect((await leaveConversation(target(), contact, room.id)).status).toBe(204);
      const ev = await nextEvent(adminSock, "message.created", room.id);
      const msg = ev.data.message as { kind: string; body: string; system: unknown };
      expect(msg.kind).toBe("system");
      expect(msg.body).toBe(`${leaverName} left.`);
      expect(msg.system).toEqual({ type: "member_left", actorId: contact.userId, userIds: [contact.userId] });
      const stored = await systemMessages(target(), org.admin, room.id);
      expect(stored.map((m) => m.system?.type)).toEqual(["member_left"]);
    } finally {
      adminSock.close();
    }
  });

  test("E13: ext_dm is external without guests; an internal channel is not external", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    expect(ext).toMatchObject({ kind: "ext_dm", isExternal: true, hasExternalGuests: false });

    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    expect(room.isExternal).toBe(false);
  });

  test("E14: a guest of either org never sees the external group and gets 404 on it", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);
    const contactGuest = await person(target(), "guest", contact.orgId);

    for (const guest of [org.guest, contactGuest]) {
      expect((await listAll(target(), guest)).map((c) => c.id)).not.toContain(room.id);
      await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${room.id}`, { cookie: guest.cookie }), "not_found");
    }
  });

  test("E15: a message.created frame to a member of each org carries that member's tenantId", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);

    const hostSock = await connect(target(), org.member);
    const contactSock = await connect(target(), contact);
    try {
      const msg = await say(target(), org.member, room.id, "hello across orgs");
      const hostEv = await nextEvent(hostSock, "message.created", room.id, msg.id);
      const contactEv = await nextEvent(contactSock, "message.created", room.id, msg.id);
      expect(hostEv.tenantId).toBe(org.orgId);
      expect(contactEv.tenantId).toBe(contact.orgId);
      expect(await messageOk(target(), contact, room.id, msg.id)).toMatchObject({ kind: "text" });
    } finally {
      hostSock.close();
      contactSock.close();
    }
  });

  test("E16 (server): a removal and a leave each store one system row, in seq order", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId, org.admin.userId]), 201);
    expect((await removeMember(target(), org.member, room.id, contact.userId)).status).toBe(204);
    expect((await leaveConversation(target(), org.admin, room.id)).status).toBe(204);
    const stored = await rows<{ kind: string; seq: number }>(
      "SELECT kind, seq::int AS seq FROM messages WHERE conversation_id = $1 AND kind = 'system' ORDER BY seq",
      room.id,
    );
    expect(stored.length).toBe(2);
    expect(stored[0].seq).toBeLessThan(stored[1].seq);
  });
});
