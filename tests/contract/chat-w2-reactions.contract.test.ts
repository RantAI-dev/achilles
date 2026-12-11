// W2-1 acceptance (PR2): emoji reactions (plan behaviours R1-R8). Runs on the server and the demo
// transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { REACTION_SET } from "../../apps/web/src/modules/chat/reactionSet.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  type Conversation,
  contactRowId,
  createChannel,
  externalPair,
  fields,
  type Message,
  messagesPage,
  openDm,
  type Page,
  rows,
  say,
} from "./chat-fixtures.ts";
import {
  type ChatEvent,
  isEvent,
  messageOk,
  nextEvent,
  react,
  reactOk,
  type ReactionSet,
  replyOk,
  seen,
  unreact,
} from "./chat-w2-actions.ts";
import { connect, type Frame } from "./ws-fixtures.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  test("R1: every listed emoji is accepted, anything else is 400 on emoji", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const targets = [
      await say(target(), org.member, room.id, "one"),
      await say(target(), org.member, room.id, "two"),
      await say(target(), org.member, room.id, "three"),
    ];
    expect(REACTION_SET.length).toBe(60);
    for (const [i, emoji] of REACTION_SET.entries()) {
      const msg = targets[Math.floor(i / 20)];
      const set = await reactOk(target(), org.admin, room.id, msg.id, emoji);
      expect(set.reactions.map((r) => r.emoji)).toContain(emoji);
    }
    for (const msg of targets) {
      expect((await messageOk(target(), org.admin, room.id, msg.id)).reactions).toHaveLength(20);
    }
    const plain = await say(target(), org.member, room.id, "plain");
    for (const bad of ["❤", "ok", "👍👍", "🦄"]) {
      expect(await fields(await react(target(), org.admin, room.id, plain.id, bad))).toContain("emoji");
    }
    expect(await fields(await react(target(), org.admin, room.id, plain.id, "%E0%A4%A", true))).toContain("emoji");
    expect((await messageOk(target(), org.admin, room.id, plain.id)).reactions).toEqual([]);
  });

  test("R2: reacting and unreacting are idempotent and emit only on a change", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "react to me");
    const author = await connect(target(), org.member);
    try {
      const first = await reactOk(target(), org.admin, room.id, msg.id, "🔥");
      expect(first).toEqual({ messageId: msg.id, reactions: [{ emoji: "🔥", count: 1, userIds: [org.admin.userId] }], rev: 1 });
      const second = await reactOk(target(), org.admin, room.id, msg.id, "🔥");
      expect(second).toEqual(first);

      const removed = await json<ReactionSet>(await unreact(target(), org.admin, room.id, msg.id, "🔥"), 200);
      expect(removed).toEqual({ messageId: msg.id, reactions: [], rev: 2 });
      const removedAgain = await json<ReactionSet>(await unreact(target(), org.admin, room.id, msg.id, "🔥"), 200);
      expect(removedAgain).toEqual(removed);
      const never = await json<ReactionSet>(await unreact(target(), org.admin, room.id, msg.id, "🎉"), 200);
      expect(never.rev).toBe(2);

      const sentinel = await say(target(), org.admin, room.id, "sentinel");
      await nextEvent(author, "message.created", room.id, sentinel.id);
      expect(seen(author, "message.updated", room.id, msg.id).map((e) => (e.data.message as Message).rev)).toEqual([1, 2]);
      expect(seen(author, "message.reacted", room.id, msg.id)).toHaveLength(1);
    } finally {
      author.close();
    }
  });

  test("R3: reactions are ordered by first reaction and look the same on every route and event", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    const msg = await say(target(), org.member, room.id, "order");
    const watcher = await connect(target(), org.guest);
    try {
      await reactOk(target(), org.admin, room.id, msg.id, "👀");
      await reactOk(target(), org.member, room.id, msg.id, "✅");
      await reactOk(target(), org.guest, room.id, msg.id, "👀");
      const last = await reactOk(target(), org.member, room.id, msg.id, "👀");
      const expected = [
        { emoji: "👀", count: 3, userIds: [org.admin.userId, org.guest.userId, org.member.userId] },
        { emoji: "✅", count: 1, userIds: [org.member.userId] },
      ];
      expect(last.reactions).toEqual(expected);
      expect((await messageOk(target(), org.admin, room.id, msg.id)).reactions).toEqual(expected);
      const page = await json<Page<Message>>(await messagesPage(target(), org.guest, room.id), 200);
      expect(page.data.find((m) => m.id === msg.id)?.reactions).toEqual(expected);
      const atRev4 = (f: Frame) => isEvent("message.updated", room.id, msg.id)(f) && ((f.event as ChatEvent).data.message as Message).rev === 4;
      const ev = (await watcher.next(atRev4, 5000)).event as ChatEvent;
      expect((ev.data.message as Message).reactions).toEqual(expected);
    } finally {
      watcher.close();
    }
  });

  test("R4: a 21st distinct emoji is 409; more users on an existing emoji are fine", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "busy");
    for (const emoji of REACTION_SET.slice(0, 20)) await reactOk(target(), org.admin, room.id, msg.id, emoji);
    await expectErrorEnvelope(await react(target(), org.admin, room.id, msg.id, REACTION_SET[20]), "conflict");
    await expectErrorEnvelope(await react(target(), org.member, room.id, msg.id, REACTION_SET[20]), "conflict");
    const set = await reactOk(target(), org.member, room.id, msg.id, REACTION_SET[0]);
    expect(set.reactions).toHaveLength(20);
    expect(set.reactions[0]).toEqual({ emoji: REACTION_SET[0], count: 2, userIds: [org.admin.userId, org.member.userId] });
  });

  test("R5: message.reacted reaches only the author; guests and ext peers may react", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    const msg = await say(target(), org.member, room.id, "mine");
    const author = await connect(target(), org.member);
    const other = await connect(target(), org.admin);
    try {
      await reactOk(target(), org.member, room.id, msg.id, "😊");
      await reactOk(target(), org.guest, room.id, msg.id, "🙏");
      const ev = await nextEvent(author, "message.reacted", room.id, msg.id);
      expect(ev.tenantId).toBe(org.orgId);
      expect(ev.data).toEqual({
        conversationId: room.id,
        messageId: msg.id,
        senderId: org.guest.userId,
        recipientId: org.member.userId,
        preview: "mine",
        emoji: "🙏",
      });
      expect((await json<ReactionSet>(await unreact(target(), org.guest, room.id, msg.id, "🙏"), 200)).reactions.map((r) => r.emoji)).toEqual(["😊"]);
      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(other, "message.created", room.id, sentinel.id);
      await nextEvent(author, "message.created", room.id, sentinel.id);
      // next() removes the frame it returns, so the one reacted event read above leaves none behind.
      expect(seen(author, "message.reacted", room.id, msg.id)).toEqual([]);
      expect(seen(other, "message.reacted", room.id)).toEqual([]);
    } finally {
      author.close();
      other.close();
    }
    const outsider = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await react(target(), outsider, room.id, msg.id, "👍"), "not_found");
    await expectErrorEnvelope(await react(target(), org.admin, room.id, Bun.randomUUIDv7(), "👍"), "not_found");
    await expectErrorEnvelope(await react(target(), org.admin, room.id, "nope", "👍"), "invalid_request");

    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const extMsg = await say(target(), a, ext.id, "across");
    const peerSocket = await connect(target(), a);
    try {
      await reactOk(target(), b, ext.id, extMsg.id, "👋");
      const extEv = await nextEvent(peerSocket, "message.reacted", ext.id, extMsg.id);
      expect(extEv.tenantId).toBe(a.orgId);
    } finally {
      peerSocket.close();
    }
    const removed = await api(target(), "DELETE", `/v1/contacts/external/${await contactRowId(target(), a, b)}`, { cookie: a.cookie });
    expect(removed.status).toBeLessThan(300);
    await expectErrorEnvelope(await react(target(), b, ext.id, extMsg.id, "👍"), "permission_denied");
    await expectErrorEnvelope(await unreact(target(), b, ext.id, extMsg.id, "👋"), "permission_denied");
    expect((await messageOk(target(), a, ext.id, extMsg.id)).reactions.map((r) => r.emoji)).toEqual(["👋"]);
  });

  test("R6 (server): a reaction row lives in the reactor's org and goes with its message", async () => {
    if (target().name !== "server") return;
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const msg = await say(target(), a, ext.id, "across");
    await reactOk(target(), b, ext.id, msg.id, "💯");
    expect(await rows("SELECT org_id::text FROM message_reactions WHERE message_id = $1", msg.id)).toEqual([{ org_id: b.orgId }]);
    await rows("DELETE FROM messages WHERE id = $1", msg.id);
    expect(await rows("SELECT 1 FROM message_reactions WHERE message_id = $1", msg.id)).toEqual([]);
  });

  test("R7: replies can be reacted to, and userIds stop at 50 while count goes on", async () => {
    const org = await orgWithRoles(target());
    const crowd = await Promise.all(Array.from({ length: 50 }, () => person(target(), "member", org.orgId)));
    const room = await createChannel(target(), org.member, crowd.map((p) => p.userId));
    const root = await say(target(), org.member, room.id, "root");
    const r = await replyOk(target(), crowd[0], room.id, root.id, "reply");
    const set = await reactOk(target(), org.member, room.id, r.id, "🚀");
    expect(set.rev).toBe(1);
    expect((await messageOk(target(), org.member, room.id, r.id)).threadRootId).toBe(root.id);

    for (const p of crowd) await reactOk(target(), p, room.id, root.id, "👍");
    const full = await reactOk(target(), org.member, room.id, root.id, "👍");
    expect(full.reactions[0].count).toBe(51);
    expect(full.reactions[0].userIds).toEqual(crowd.map((p) => p.userId));
  });

  test("R8 (server): a reaction racing a leave cannot land after the leave commits", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "race");
    const { SQL } = await import("bun");
    const db = new SQL(process.env.TEST_DATABASE_URL as string);
    try {
      // Wrapped in an object: a bare promise returned from begin() would be awaited inside it.
      const { pending } = await db.begin(async (tx) => {
        await tx`SELECT 1 FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${org.admin.userId} FOR UPDATE`;
        const inFlight = react(target(), org.admin, room.id, msg.id, "👍");
        await Bun.sleep(500);
        await tx`DELETE FROM conversation_members WHERE conversation_id = ${room.id} AND user_id = ${org.admin.userId}`;
        await tx`DELETE FROM permission_tuples WHERE object_type = 'conversation' AND object_id = ${room.id} AND subject_id = ${org.admin.userId}`;
        return { pending: inFlight };
      });
      await expectErrorEnvelope(await pending, "not_found");
    } finally {
      await db.close();
    }
    expect(await rows("SELECT 1 FROM message_reactions WHERE message_id = $1", msg.id)).toEqual([]);
  });
});
