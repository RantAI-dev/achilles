// W2-1 acceptance (PR3b): cards, the built-in `chat.poll`, and card actions (behaviours C1-C11).
// Runs on the server and the demo transport. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import { exec } from "./fixtures.ts";
import {
  type Conversation,
  createChannel,
  externalPair,
  key,
  type Message,
  MESSAGE_KEYS,
  messagesPage,
  openDm,
  outboxSettled,
  say,
  send,
} from "./chat-fixtures.ts";
import { nextEvent, seen } from "./chat-w2-actions.ts";
import {
  cardAction,
  cardOf,
  closePoll,
  connectContacts,
  contactRowIdFor,
  createExternalGroup,
  expectFieldSet,
  pollBody,
  pollOk,
  postCard,
  revokeContact,
  vote,
  voteAction,
  voteCount,
} from "./chat-w2-pr3b-actions.ts";
import { connect } from "./ws-fixtures.ts";
import { grantConversation, syncOrgTuples, oldAsset } from "./workspace-fixtures.ts";

setDefaultTimeout(120_000);

/** The keys every CardView carries (docs/chat.md "Shapes"). */
const CARD_VIEW_KEYS = ["actions", "cardType", "fields", "status", "text", "title"];

describeContract("chat", (target) => {
  test("C1: a poll is created as a card message and every member receives it", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    const memberSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);
    try {
      const card = await json<Message>(await postCard(target(), org.member, room.id, pollBody("Lunch?", ["A", "B"])), 201);
      expectCamelCaseKeys(card);
      expect(Object.keys(card).sort()).toEqual(MESSAGE_KEYS);
      expect(card).toMatchObject({ kind: "card", body: "Lunch?", rev: 0, system: null });
      expect(Object.keys(cardOf(card)).sort()).toEqual(CARD_VIEW_KEYS);
      expect(cardOf(card)).toMatchObject({ cardType: "chat.poll", title: "Lunch?" });

      for (const sock of [memberSock, adminSock]) {
        const ev = await nextEvent(sock, "message.created", room.id, card.id);
        expect((ev.data.message as Message).kind).toBe("card");
      }
    } finally {
      memberSock.close();
      adminSock.close();
    }
  });

  test("C2: an unknown type, duplicate or single option, and a missing key are 400, reported together", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);

    await expectFieldSet(await postCard(target(), org.member, room.id, { cardType: "chat.nope", input: pollBody("Q", ["A", "B"]).input }), [
      "/cardType",
    ]);
    await expectFieldSet(await postCard(target(), org.member, room.id, pollBody("Q", ["A", "A"])), ["/input/options/1"]);
    await expectFieldSet(await postCard(target(), org.member, room.id, pollBody("Q", ["A"])), ["/input/options"]);
    await expectFieldSet(await postCard(target(), org.member, room.id, pollBody("Q", ["A", "B"]), null), ["Idempotency-Key"]);
    await expectFieldSet(await postCard(target(), org.member, room.id, { cardType: "chat.nope", input: {} }, null), [
      "Idempotency-Key",
      "/cardType",
    ]);
  });

  test("C2b: a member cannot post a document card by hand", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const asset = await oldAsset(target(), org.member, "doc", "Plan");
    await expectFieldSet(
      await postCard(target(), org.member, room.id, { cardType: "docs.document", input: { assetId: asset.id } }),
      ["/cardType"],
    );
  });

  test("C3: a guest cannot create a card, but a guest can vote on one", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.guest.userId]);
    await expectErrorEnvelope(await postCard(target(), org.guest, room.id, pollBody("Q", ["A", "B"])), "permission_denied");

    const card = await pollOk(target(), org.member, room.id, "Q", ["A", "B"]);
    expect((await vote(target(), org.guest, room.id, card, "A")).status).toBe(200);
  });

  test("C4: replay returns the same card with no second event; another body or a text key is 409", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const adminSock = await connect(target(), org.admin);
    try {
      const k = key();
      const first = await json<Message>(await postCard(target(), org.member, room.id, pollBody("Same", ["A", "B"]), k), 201);
      const replay = await json<Message>(await postCard(target(), org.member, room.id, pollBody("Same", ["A", "B"]), k), 201);
      expect(replay.id).toBe(first.id);

      await expectErrorEnvelope(await postCard(target(), org.member, room.id, pollBody("Other", ["A", "B"]), k), "conflict");

      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(adminSock, "message.created", room.id, sentinel.id);
      // The first send's event is still unread; the replay adds none.
      expect(seen(adminSock, "message.created", room.id, first.id)).toHaveLength(1);

      const textKey = key();
      expect((await send(target(), org.member, room.id, { body: "plain" }, textKey)).status).toBe(201);
      await expectErrorEnvelope(await postCard(target(), org.member, room.id, pollBody("Q", ["A", "B"]), textKey), "conflict");
    } finally {
      adminSock.close();
    }
  });

  test("C5: a vote returns 200, raises rev, sets the option's count to 1, and tells every member", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const card = await pollOk(target(), org.member, room.id, "Pick", ["A", "B"]);
    const memberSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);
    try {
      const voted = await json<Message>(await vote(target(), org.admin, room.id, card, "A"), 200);
      expect(voted.rev).toBe(card.rev + 1);
      expect(voteCount(voted, "A")).toBe("1");
      expect(voteAction(voted, "A").selectedUserIds).toContain(org.admin.userId);
      for (const sock of [memberSock, adminSock]) {
        const ev = await nextEvent(sock, "message.updated", room.id, card.id);
        expect((ev.data.message as Message).rev).toBe(voted.rev);
      }
    } finally {
      memberSock.close();
      adminSock.close();
    }
  });

  test("C6: the same vote again changes nothing: 200, same rev, no message.updated", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const card = await pollOk(target(), org.member, room.id, "Again", ["A", "B"]);
    const first = await json<Message>(await vote(target(), org.admin, room.id, card, "A"), 200);
    // The first vote's own message.updated must be published before the watcher connects, or a
    // slow dispatcher hands it to the watcher and it reads as the second vote's frame (W2-20).
    await outboxSettled(room.id);
    const watcher = await connect(target(), org.member);
    try {
      const again = await json<Message>(await vote(target(), org.admin, room.id, card, "A"), 200);
      expect(again.rev).toBe(first.rev);
      const sentinel = await say(target(), org.admin, room.id, "sentinel");
      await nextEvent(watcher, "message.created", room.id, sentinel.id);
      expect(seen(watcher, "message.updated", room.id, card.id)).toEqual([]);
    } finally {
      watcher.close();
    }
  });

  test("C7: moving a vote to another option moves the counts and raises rev", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const card = await pollOk(target(), org.member, room.id, "Move", ["A", "B"]);
    const onA = await json<Message>(await vote(target(), org.admin, room.id, card, "A"), 200);
    const onB = await json<Message>(await vote(target(), org.admin, room.id, onA, "B"), 200);
    expect(onB.rev).toBe(onA.rev + 1);
    expect(voteCount(onB, "A")).toBe("0");
    expect(voteCount(onB, "B")).toBe("1");
    expect(voteAction(onB, "B").selectedUserIds).toEqual([org.admin.userId]);
  });

  test("C8: only the author closes a poll; a closed poll refuses votes and closing again changes nothing", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const card = await pollOk(target(), org.member, room.id, "Close", ["A", "B"]);

    await expectErrorEnvelope(await closePoll(target(), org.admin, room.id, card.id), "permission_denied");

    const closed = await json<Message>(await closePoll(target(), org.member, room.id, card.id), 200);
    expect(cardOf(closed).status).toBe("Closed");
    expect(cardOf(closed).actions.every((a) => a.isDisabled)).toBe(true);

    await expectErrorEnvelope(await vote(target(), org.admin, room.id, closed, "A"), "conflict");

    const again = await json<Message>(await closePoll(target(), org.member, room.id, card.id), 200);
    expect(again.rev).toBe(closed.rev);
  });

  test("C9: card-action checks: text message 409, unknown actionId and optionId 400, non-member 404, malformed id 400", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const card = await pollOk(target(), org.member, room.id, "Checks", ["A", "B"]);
    const text = await say(target(), org.member, room.id, "not a card");

    await expectErrorEnvelope(await cardAction(target(), org.admin, room.id, text.id, { actionId: "vote", value: { optionId: "o0" } }), "conflict");
    await expectFieldSet(await cardAction(target(), org.admin, room.id, card.id, { actionId: "nope" }), ["/actionId"]);
    await expectFieldSet(
      await cardAction(target(), org.admin, room.id, card.id, { actionId: "vote", value: { optionId: "o99" } }),
      ["/value/optionId"],
    );

    const outsider = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await cardAction(target(), outsider, room.id, card.id, { actionId: "close" }), "not_found");

    const malformed = await api(target(), "POST", `/v1/conversations/${room.id}/messages/not-a-uuid/card-actions`, {
      cookie: org.admin.cookie,
      body: { actionId: "close" },
    });
    await expectErrorEnvelope(malformed, "invalid_request");
  });

  test("C10: an ext_dm whose contact pair was revoked refuses new cards (403) and actions on existing cards (403)", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const card = await pollOk(target(), a, ext.id, "Before", ["A", "B"]);

    expect((await revokeContact(target(), a, await contactRowIdFor(target(), a, b))).status).toBe(204);

    await expectErrorEnvelope(await postCard(target(), a, ext.id, pollBody("After", ["A", "B"])), "permission_denied");
    await expectErrorEnvelope(await cardAction(target(), b, ext.id, card.id, { actionId: "vote", value: voteAction(card, "A").value }), "permission_denied");
  });

  test("C11: an external member votes on a card in an external group across both orgs", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);
    const card = await pollOk(target(), org.member, room.id, "Across", ["A", "B"]);

    const hostSock = await connect(target(), org.member);
    try {
      const voted = await json<Message>(await vote(target(), contact, room.id, card, "B"), 200);
      expect(voteAction(voted, "B").selectedUserIds).toContain(contact.userId);
      const ev = await nextEvent(hostSock, "message.updated", room.id, card.id);
      expect((ev.data.message as Message).rev).toBe(voted.rev);
    } finally {
      hostSock.close();
    }
  });
});

