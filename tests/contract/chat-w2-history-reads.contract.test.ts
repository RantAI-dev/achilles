// W2-13 acceptance: every read and write path a cut member touches. With the setting off and a
// member added after messages 1..N, this suite walks the message list in every paging mode, the
// single-message and replies routes, the pins list, the writes about a hidden message, a hidden
// threadRootId, buzz recipients, attachment downloads, the unread formula and lastMessage, route 24,
// and a mention of the cut member. The settings route and the cut's lifecycle are in
// chat-w2-history.contract.test.ts. Runs on the server and the demo transport.
// Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import {
  createChannel,
  fields,
  getConversation,
  listAll,
  markRead,
  type Message,
  messagesPage,
  type Page,
  readyBlob,
  say,
  send,
  walk,
} from "./chat-fixtures.ts";
import {
  getMessage,
  messageOk,
  nextEvent,
  pin,
  pinsPage,
  react,
  repliesPage,
  reply,
  seen,
  unpin,
  unreact,
} from "./chat-w2-actions.ts";
import { ackBuzz, buzz, buzzOk, listBuzzes, pendingBuzzes, sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { cardAction } from "./chat-w2-pr3b-actions.ts";
import { waitForNotifications } from "./notify-fixtures.ts";
import { connect } from "./ws-fixtures.ts";
import { addMembersOk, cutRoom, setHistoryOk } from "./chat-w2-history-actions.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  const pendingIds = async (who: Person): Promise<string[]> =>
    (await json<Page<{ buzzId: string }>>(await pendingBuzzes(target(), who), 200)).data.map((p) => p.buzzId);
  const download = (who: Person, conversationId: string, blobId: string) =>
    api(target(), "GET", `/v1/conversations/${conversationId}/attachments/${blobId}/download`, { cookie: who.cookie });

  test("H1: route 9 shows a cut member only post-join messages in every paging mode", async () => {
    const { owner, joiner, room, cut } = await cutRoom(target(), { oldCount: 3 });

    for (const query of ["", "afterSeq=0", "beforeSeq=4"]) {
      const page = await json<Page<Message>>(await messagesPage(target(), joiner, room.id, query), 200);
      expect(page.data).toEqual([]);
      expect(page.nextCursor).toBeNull();
    }
    expect(await getConversation(target(), joiner, room.id)).toMatchObject({
      hiddenThroughSeq: cut,
      lastSeq: 3,
      unreadCount: 0,
      lastMessage: null,
    });

    const m4 = await say(target(), owner, room.id, "fourth");
    const m5 = await say(target(), owner, room.id, "fifth");
    const ids = async (query: string) =>
      (await json<Page<Message>>(await messagesPage(target(), joiner, room.id, query), 200)).data.map((m) => m.id);
    expect(await ids("")).toEqual([m4.id, m5.id]);
    expect(await ids("afterSeq=0")).toEqual([m4.id, m5.id]);
    expect(await ids("afterSeq=3")).toEqual([m4.id, m5.id]);
    expect(await ids("afterSeq=4")).toEqual([m5.id]);
    expect(await ids("beforeSeq=6")).toEqual([m4.id, m5.id]);
    expect(await ids("beforeSeq=5")).toEqual([m4.id]);
    expect((await walk(target(), joiner, room.id, "afterSeq=0", 1)).flat().map((m) => m.id)).toEqual([m4.id, m5.id]);
    // Walking backwards returns the newest page first.
    expect((await walk(target(), joiner, room.id, "", 1)).flat().map((m) => m.id)).toEqual([m5.id, m4.id]);
    // The owner still reads everything, in order.
    expect((await walk(target(), owner, room.id, "afterSeq=0", 2)).flat().map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  test("H2: routes 14 and 15 answer 404 for a hidden message and a hidden root", async () => {
    const { owner, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    await expectErrorEnvelope(await getMessage(target(), joiner, room.id, old[0].id), "not_found");
    // The hidden root is unknown to this caller before the is-a-reply check can fire.
    await expectErrorEnvelope(await repliesPage(target(), joiner, room.id, old[0].id), "not_found");
    await expectErrorEnvelope(await getMessage(target(), joiner, room.id, "nope"), "invalid_request");

    expect((await messageOk(target(), owner, room.id, old[0].id)).id).toBe(old[0].id);
    expect((await json<Page<Message>>(await repliesPage(target(), owner, room.id, old[0].id), 200)).data).toEqual([]);
  });

  test("H3: a reply to a hidden root stays invisible on route 9, route 14, lastMessage and unread", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    const posted = await reply(target(), owner, room.id, old[0].id, "a reply on an old root");
    expect(posted.status).toBe(201);
    const hiddenReply = (await posted.json()) as Message;

    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data).toEqual([]);
    await expectErrorEnvelope(await getMessage(target(), joiner, room.id, hiddenReply.id), "not_found");
    const ownerView = await getConversation(target(), owner, room.id);
    expect(await getConversation(target(), joiner, room.id)).toMatchObject({
      lastMessage: null,
      unreadCount: 0,
      lastSeq: 3,
      lastMessageAt: ownerView.lastMessageAt,
    });
    expect((await json<Page<Message>>(await messagesPage(target(), member, room.id), 200)).data.map((m) => m.id)).toEqual([
      old[0].id,
      old[1].id,
      hiddenReply.id,
    ]);
  });

  test("H4: the pins list omits pins the caller cannot see", async () => {
    const { owner, joiner, room, old } = await cutRoom(target(), { oldCount: 2, pinOld: true });
    expect((await json<Page<Message>>(await pinsPage(target(), joiner, room.id), 200)).data).toEqual([]);
    expect((await json<Page<Message>>(await pinsPage(target(), owner, room.id), 200)).data.map((m) => m.id)).toEqual([old[0].id]);

    const fresh = await say(target(), owner, room.id, "fresh pin");
    await json(await pin(target(), owner, room.id, fresh.id), 200);
    expect((await json<Page<Message>>(await pinsPage(target(), joiner, room.id), 200)).data.map((m) => m.id)).toEqual([fresh.id]);
    expect((await json<Page<Message>>(await pinsPage(target(), owner, room.id), 200)).data.map((m) => m.id)).toEqual([fresh.id, old[0].id]);
  });

  test("H5: every write about a hidden message answers 404 to the cut member", async () => {
    const { owner, member, joiner, room, old, poll } = await cutRoom(target(), { oldCount: 3, pinOld: true, oldPoll: true });
    if (poll === null) throw new Error("cutRoom did not write the old poll");
    await json(await react(target(), owner, room.id, old[0].id, "👍"), 200);
    await buzzOk(target(), owner, room.id, old[0].id, { recipientIds: [member.userId] });

    await expectErrorEnvelope(await react(target(), joiner, room.id, old[0].id, "🎉"), "not_found");
    await expectErrorEnvelope(await unreact(target(), joiner, room.id, old[0].id, "👍"), "not_found");
    await expectErrorEnvelope(await pin(target(), joiner, room.id, old[0].id), "not_found");
    await expectErrorEnvelope(await unpin(target(), joiner, room.id, old[0].id), "not_found");
    await expectErrorEnvelope(await buzz(target(), joiner, room.id, old[0].id, { isAll: true }), "not_found");
    await expectErrorEnvelope(await listBuzzes(target(), joiner, room.id, old[0].id), "not_found");
    await expectErrorEnvelope(await ackBuzz(target(), joiner, room.id, old[0].id), "not_found");
    await expectErrorEnvelope(
      await cardAction(target(), joiner, room.id, poll.id, { actionId: "vote", value: { optionId: "o0" } }),
      "not_found",
    );
    // A member who can still see the message keeps working on it.
    expect((await react(target(), member, room.id, old[0].id, "🎉")).status).toBe(200);
  });

  test("H5b: a hidden message is 404 before the emoji or the guest check could answer", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const guest = await person(target(), "guest", org.orgId);
    const room = await createChannel(target(), owner, []);
    const old = await say(target(), owner, room.id, "old");
    await setHistoryOk(target(), owner, room.id, false);
    await addMembersOk(target(), owner, room.id, [guest.userId]);

    await expectErrorEnvelope(await react(target(), guest, room.id, old.id, "not-an-emoji"), "not_found");
    await expectErrorEnvelope(await unreact(target(), guest, room.id, old.id, "not-an-emoji"), "not_found");
    await expectErrorEnvelope(await pin(target(), guest, room.id, old.id), "not_found");
    await expectErrorEnvelope(await unpin(target(), guest, room.id, old.id), "not_found");
    // A visible message still reaches the later checks.
    const fresh = await say(target(), owner, room.id, "fresh");
    await expectErrorEnvelope(await react(target(), guest, room.id, fresh.id, "not-an-emoji"), "invalid_request");
    await expectErrorEnvelope(await pin(target(), guest, room.id, fresh.id), "permission_denied");
  });

  test("H6: a send naming a hidden root is 400; a cut buzz recipient is 400 and isAll skips them", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    expect(new Set(await fields(await reply(target(), joiner, room.id, old[0].id, "too old")))).toEqual(new Set(["/threadRootId"]));
    expect(
      new Set(await fields(await buzz(target(), owner, room.id, old[0].id, { recipientIds: [joiner.userId] }))),
    ).toEqual(new Set(["/recipientIds/0"]));

    const all = await buzzOk(target(), owner, room.id, old[0].id, { isAll: true });
    expect(all.isAll).toBe(true);
    expect(all.recipients.map((r) => r.userId)).toEqual([member.userId]);

    // With nobody left to buzz, the existing 409 stands.
    const org = await orgWithRoles(target());
    const soloOwner = await person(target(), "member", org.orgId);
    const soloJoiner = await person(target(), "member", org.orgId);
    const solo = await createChannel(target(), soloOwner, []);
    const only = await say(target(), soloOwner, solo.id, "the only old one");
    await setHistoryOk(target(), soloOwner, solo.id, false);
    await addMembersOk(target(), soloOwner, solo.id, [soloJoiner.userId]);
    await expectErrorEnvelope(await buzz(target(), soloOwner, solo.id, only.id, { isAll: true }), "conflict");
  });

  test("H7: an attachment is downloadable only through a message the caller can see", async () => {
    // The room is built by hand so the attachment message is written before the join.
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const joiner = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, []);
    const oldOnly = await readyBlob(target(), owner, "old.txt");
    const shared = await readyBlob(target(), owner, "shared.txt");
    await json(await send(target(), owner, room.id, { body: "", attachmentIds: [oldOnly.id, shared.id] }), 201);
    await setHistoryOk(target(), owner, room.id, false);
    await addMembersOk(target(), owner, room.id, [joiner.userId]);
    expect((await getConversation(target(), joiner, room.id)).hiddenThroughSeq).toBe(1);
    const fresh = await readyBlob(target(), owner, "fresh.txt");
    await json(await send(target(), owner, room.id, { body: "", attachmentIds: [fresh.id, shared.id] }), 201);

    await expectErrorEnvelope(await download(joiner, room.id, oldOnly.id), "not_found");
    const ok = await download(joiner, room.id, fresh.id);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { blob: { id: string } }).blob.id).toBe(fresh.id);
    // The shared blob rides on a hidden message and a visible one; one visible copy is enough.
    expect((await download(joiner, room.id, shared.id)).status).toBe(200);
    expect((await download(owner, room.id, oldOnly.id)).status).toBe(200);
  });

  test("H8: unread and lastMessage count only visible messages, and marking read clears the count", async () => {
    const { owner, joiner, room, cut, old } = await cutRoom(target(), { oldCount: 2 });
    const joinerSock = await connect(target(), joiner);
    try {
      // A hidden reply as the newest message is free: lastReadSeq 2, lastSeq 3, one hidden reply.
      await reply(target(), owner, room.id, old[0].id, "hidden tail");
      expect(await getConversation(target(), joiner, room.id)).toMatchObject({ unreadCount: 0, lastMessage: null, lastSeq: 3 });

      const visible = await say(target(), owner, room.id, "visible tail");
      const view = await getConversation(target(), joiner, room.id);
      expect(view).toMatchObject({ unreadCount: 1, lastSeq: 4, hiddenThroughSeq: cut });
      expect(view.lastMessage).toMatchObject({ id: visible.id, seq: 4 });
      const listed = (await listAll(target(), joiner)).find((c) => c.id === room.id);
      expect(listed).toMatchObject({ unreadCount: 1, hiddenThroughSeq: cut });
      expect(listed?.lastMessage?.id).toBe(visible.id);

      // Marking read at lastMessage.seq clears the count (route 10's ReadState and conversation.read).
      expect(
        await json<{ conversationId: string; lastReadSeq: number; unreadCount: number }>(
          await markRead(target(), joiner, room.id, visible.seq),
          200,
        ),
      ).toEqual({ conversationId: room.id, lastReadSeq: 4, unreadCount: 0 });
      const read = await nextEvent(joinerSock, "conversation.read", room.id);
      expect(read.data).toEqual({ conversationId: room.id, lastReadSeq: 4, unreadCount: 0 });

      // Another hidden reply as the newest message leaves the count at zero.
      await reply(target(), owner, room.id, old[1].id, "another hidden tail");
      const after = await getConversation(target(), joiner, room.id);
      expect(after).toMatchObject({ unreadCount: 0, lastSeq: 5 });
      expect(after.lastMessage).toMatchObject({ id: visible.id });
    } finally {
      joinerSock.close();
    }
  });

  test("H9: GET /v1/buzzes is unaffected by the cut", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 1 });
    const oldBuzz = await buzzOk(target(), owner, room.id, old[0].id, { recipientIds: [member.userId] });
    expect(await pendingIds(member)).toEqual([oldBuzz.id]);
    expect(await pendingIds(joiner)).toEqual([]);

    const fresh = await say(target(), owner, room.id, "buzzable");
    const newBuzz = await buzzOk(target(), owner, room.id, fresh.id, { recipientIds: [joiner.userId] });
    expect(await pendingIds(joiner)).toEqual([newBuzz.id]);
    expect(await pendingIds(member)).toEqual([oldBuzz.id]);
    expect((await ackBuzz(target(), joiner, room.id, fresh.id)).status).toBe(200);
    expect(await pendingIds(joiner)).toEqual([]);
  });

  test("H10: a mention of the cut member in a reply to a hidden root notifies nobody", async () => {
    const { owner, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    const joinerSock = await connect(target(), joiner);
    try {
      const sent = await sendWithMentions(target(), owner, room.id, {
        body: "still there?",
        threadRootId: old[0].id,
        mentionUserIds: [joiner.userId],
      });
      expect(sent.status).toBe(201);
      const posted = (await sent.json()) as Message;
      // The joiner is a member, so the mention is stored even though it stays invisible.
      expect((await messageOk(target(), owner, room.id, posted.id)).mentionUserIds).toEqual([joiner.userId]);

      const sentinel = await say(target(), owner, room.id, "sentinel");
      await nextEvent(joinerSock, "message.created", room.id, sentinel.id);
      expect(seen(joinerSock, "message.mentioned", room.id)).toEqual([]);

      // Same-consumer sentinel for the notification list: a visible mention of the joiner
      // makes a notification through the same consumer, later in its cursor order than the
      // hidden mention's row, so waiting for it proves that row was already ingested (or
      // correctly dropped). Nothing but the sentinel notification may be in the list.
      const visible = await json<Message>(
        await sendWithMentions(target(), owner, room.id, { body: "visible now", mentionUserIds: [joiner.userId] }),
        201,
      );
      const list = await waitForNotifications(target(), joiner, (l) => l.some((n) => n.target?.id === visible.id));
      expect(list.filter((n) => n.target?.id !== visible.id)).toEqual([]);
    } finally {
      joinerSock.close();
    }
  });
});
