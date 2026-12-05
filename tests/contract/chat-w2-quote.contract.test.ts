// W2-17 acceptance: quote reply. A message may name `replyToMessageId`; every read path and every
// message frame carries a `quotedMessage` summary rendered for its reader, with the W2-13 cut deciding
// whether the quote is available. Notifications are in chat-w2-quote-notify.contract.test.ts.
// Runs on the server and the demo transport. Written by the lead before the build; do not edit to make
// them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  type Conversation,
  createChannel,
  fields,
  key,
  type Message,
  MESSAGE_KEYS,
  messagesPage,
  type Page,
  readyBlob,
  say,
  send,
} from "./chat-fixtures.ts";
import { messageOk, nextEvent, pin, pinsPage, reactOk, repliesPage, replyOk } from "./chat-w2-actions.ts";
import { addMembers, createExternalGroup, displayNameOf, leaveConversation, pollOk, systemMessages } from "./chat-w2-pr3b-actions.ts";
import { addMembersOk, cutRoom, setHistoryOk } from "./chat-w2-history-actions.ts";
import {
  expectAvailableQuote,
  quote,
  quoteOk,
  quoteRefusal,
  UNAVAILABLE_QUOTE,
} from "./chat-w2-quote-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  const page = async (who: Parameters<typeof messagesPage>[1], id: string, query = "") =>
    json<Page<Message>>(await messagesPage(target(), who, id, query), 200);
  const byId = (list: Message[], id: string) => {
    const found = list.find((m) => m.id === id);
    if (!found) throw new Error(`message ${id} is not in the page`);
    return found;
  };

  test("Q1: a quote reply carries the summary on the send, route 9 and route 14; other messages carry null", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const original = await say(target(), org.admin, room.id, "  the original question  ");
    const reply = await quoteOk(target(), org.member, room.id, original.id, "the answer");
    const adminName = await displayNameOf(target(), org.member, room.id, org.admin.userId);

    expect(Object.keys(reply).sort()).toEqual(MESSAGE_KEYS);
    expect(reply.threadRootId).toBeNull();
    expectAvailableQuote(reply, original, adminName, "the original question");
    expect(reply.quotedMessage?.attachmentKind).toBeNull();

    const listed = await page(org.admin, room.id);
    expect(byId(listed.data, original.id).quotedMessage).toBeNull();
    expect(byId(listed.data, reply.id).quotedMessage).toEqual(reply.quotedMessage);
    expect((await messageOk(target(), org.admin, room.id, reply.id)).quotedMessage).toEqual(reply.quotedMessage);
    expect(original.quotedMessage).toBeNull();
  });

  test("Q2: a malformed replyToMessageId is 400 on its field and joins the other field errors; null is absent", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, []);
    for (const bad of [5, true, {}, "nope", "", "00000000-0000-0000-0000-000000000000"]) {
      expect(await fields(await quote(target(), org.member, room.id, bad, "hi"))).toEqual(["/replyToMessageId"]);
    }
    const both = await send(target(), org.member, room.id, { body: "", replyToMessageId: "nope" });
    expect((await fields(both)).sort()).toEqual(["/body", "/replyToMessageId"]);

    const plain = await json<Message>(await send(target(), org.member, room.id, { body: "plain", replyToMessageId: null }), 201);
    expect(plain.quotedMessage).toBeNull();
  });

  test("Q3: unknown, foreign, hidden, system and out-of-scope targets all get the same 400", async () => {
    const org = await orgWithRoles(target());
    // Hidden: a member who joined while the setting was off quotes an old message.
    const { owner, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    const otherRoom = await createChannel(target(), joiner, []);
    const foreign = await say(target(), joiner, otherRoom.id, "elsewhere");
    const root = await say(target(), owner, room.id, "a root after the cut");
    const threadReply = await replyOk(target(), owner, room.id, root.id, "in the thread");
    const otherRoot = await say(target(), owner, room.id, "another root");

    // System: an external group writes a members_added message when someone is added.
    const ext = await json<Conversation>(await createExternalGroup(target(), org.member, []), 201);
    expect((await addMembers(target(), org.member, ext.id, { userIds: [org.admin.userId] })).status).toBe(200);
    const [system] = await systemMessages(target(), org.member, ext.id);

    const refusals: unknown[] = [
      await quoteRefusal(await quote(target(), joiner, room.id, crypto.randomUUID(), "unknown")),
      await quoteRefusal(await quote(target(), joiner, room.id, foreign.id, "foreign")),
      await quoteRefusal(await quote(target(), joiner, room.id, old[0].id, "hidden")),
      // The main timeline cannot quote a thread reply.
      await quoteRefusal(await quote(target(), joiner, room.id, threadReply.id, "main quoting a reply")),
      // A thread reply can quote only its root or a reply of the same root.
      await quoteRefusal(await quote(target(), joiner, room.id, otherRoot.id, "outside", { threadRootId: root.id })),
      await quoteRefusal(await quote(target(), org.member, ext.id, system.id, "system")),
    ];
    expect(refusals[0]).toEqual([expect.objectContaining({ field: "/replyToMessageId" })]);
    for (const r of refusals) expect(r).toEqual(refusals[0]);

    // Nothing was written by any refusal.
    expect((await page(owner, room.id)).data.map((m) => m.id)).toEqual([...old.map((m) => m.id), root.id, threadReply.id, otherRoot.id]);
  });

  test("Q4: a thread reply may quote its root or another reply in the same thread", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    const first = await replyOk(target(), org.admin, room.id, root.id, "first reply");
    const memberName = await displayNameOf(target(), org.admin, room.id, org.member.userId);
    const adminName = await displayNameOf(target(), org.member, room.id, org.admin.userId);

    const quotesRoot = await quoteOk(target(), org.admin, room.id, root.id, "quoting the root", { threadRootId: root.id });
    expect(quotesRoot.threadRootId).toBe(root.id);
    expectAvailableQuote(quotesRoot, root, memberName, "root");

    const quotesReply = await quoteOk(target(), org.member, room.id, first.id, "quoting a reply", { threadRootId: root.id });
    expectAvailableQuote(quotesReply, first, adminName, "first reply");
    expect(quotesReply.quotedMessage?.threadRootId).toBe(root.id);

    const replies = await json<Page<Message>>(await repliesPage(target(), org.member, room.id, root.id), 200);
    expect(byId(replies.data, quotesReply.id).quotedMessage).toEqual(quotesReply.quotedMessage);
  });

  test("Q5: snippets follow the preview rule: trimmed and cut to 140, attachment wording, card title", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const name = await displayNameOf(target(), org.member, room.id, org.admin.userId);

    const long = await say(target(), org.admin, room.id, `  ${"é".repeat(200)}  `);
    expectAvailableQuote(await quoteOk(target(), org.member, room.id, long.id, "long"), long, name, "é".repeat(140));

    const pdf = await readyBlob(target(), org.admin, "plan.pdf", "application/pdf");
    const file = await json<Message>(await send(target(), org.admin, room.id, { body: "", attachmentIds: [pdf.id] }), 201);
    const quotesFile = await quoteOk(target(), org.member, room.id, file.id, "file");
    expectAvailableQuote(quotesFile, file, name, "Sent a file: plan.pdf");
    expect(quotesFile.quotedMessage).toMatchObject({ attachmentKind: "file", attachmentCount: 1 });

    const a = await readyBlob(target(), org.admin, "a.png", "image/png");
    const b = await readyBlob(target(), org.admin, "b.png", "image/png");
    const images = await json<Message>(await send(target(), org.admin, room.id, { body: "", attachmentIds: [a.id, b.id] }), 201);
    const quotesImages = await quoteOk(target(), org.member, room.id, images.id, "images");
    expectAvailableQuote(quotesImages, images, name, "Sent 2 images");
    expect(quotesImages.quotedMessage).toMatchObject({ attachmentKind: "image", attachmentCount: 2 });

    const c = await readyBlob(target(), org.admin, "c.png", "image/png");
    const captioned = await json<Message>(await send(target(), org.admin, room.id, { body: "look", attachmentIds: [c.id] }), 201);
    const quotesCaptioned = await quoteOk(target(), org.member, room.id, captioned.id, "captioned");
    expectAvailableQuote(quotesCaptioned, captioned, name, "look");
    expect(quotesCaptioned.quotedMessage).toMatchObject({ attachmentKind: "image", attachmentCount: 1 });

    const poll = await pollOk(target(), org.admin, room.id, "Lunch where?", ["a", "b"]);
    const quotesPoll = await quoteOk(target(), org.member, room.id, poll.id, "poll");
    expectAvailableQuote(quotesPoll, poll, name, "Lunch where?");
    expect(quotesPoll.quotedMessage?.kind).toBe("card");
  });

  test("Q6: a reader whose cut hides the quoted message gets the unavailable summary on every read path", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    const reply = await quoteOk(target(), member, room.id, old[0].id, "about the old one");
    const ownerName = await displayNameOf(target(), member, room.id, owner.userId);
    expectAvailableQuote(reply, old[0], ownerName, "old 0");
    await json(await pin(target(), owner, room.id, reply.id), 200);

    const joinerList = await page(joiner, room.id);
    expect(joinerList.data.map((m) => m.id)).toEqual([reply.id]);
    expect(joinerList.data[0].quotedMessage).toEqual(UNAVAILABLE_QUOTE);
    expect((await page(joiner, room.id, "afterSeq=0")).data[0].quotedMessage).toEqual(UNAVAILABLE_QUOTE);
    expect((await messageOk(target(), joiner, room.id, reply.id)).quotedMessage).toEqual(UNAVAILABLE_QUOTE);
    const pins = await json<Page<Message>>(await pinsPage(target(), joiner, room.id), 200);
    expect(pins.data.map((m) => m.quotedMessage)).toEqual([UNAVAILABLE_QUOTE]);

    // The others still see the whole summary.
    expect(byId((await page(owner, room.id)).data, reply.id).quotedMessage).toEqual(reply.quotedMessage);

    // Turning the setting on shows the history, and the quote, to everyone.
    await setHistoryOk(target(), owner, room.id, true);
    expect((await messageOk(target(), joiner, room.id, reply.id)).quotedMessage).toEqual(reply.quotedMessage);
  });

  test("Q7: message.created and message.updated frames render the quote for each recipient", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 1 });
    const ownerSocket = await connect(target(), owner);
    const joinerSocket = await connect(target(), joiner);
    try {
      const reply = await quoteOk(target(), member, room.id, old[0].id, "frame check");
      const ownerCreated = await nextEvent(ownerSocket, "message.created", room.id, reply.id);
      const joinerCreated = await nextEvent(joinerSocket, "message.created", room.id, reply.id);
      expect((ownerCreated.data.message as Message).quotedMessage).toEqual(reply.quotedMessage);
      expect((joinerCreated.data.message as Message).quotedMessage).toEqual(UNAVAILABLE_QUOTE);

      await reactOk(target(), owner, room.id, reply.id, "👍");
      const ownerUpdated = await nextEvent(ownerSocket, "message.updated", room.id, reply.id);
      const joinerUpdated = await nextEvent(joinerSocket, "message.updated", room.id, reply.id);
      expect((ownerUpdated.data.message as Message).quotedMessage).toEqual(reply.quotedMessage);
      expect((joinerUpdated.data.message as Message).quotedMessage).toEqual(UNAVAILABLE_QUOTE);

      // A member whose cut hides the quote causes the event: the others still get the whole summary.
      await reactOk(target(), joiner, room.id, reply.id, "🎉");
      const ownerAfterJoinerReact = await ownerSocket.next(
        (f) =>
          f.type === "event" &&
          (f.event as { type: string; data: { message?: Message } }).type === "message.updated" &&
          (f.event as { data: { message?: Message } }).data.message?.id === reply.id &&
          ((f.event as { data: { message?: Message } }).data.message?.reactions.length ?? 0) === 2,
        5000,
      );
      expect(((ownerAfterJoinerReact.event as { data: { message: Message } }).data.message).quotedMessage).toEqual(reply.quotedMessage);
      await json(await pin(target(), joiner, room.id, reply.id), 200);
      const ownerAfterPin = await ownerSocket.next(
        (f) =>
          f.type === "event" &&
          (f.event as { type: string; data: { message?: Message } }).type === "message.updated" &&
          (f.event as { data: { message?: Message } }).data.message?.pinnedAt !== null &&
          (f.event as { data: { message?: Message } }).data.message?.id === reply.id,
        5000,
      );
      expect(((ownerAfterPin.event as { data: { message: Message } }).data.message).quotedMessage).toEqual(reply.quotedMessage);
    } finally {
      ownerSocket.close();
      joinerSocket.close();
    }
  });

  test("Q8: leaving and rejoining while the setting is off makes the quote unavailable; the author leaving does not", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const author = await person(target(), "member", org.orgId);
    const reader = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, [author.userId, reader.userId]);
    const original = await say(target(), author, room.id, "before everything");
    const authorName = await displayNameOf(target(), owner, room.id, author.userId);

    await setHistoryOk(target(), owner, room.id, false);
    expect((await leaveConversation(target(), reader, room.id)).status).toBe(204);
    await addMembersOk(target(), owner, room.id, [reader.userId]);
    expect((await leaveConversation(target(), author, room.id)).status).toBe(204);

    const reply = await quoteOk(target(), owner, room.id, original.id, "quoting after the author left");
    expectAvailableQuote(reply, original, authorName, "before everything");
    expect((await messageOk(target(), reader, room.id, reply.id)).quotedMessage).toEqual(UNAVAILABLE_QUOTE);
    expect((await messageOk(target(), owner, room.id, reply.id)).quotedMessage).toEqual(reply.quotedMessage);
  });

  test("Q9: replyToMessageId is part of the request hash, and a replay returns the first message", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const first = await say(target(), org.admin, room.id, "first");
    const second = await say(target(), org.admin, room.id, "second");

    const k = key();
    const sent = await json<Message>(await quote(target(), org.member, room.id, first.id, "reply", {}, k), 201);
    const replayed = await json<Message>(await quote(target(), org.member, room.id, first.id, "reply", {}, k), 201);
    expect(replayed).toEqual(sent);
    // The replay accepts the id in another letter case: ids are compared lower-case.
    expect((await quote(target(), org.member, room.id, first.id.toUpperCase(), "reply", {}, k)).status).toBe(201);

    await expectErrorEnvelope(await quote(target(), org.member, room.id, second.id, "reply", {}, k), "conflict");
    await expectErrorEnvelope(await send(target(), org.member, room.id, { body: "reply" }, k), "conflict");

    // A key first used without a quote conflicts with the same body plus a quote.
    const plainKey = key();
    expect((await send(target(), org.member, room.id, { body: "plain" }, plainKey)).status).toBe(201);
    await expectErrorEnvelope(await quote(target(), org.member, room.id, first.id, "plain", {}, plainKey), "conflict");

    expect((await page(org.member, room.id)).data.filter((m) => m.quotedMessage !== null)).toHaveLength(1);
  });

  test("Q10: a replay after the quoted message became hidden from the sender still returns the first message", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const sender = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, [sender.userId]);
    const original = await say(target(), owner, room.id, "the quoted one");
    const k = key();
    const sent = await json<Message>(await quote(target(), sender, room.id, original.id, "my reply", {}, k), 201);

    await setHistoryOk(target(), owner, room.id, false);
    expect((await leaveConversation(target(), sender, room.id)).status).toBe(204);
    await addMembersOk(target(), owner, room.id, [sender.userId]);

    const replayed = await json<Message>(await quote(target(), sender, room.id, original.id, "my reply", {}, k), 201);
    expect(replayed.id).toBe(sent.id);
    expect(replayed.quotedMessage).toEqual(UNAVAILABLE_QUOTE);
    // A new key is refused: the sender can no longer see the target.
    await quoteRefusal(await quote(target(), sender, room.id, original.id, "my reply"));
  });

  test("Q11: an archived group refuses a quote with 409 before the target is checked", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const original = await say(target(), org.admin, room.id, "keep this");
    const k = key();
    const sent = await json<Message>(await quote(target(), org.member, room.id, original.id, "before archive", {}, k), 201);
    expect((await api(target(), "POST", `/v1/conversations/${room.id}/archive`, { cookie: org.member.cookie })).status).toBe(204);

    await expectErrorEnvelope(await quote(target(), org.member, room.id, crypto.randomUUID(), "after"), "conversation_archived");
    // A replay of the earlier send still answers.
    expect((await json<Message>(await quote(target(), org.member, room.id, original.id, "before archive", {}, k), 201)).id).toBe(sent.id);
  });
});