// Server only: `chat card rows` is not a migrated module, so the demo half never registers it. No
// route makes a document card, so the rows are written as one made from a chat left them.
describeContract("chat card rows", (target) => {
  test("a card of a document made from the chat shows, names its file and opens it", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const title = "Rencana peluncuran Q1";
    const asset = await oldAsset(target(), org.member, "doc", title);
    await grantConversation(target(), org.orgId, asset.id, room.id, "editor", org.member.userId);

    const value = { assetId: asset.id };
    const open = { id: "open", label: "Open document", style: "primary", value, isDisabled: false, allowedUserIds: null, selectedUserIds: [] };
    const text = "Contract User created a document. Members of this chat in the same organization can edit it.";
    const view = { cardType: "docs.document", title, text, status: null, fields: [], actions: [open] };
    const payload = { v: 1, cardType: "docs.document", state: value, view };
    const messageId = Bun.randomUUIDv7();
    const clientMsgId = `docs.document.${asset.id}`;
    await exec("UPDATE chat_channel_counters SET last_seq = last_seq + 1, updated_at = clock_timestamp() WHERE conversation_id = $1", room.id);
    await exec(
      "INSERT INTO messages (id, conversation_id, seq, sender_org_id, sender_id, client_msg_id, request_hash, kind, body, payload) " +
        "VALUES ($1, $2, (SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $2), $3, $4, $5, " +
        "sha256(convert_to($5, 'UTF8')), 'card', $6, ($7::text)::jsonb)",
      messageId,
      room.id,
      org.orgId,
      org.member.userId,
      clientMsgId,
      title,
      JSON.stringify(payload),
    );
    await exec(
      "UPDATE conversation_members SET last_read_seq = (SELECT last_seq FROM chat_channel_counters WHERE conversation_id = $1) " +
        "WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3",
      room.id,
      org.orgId,
      org.member.userId,
    );
    await exec("UPDATE conversations SET last_message_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1", room.id);

    const shown = async () => {
      const page = await json<{ data: Message[] }>(await messagesPage(target(), org.admin, room.id), 200);
      return page.data.filter((message) => message.card?.cardType === "docs.document");
    };
    const cards = await shown();
    expect(cards.map((message) => message.id)).toEqual([messageId]);
    expect(cards[0].senderId).toBe(org.member.userId);
    expect(cardOf(cards[0])).toMatchObject({ title, text });
    expect(cardOf(cards[0]).actions.map((action) => [action.id, action.value])).toEqual([["open", value]]);
    expect((await api(target(), "GET", `/v1/workspace/assets/${asset.id}`, { cookie: org.admin.cookie })).status).toBe(200);

    const acted = await cardAction(target(), org.admin, room.id, messageId, { actionId: "open", value });
    expect(acted.status).toBe(200);
    expect((await shown()).map((message) => [message.id, message.rev])).toEqual([[messageId, cards[0].rev]]);
  });
});
