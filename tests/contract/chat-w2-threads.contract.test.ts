// W2-1 acceptance (PR2): thread replies (plan behaviours T1-T6). Runs on the server and the demo
// transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles } from "./org-fixtures.ts";
import {
  type Conversation,
  contactRowId,
  deliverSentinel,
  createChannel,
  externalPair,
  fields,
  getConversation,
  INSTANT,
  key,
  markRead,
  type Message,
  messagesPage,
  MESSAGE_KEYS,
  openDm,
  outboxSettled,
  type Page,
  readyBlob,
  rows,
  say,
  send,
  walk,
} from "./chat-fixtures.ts";
import {
  expectMessageShape,
  getMessage,
  messageOk,
  nextEvent,
  reactOk,
  reply,
  replyOk,
  repliesPage,
  seen,
  walkAll,
} from "./chat-w2-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  test("T1: a reply takes the next seq, updates its root, and becomes lastMessage", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    expect(root).toMatchObject({ threadRootId: null, replyCount: 0, lastReplyAt: null, reactions: [], pinnedAt: null, pinnedBy: null, rev: 0 });
    expect(Object.keys(root).sort()).toEqual(MESSAGE_KEYS);

    const r1 = await replyOk(target(), org.admin, room.id, root.id, "first reply");
    expect(r1).toMatchObject({ seq: 2, threadRootId: root.id, replyCount: 0, lastReplyAt: null, rev: 0 });
    const r2 = await replyOk(target(), org.member, room.id, root.id, "second reply");
    expect(r2.seq).toBe(3);

    const after = await messageOk(target(), org.admin, room.id, root.id);
    expect(after.replyCount).toBe(2);
    expect(after.lastReplyAt).toBe(r2.createdAt);
    expect(after.lastReplyAt).toMatch(INSTANT);
    expect(after.rev).toBe(2);
    expect(after.seq).toBe(1);

    const main = await json<Page<Message>>(await messagesPage(target(), org.admin, room.id), 200);
    expect(main.data.map((m) => [m.seq, m.threadRootId])).toEqual([
      [1, null],
      [2, root.id],
      [3, root.id],
    ]);
    const thread = await json<Page<Message>>(await repliesPage(target(), org.admin, room.id, root.id), 200);
    expect(thread.data.map((m) => m.id)).toEqual([r1.id, r2.id]);
    expect(thread.nextCursor).toBeNull();
    for (const m of thread.data) {
      expect(Object.keys(m).sort()).toEqual(MESSAGE_KEYS);
      expectMessageShape(m);
    }

    const conv = await getConversation(target(), org.admin, room.id);
    expect(conv.lastSeq).toBe(3);
    expect(conv.lastMessage).toMatchObject({ id: r2.id, seq: 3, threadRootId: root.id, body: "second reply" });
  });

  test("T2: every bad threadRootId is 400 for a member and 404 for a non-member; an inactive ext pair is 403", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const other = await createChannel(target(), org.member, []);
    const root = await say(target(), org.member, room.id, "root");
    const elsewhere = await say(target(), org.member, other.id, "elsewhere");
    const aReply = await replyOk(target(), org.member, room.id, root.id, "a reply");

    for (const bad of ["not-a-uuid", Bun.randomUUIDv7(), elsewhere.id, aReply.id, 42, ""]) {
      expect(await fields(await reply(target(), org.admin, room.id, bad, "x"))).toContain("/threadRootId");
    }
    await expectErrorEnvelope(await reply(target(), org.owner, room.id, root.id, "x"), "not_found");
    // Nothing was written by the rejected replies.
    expect((await getConversation(target(), org.member, room.id)).lastSeq).toBe(2);

    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const extRoot = await say(target(), a, ext.id, "across");
    await replyOk(target(), b, ext.id, extRoot.id, "back across");
    const blocked = await api(target(), "POST", `/v1/contacts/external/${await contactRowId(target(), b, a)}/block`, { cookie: b.cookie });
    expect(blocked.status).toBeLessThan(300);
    await expectErrorEnvelope(await reply(target(), a, ext.id, extRoot.id, "still?"), "permission_denied");
  });

  test("T3: replies replay by Idempotency-Key with their current state", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    const other = await say(target(), org.member, room.id, "other root");

    const k = key();
    const first = await json<Message>(await reply(target(), org.admin, room.id, root.id, "once", k), 201);
    await reactOk(target(), org.member, room.id, first.id, "👍");
    const again = await json<Message>(await reply(target(), org.admin, room.id, root.id.toUpperCase(), "once", k), 201);
    expect(again.id).toBe(first.id);
    expect(again.reactions.map((r) => r.emoji)).toEqual(["👍"]);
    expect(again.rev).toBe(1);
    await expectErrorEnvelope(await reply(target(), org.admin, room.id, other.id, "once", k), "conflict");
    // The same key without threadRootId is a different request.
    await expectErrorEnvelope(await send(target(), org.admin, room.id, { body: "once" }, k), "conflict");
    expect((await messageOk(target(), org.admin, room.id, root.id)).replyCount).toBe(1);

    const plainKey = key();
    const plain = await json<Message>(await send(target(), org.admin, room.id, { body: "plain" }, plainKey), 201);
    await reactOk(target(), org.member, room.id, plain.id, "🎉");
    const replayed = await json<Message>(await send(target(), org.admin, room.id, { body: "plain" }, plainKey), 201);
    expect(replayed.id).toBe(plain.id);
    expect(replayed.reactions).toEqual([{ emoji: "🎉", count: 1, userIds: [org.member.userId] }]);
    expect((await getConversation(target(), org.member, room.id)).lastSeq).toBe(4);
  });

  test("T4: replies and single-message routes page, validate and hide from non-members", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      ids.push((await replyOk(target(), org.admin, room.id, root.id, `r${i}`)).id);
      await say(target(), org.member, room.id, `main ${i}`);
    }
    const pages = await walkAll((q) => repliesPage(target(), org.admin, room.id, root.id, q), 3);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    expect(pages.flat().map((m) => m.id)).toEqual(ids);
    const seqs = pages.flat().map((m) => m.seq);
    expect([...seqs].sort((x, y) => x - y)).toEqual(seqs);

    const after = await json<Page<Message>>(await repliesPage(target(), org.admin, room.id, root.id, `afterSeq=${seqs[4]}`), 200);
    expect(after.data.map((m) => m.id)).toEqual(ids.slice(5));
    const before = await json<Page<Message>>(await repliesPage(target(), org.admin, room.id, root.id, `beforeSeq=${seqs[2]}&limit=10`), 200);
    expect(before.data.map((m) => m.id)).toEqual(ids.slice(0, 2));

    // A cursor from one route is rejected by the other.
    const mainPage = await json<Page<Message>>(await messagesPage(target(), org.admin, room.id, "limit=2"), 200);
    const threadPage = await json<Page<Message>>(await repliesPage(target(), org.admin, room.id, root.id, "limit=2"), 200);
    expect(await fields(await repliesPage(target(), org.admin, room.id, root.id, `cursor=${encodeURIComponent(mainPage.nextCursor as string)}`))).toContain("cursor");
    expect(await fields(await messagesPage(target(), org.admin, room.id, `cursor=${encodeURIComponent(threadPage.nextCursor as string)}`))).toContain("cursor");

    expect(await fields(await repliesPage(target(), org.admin, room.id, ids[0]))).toContain("messageId");
    await expectErrorEnvelope(await repliesPage(target(), org.admin, room.id, Bun.randomUUIDv7()), "not_found");
    await expectErrorEnvelope(await repliesPage(target(), org.owner, room.id, root.id), "not_found");
    await expectErrorEnvelope(await repliesPage(target(), org.admin, room.id, "nope"), "invalid_request");

    expect((await messageOk(target(), org.admin, room.id, ids[3])).threadRootId).toBe(root.id);
    await expectErrorEnvelope(await getMessage(target(), org.admin, room.id, Bun.randomUUIDv7()), "not_found");
    await expectErrorEnvelope(await getMessage(target(), org.owner, room.id, root.id), "not_found");
    await expectErrorEnvelope(await getMessage(target(), org.admin, room.id, "nope"), "invalid_request");
    const other = await createChannel(target(), org.admin, []);
    await expectErrorEnvelope(await getMessage(target(), org.admin, other.id, root.id), "not_found");
  });

  test("T5: a reply notifies the root author and earlier repliers, never the sender or a leaver", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId, org.owner.userId]);
    const root = await say(target(), org.member, room.id, "root by member");
    await replyOk(target(), org.guest, room.id, root.id, "guest was here");
    await replyOk(target(), org.owner, room.id, root.id, "owner was here");
    expect((await api(target(), "POST", `/v1/conversations/${room.id}/leave`, { cookie: org.owner.cookie })).status).toBe(204);
    // The owner's reply also sends the root's message.updated (replyCount 2, rev 2). When the
    // dispatcher lags, that frame reaches a socket opened here first and nextEvent reads it in place
    // of the rev 3 one, so the sockets open only after every earlier row is fanned out.
    await outboxSettled(room.id);

    const author = await connect(target(), org.member);
    const guest = await connect(target(), org.guest);
    const sender = await connect(target(), org.admin);
    const leaver = await connect(target(), org.owner);
    try {
      const sent = await replyOk(target(), org.admin, room.id, root.id, `  ${"x".repeat(150)}  `);
      for (const socket of [author, guest, sender]) {
        const created = await nextEvent(socket, "message.created", room.id, sent.id);
        expect((created.data.message as Message).threadRootId).toBe(root.id);
        const updated = await nextEvent(socket, "message.updated", room.id, root.id);
        expect(updated.data.message as Message).toMatchObject({ id: root.id, replyCount: 3, rev: 3 });
      }
      for (const [socket, who] of [[author, org.member], [guest, org.guest]] as const) {
        const ev = await nextEvent(socket, "message.replied", room.id, sent.id);
        expect(ev.tenantId).toBe(org.orgId);
        expect(ev.data).toEqual({
          conversationId: room.id,
          messageId: sent.id,
          senderId: org.admin.userId,
          recipientId: who.userId,
          preview: "x".repeat(140),
          threadRootId: root.id,
        });
      }
      // Barrier, not a fixed wait. Once the outbox has published the reply's rows, their frames are
      // queued for every socket that should get them. A later sentinel message reaches the sender
      // after them, because one socket delivers its frames in order. The leaver's own conversation.left
      // frame is legitimate (it can arrive after the leaver reconnects), so only frames that carry
      // the reply are checked.
      await outboxSettled(room.id);
      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(sender, "message.created", room.id, sentinel.id);
      // The sender's sentinel does not bound the leaver's socket; give the leaver its own.
      await deliverSentinel(target(), org.owner, leaver);
      expect(seen(sender, "message.replied", room.id, sent.id)).toEqual([]);
      expect(leaver.frames.filter((f) => JSON.stringify(f).includes(sent.id))).toEqual([]);
    } finally {
      for (const s of [author, guest, sender, leaver]) s.close();
    }

    // ext_dm: the peer is told in its own tenant.
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const extRoot = await say(target(), a, ext.id, "root across");
    const peer = await connect(target(), a);
    try {
      const blob = await readyBlob(target(), b);
      const sent = await json<Message>(
        await send(target(), b, ext.id, { body: "", attachmentIds: [blob.id], threadRootId: extRoot.id }),
        201,
      );
      const ev = await nextEvent(peer, "message.replied", ext.id, sent.id);
      expect(ev.tenantId).toBe(a.orgId);
      expect(ev.data).toMatchObject({ recipientId: a.userId, senderId: b.userId, preview: null, threadRootId: extRoot.id });
    } finally {
      peer.close();
    }
  });

  test("T6: replies count as unread and read events stay as in PR1", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    await replyOk(target(), org.member, room.id, root.id, "r1");
    await replyOk(target(), org.member, room.id, root.id, "r2");
    const conv = await getConversation(target(), org.admin, room.id);
    expect(conv.unreadCount).toBe(3);
    const read = await json<{ lastReadSeq: number; unreadCount: number }>(await markRead(target(), org.admin, room.id, 2), 200);
    expect(read).toMatchObject({ lastReadSeq: 2, unreadCount: 1 });
    expect((await walk(target(), org.admin, room.id, "afterSeq=0", 10)).flat().map((m) => m.seq)).toEqual([1, 2, 3]);
  });

  test("T7 (server): the reply row stores its root and the root row its stats", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    const r = await replyOk(target(), org.admin, room.id, root.id, "r");
    const [stored] = await rows<{ thread_root_id: string; reply_count: number; rev: string }>(
      "SELECT thread_root_id::text, reply_count, rev::text FROM messages WHERE id = $1",
      r.id,
    );
    expect(stored).toEqual({ thread_root_id: root.id, reply_count: 0, rev: "0" });
    const [rootRow] = await rows<{ reply_count: number; rev: string; has_last: boolean }>(
      "SELECT reply_count, rev::text, last_reply_at IS NOT NULL AS has_last FROM messages WHERE id = $1",
      root.id,
    );
    expect(rootRow).toEqual({ reply_count: 1, rev: "1", has_last: true });
  });
});
