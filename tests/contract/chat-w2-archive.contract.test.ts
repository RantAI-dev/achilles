// W2-10 acceptance: archive and unarchive a group chat, the read-only rule, auto-archive when the
// last member leaves, and the orphaned rule across deactivation. Runs on the server and the demo
// transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import {
  type Conversation,
  createChannel,
  deliverSentinel,
  externalPair,
  getConversation,
  INSTANT,
  key,
  markRead,
  type Member,
  type Message,
  messagesPage,
  openDm,
  rows,
  say,
  send,
} from "./chat-fixtures.ts";
import { nextEvent, pin, pinsPage, react, reply, seen, unpin, unreact } from "./chat-w2-actions.ts";
import { ackBuzz, buzz, buzzOk } from "./chat-w2-buzz-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  const archive = (who: Person, id: string, body?: unknown) =>
    api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie, body });
  const unarchive = (who: Person, id: string, body?: unknown) =>
    api(target(), "POST", `/v1/conversations/${id}/unarchive`, { cookie: who.cookie, body });
  const add = (who: Person, id: string, userIds: string[]) =>
    api(target(), "POST", `/v1/conversations/${id}/members`, { cookie: who.cookie, body: { userIds } });
  const setRole = (who: Person, id: string, userId: string, role: string) =>
    api(target(), "PATCH", `/v1/conversations/${id}/members/${userId}`, { cookie: who.cookie, body: { role } });
  const leave = (who: Person, id: string, body?: unknown) =>
    api(target(), "POST", `/v1/conversations/${id}/leave`, { cookie: who.cookie, body });
  const state = (id: string) => target().fixtures.conversationArchive(id);
  const archivedAudits = async (orgId: string) =>
    (await auditActions(target(), orgId)).filter((a) => a === "conversation.archived").length;
  const expectArchived = async (res: Response) => expectErrorEnvelope(res, "conversation_archived");

  /** A channel led by a plain org member, with a second member and a guest. */
  async function group() {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [org.member.userId, org.guest.userId]);
    return { org, lead, room };
  }

  test("A1: the owner archives and unarchives; members see the state and both events, and both are audited", async () => {
    const { org, lead, room } = await group();
    const watcher = await connect(target(), org.guest);
    try {
      expect(await getConversation(target(), lead, room.id)).toMatchObject({ archivedAt: null, archivedBy: null });

      expect((await archive(lead, room.id)).status).toBe(204);
      const archived = await nextEvent(watcher, "conversation.archived", room.id);
      expect(archived.tenantId).toBe(org.orgId);
      expect(Object.keys(archived.data).sort()).toEqual(["archivedAt", "archivedBy", "conversationId"]);
      expect(archived.data.archivedBy).toBe(lead.userId);
      expect(archived.data.archivedAt).toMatch(INSTANT);
      const seenByGuest = await getConversation(target(), org.guest, room.id);
      expect(seenByGuest.archivedAt).toBe(archived.data.archivedAt as string);
      expect(seenByGuest.archivedBy).toBe(lead.userId);
      expect((await allPages<Conversation>(target(), org.member.cookie, "/v1/conversations")).find((c) => c.id === room.id)?.archivedAt).toMatch(
        INSTANT,
      );

      expect((await unarchive(lead, room.id)).status).toBe(204);
      const restored = await nextEvent(watcher, "conversation.unarchived", room.id);
      expect(restored.data).toEqual({ conversationId: room.id, unarchivedBy: lead.userId });
      expect(await getConversation(target(), org.member, room.id)).toMatchObject({ archivedAt: null, archivedBy: null });

      const audits = await auditActions(target(), org.orgId);
      expect(audits).toContain("conversation.archived");
      expect(audits).toContain("conversation.unarchived");
    } finally {
      watcher.close();
    }
  });

  test("A2: a channel admin may archive; a plain member and a guest member may not", async () => {
    const { org, lead, room } = await group();
    expect((await archive(org.member, room.id)).status).toBe(403);
    await expectErrorEnvelope(await archive(org.guest, room.id), "permission_denied");
    expect((await getConversation(target(), lead, room.id)).archivedAt).toBeNull();

    await json(await setRole(lead, room.id, org.member.userId, "admin"), 200);
    expect((await archive(org.member, room.id)).status).toBe(204);
    await expectErrorEnvelope(await unarchive(org.guest, room.id), "permission_denied");
    expect((await unarchive(org.member, room.id)).status).toBe(204);
  });

  test("A3: an org admin may archive a channel of their own org without being a member; nobody else outside it may", async () => {
    const { org, lead, room } = await group();
    // org.admin and org.owner are org admins who are not on this roster.
    expect((await archive(org.admin, room.id)).status).toBe(204);
    expect((await getConversation(target(), lead, room.id)).archivedBy).toBe(org.admin.userId);
    expect((await unarchive(org.owner, room.id)).status).toBe(204);

    const other = await orgWithRoles(target());
    await expectErrorEnvelope(await archive(other.admin, room.id), "not_found");
    await expectErrorEnvelope(await archive(other.owner, room.id), "not_found");

    const outsider = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await archive(outsider, room.id), "not_found");
    await expectErrorEnvelope(await unarchive(outsider, room.id), "not_found");

    // An org admin gets no reach into a direct conversation they are not in.
    const dm = await json<{ id: string }>(await openDm(target(), lead, "dm", org.member.userId), 201);
    await expectErrorEnvelope(await archive(org.admin, dm.id), "not_found");
    expect((await getConversation(target(), lead, room.id)).archivedAt).toBeNull();
    // Nor into an external direct conversation of one of their members.
    const [a, b] = await externalPair(target());
    const ext = await json<{ id: string }>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const aOrgAdmin = await person(target(), "admin", a.orgId);
    await expectErrorEnvelope(await archive(aOrgAdmin, ext.id), "not_found");
  });

  test("A4: bad paths and bodies are 400; direct conversations cannot be archived", async () => {
    const { org, lead, room } = await group();
    await expectErrorEnvelope(await archive(lead, "not-a-uuid"), "invalid_request");
    await expectErrorEnvelope(await archive(lead, room.id, { reason: "tidy" }), "invalid_request");
    await expectErrorEnvelope(await archive(lead, room.id, []), "invalid_request");
    await expectErrorEnvelope(await archive(lead, room.id, "archive"), "invalid_request");
    await expectErrorEnvelope(await unarchive(lead, room.id, { force: true }), "invalid_request");
    expect((await archive(lead, room.id, {})).status).toBe(204);
    expect((await unarchive(lead, room.id, {})).status).toBe(204);

    const dm = await json<{ id: string }>(await openDm(target(), lead, "dm", org.member.userId), 201);
    await expectErrorEnvelope(await archive(lead, dm.id), "conflict");
    await expectErrorEnvelope(await unarchive(lead, dm.id), "conflict");

    const [a, b] = await externalPair(target());
    const ext = await json<{ id: string }>(await openDm(target(), a, "ext_dm", b.userId), 201);
    await expectErrorEnvelope(await archive(a, ext.id), "conflict");
  });

  test("A5: archiving twice and unarchiving an active group change nothing and emit nothing", async () => {
    const { org, lead, room } = await group();
    const watcher = await connect(target(), org.member);
    try {
      expect((await unarchive(lead, room.id)).status).toBe(204);
      expect((await archive(lead, room.id)).status).toBe(204);
      const first = await nextEvent(watcher, "conversation.archived", room.id);
      expect((await archive(org.admin, room.id)).status).toBe(204);
      expect((await getConversation(target(), lead, room.id)).archivedBy).toBe(lead.userId);
      expect((await getConversation(target(), lead, room.id)).archivedAt).toBe(first.data.archivedAt as string);
      expect((await unarchive(lead, room.id)).status).toBe(204);
      await nextEvent(watcher, "conversation.unarchived", room.id);
      // nextEvent took the first copy of each off the socket; a second copy would still be
      // buffered. The sentinel's frame proves the dispatcher has passed every earlier row
      // to this socket, so a duplicate would already be buffered too.
      const sentinel = await say(target(), lead, room.id, "sentinel");
      await nextEvent(watcher, "message.created", room.id, sentinel.id);
      expect(seen(watcher, "conversation.archived", room.id)).toEqual([]);
      expect(seen(watcher, "conversation.unarchived", room.id)).toEqual([]);
      expect(await archivedAudits(org.orgId)).toBe(1);
      expect((await auditActions(target(), org.orgId)).filter((a) => a === "conversation.unarchived")).toHaveLength(1);
    } finally {
      watcher.close();
    }
  });

  test("A6: an archived group refuses every write to its content, including would-be no-ops", async () => {
    const { org, lead, room } = await group();
    const said = await say(target(), lead, room.id, "before");
    const pinned = await say(target(), lead, room.id, "pinned before");
    expect((await pin(target(), lead, room.id, pinned.id)).status).toBe(200);
    expect((await react(target(), org.member, room.id, said.id, "👍")).status).toBe(200);
    expect((await archive(lead, room.id)).status).toBe(204);
    const outsider = await person(target(), "member", org.orgId);

    await expectArchived(await send(target(), org.member, room.id, { body: "after" }));
    await expectArchived(await send(target(), org.guest, room.id, { body: "guest after" }));
    await expectArchived(await reply(target(), org.member, room.id, said.id, "a reply"));
    await expectArchived(await react(target(), org.member, room.id, said.id, "🎉"));
    await expectArchived(await react(target(), org.member, room.id, said.id, "👍"));
    await expectArchived(await unreact(target(), org.member, room.id, said.id, "👍"));
    await expectArchived(await pin(target(), lead, room.id, said.id));
    await expectArchived(await pin(target(), lead, room.id, pinned.id));
    await expectArchived(await unpin(target(), lead, room.id, pinned.id));
    await expectArchived(await buzz(target(), lead, room.id, said.id, { isAll: true }));
    await expectArchived(await add(lead, room.id, [outsider.userId]));

    const history = await json<{ data: Message[] }>(await messagesPage(target(), lead, room.id), 200);
    expect(history.data.map((m) => m.body)).toEqual(["before", "pinned before"]);
    expect(history.data[0].reactions.map((r) => r.emoji)).toEqual(["👍"]);
    expect((await allPages<Member>(target(), lead.cookie, `/v1/conversations/${room.id}/members`)).map((m) => m.userId)).not.toContain(
      outsider.userId,
    );
    // A non-member still learns nothing: 404 before the archive rule.
    await expectErrorEnvelope(await send(target(), outsider, room.id, { body: "hi" }), "not_found");
  });

  test("A7: a retried send or buzz that committed before the archive still replays", async () => {
    const { org, lead, room } = await group();
    const sendKey = key();
    const first = await json<Message>(await send(target(), org.member, room.id, { body: "once" }, sendKey), 201);
    const own = await say(target(), lead, room.id, "buzz me");
    const buzzKey = key();
    const buzzed = await buzzOk(target(), lead, room.id, own.id, { isAll: true }, buzzKey);
    expect((await archive(lead, room.id)).status).toBe(204);

    const again = await json<Message>(await send(target(), org.member, room.id, { body: "once" }, sendKey), 201);
    expect(again.id).toBe(first.id);
    const rebuzzed = await buzzOk(target(), lead, room.id, own.id, { isAll: true }, buzzKey);
    expect(rebuzzed.id).toBe(buzzed.id);
    // A new key is a new write.
    await expectArchived(await send(target(), org.member, room.id, { body: "once" }));
  });

  test("A8: reading, read state, buzz acks, leaving and governance still work while archived", async () => {
    const { org, lead, room } = await group();
    const said = await say(target(), lead, room.id, "hello");
    await buzzOk(target(), lead, room.id, said.id, { isAll: true });
    const extra = await person(target(), "member", org.orgId);
    await json(await add(lead, room.id, [extra.userId]), 200);
    expect((await archive(lead, room.id)).status).toBe(204);

    expect((await messagesPage(target(), org.guest, room.id)).status).toBe(200);
    expect((await pinsPage(target(), org.guest, room.id)).status).toBe(200);
    expect((await api(target(), "GET", `/v1/conversations/${room.id}/messages/${said.id}`, { cookie: org.member.cookie })).status).toBe(200);
    expect((await markRead(target(), org.member, room.id, said.seq)).status).toBe(200);
    expect((await ackBuzz(target(), org.member, room.id, said.id)).status).toBe(200);

    expect((await json<Member>(await setRole(lead, room.id, org.member.userId, "admin"), 200)).role).toBe("admin");
    expect((await api(target(), "DELETE", `/v1/conversations/${room.id}/members/${extra.userId}`, { cookie: org.member.cookie })).status).toBe(
      204,
    );
    expect((await api(target(), "POST", `/v1/conversations/${room.id}/transfer-ownership`, { cookie: lead.cookie, body: { userId: org.member.userId } })).status).toBe(
      204,
    );
    expect((await leave(org.guest, room.id)).status).toBe(204);
    expect((await leave(lead, room.id)).status).toBe(204);

    const now = await getConversation(target(), org.member, room.id);
    expect(now.archivedBy).toBe(lead.userId);
    expect(now.archivedAt).toMatch(INSTANT);
  });

  test("A9: unarchiving makes the group writable again", async () => {
    const { org, lead, room } = await group();
    const said = await say(target(), lead, room.id, "before");
    expect((await archive(lead, room.id)).status).toBe(204);
    await expectArchived(await send(target(), org.member, room.id, { body: "blocked" }));
    expect((await unarchive(lead, room.id)).status).toBe(204);
    expect((await send(target(), org.member, room.id, { body: "after" })).status).toBe(201);
    expect((await react(target(), org.guest, room.id, said.id, "👍")).status).toBe(200);
    expect((await pin(target(), lead, room.id, said.id)).status).toBe(200);
  });

  test("A10: the last member leaving archives the group as the system; it cannot be unarchived while nobody can run it", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await say(target(), lead, room.id, "alone");
    expect((await leave(lead, room.id)).status).toBe(204);

    const after = await state(room.id);
    expect(after.archivedAt).toMatch(INSTANT);
    expect(after.archivedBy).toBeNull();
    expect(await archivedAudits(org.orgId)).toBe(1);
    if (target().name === "server") {
      const meta = await rows<{ actor_type: string; reason: string; user_id: string }>(
        "SELECT actor_type, metadata->>'reason' AS reason, metadata->>'userId' AS user_id FROM audit_logs \
         WHERE org_id = $1 AND action = 'conversation.archived' AND object_id = $2",
        org.orgId,
        room.id,
      );
      expect(meta).toEqual([{ actor_type: "system", reason: "last_member_left", user_id: lead.userId }]);
    }

    await expectErrorEnvelope(await unarchive(org.admin, room.id), "conflict");
    expect((await archive(org.admin, room.id)).status).toBe(204);
    expect(await state(room.id)).toEqual(after);
    expect(await archivedAudits(org.orgId)).toBe(1);

    // A group archived by hand keeps who archived it when its last member leaves.
    const kept = await createChannel(target(), lead, []);
    expect((await archive(lead, kept.id)).status).toBe(204);
    expect((await leave(lead, kept.id)).status).toBe(204);
    expect((await state(kept.id)).archivedBy).toBe(lead.userId);
    expect(await archivedAudits(org.orgId)).toBe(2);
  });

  test("A11: deactivating every eligible member keeps the roster and does not archive; reactivating one lets it be unarchived", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const second = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, [second.userId, org.guest.userId]);
    for (const who of [lead, second]) {
      expect((await api(target(), "POST", `/v1/admin/users/${who.userId}/deactivate`, { cookie: org.admin.cookie })).status).toBe(200);
    }
    expect(await state(room.id)).toEqual({ archivedAt: null, archivedBy: null });
    expect((await allPages<Member>(target(), org.guest.cookie, `/v1/conversations/${room.id}/members`)).map((m) => m.userId).sort()).toEqual(
      [lead.userId, second.userId, org.guest.userId].sort(),
    );
    expect((await send(target(), org.guest, room.id, { body: "anyone here?" })).status).toBe(201);

    // Orphaned: an org admin can archive it but not bring it back while nobody eligible is left.
    expect((await archive(org.admin, room.id)).status).toBe(204);
    await expectErrorEnvelope(await unarchive(org.admin, room.id), "conflict");
    expect((await api(target(), "POST", `/v1/admin/users/${second.userId}/reactivate`, { cookie: org.admin.cookie })).status).toBe(200);
    expect((await state(room.id)).archivedBy).toBe(org.admin.userId);
    expect((await unarchive(org.admin, room.id)).status).toBe(204);
    expect(await state(room.id)).toEqual({ archivedAt: null, archivedBy: null });
  });

  test("A12: archive events reach members only", async () => {
    const { org, lead, room } = await group();
    const other = await orgWithRoles(target());
    const member = await connect(target(), org.member);
    const outsider = await connect(target(), org.owner);
    const stranger = await connect(target(), other.admin);
    try {
      expect((await archive(lead, room.id)).status).toBe(204);
      expect((await unarchive(lead, room.id)).status).toBe(204);
      await nextEvent(member, "conversation.unarchived", room.id);
      await deliverSentinel(target(), org.owner, outsider);
      await deliverSentinel(target(), other.admin, stranger);
      for (const socket of [outsider, stranger]) {
        expect(seen(socket, "conversation.archived", room.id)).toEqual([]);
        expect(seen(socket, "conversation.unarchived", room.id)).toEqual([]);
      }
    } finally {
      member.close();
      outsider.close();
      stranger.close();
    }
  });
});
