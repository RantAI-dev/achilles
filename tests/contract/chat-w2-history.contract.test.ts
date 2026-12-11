// W2-13 acceptance: the group setting "new members can see chat history". This suite covers the
// settings route (check order 1-8), the wire fields, the cut's lifecycle (the default, members
// present at the flip, on then off again, leave and rejoin), a restricted notification after a
// rejoin, the external-group add, an assign-owner newcomer, a replay of a now-hidden send, the
// per-conversation and per-message limits, and the filtered socket events. The read paths under a
// cut are in chat-w2-history-reads.contract.test.ts. Runs on the server and the demo transport.
// Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { REACTION_SET } from "../../apps/web/src/modules/chat/reactionSet.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import {
  CONVERSATION_KEYS,
  type Conversation,
  createChannel,
  externalPair,
  fields,
  getConversation,
  type Message,
  messagesPage,
  openDm,
  type Page,
  say,
  send,
} from "./chat-fixtures.ts";
import { getMessage, nextEvent, pin, pinsPage, react, replyOk, seen } from "./chat-w2-actions.ts";
import { sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { assignOwner, dissolve } from "./chat-w2-dissolve-actions.ts";
import { addMembers, connectContacts, createExternalGroup } from "./chat-w2-pr3b-actions.ts";
import { listAllNotifications, waitForNotifications } from "./notify-fixtures.ts";
import { connect } from "./ws-fixtures.ts";
import { addMembersOk, cutRoom, historyAudits, setHistory, setHistoryOk, setHistoryRaw } from "./chat-w2-history-actions.ts";

setDefaultTimeout(120_000);

const NIL = "00000000-0000-0000-0000-000000000000";

describeContract("chat", (target) => {
  const archive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
  const unarchive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/unarchive`, { cookie: who.cookie });
  const setRole = (who: Person, id: string, userId: string, role: string) =>
    api(target(), "PATCH", `/v1/conversations/${id}/members/${userId}`, { cookie: who.cookie, body: { role } });
  const leave = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/leave`, { cookie: who.cookie });

  test("S1: the settings route answers 200 to the owner and a group admin; members, guests and outsiders are refused", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const admin = await person(target(), "member", org.orgId);
    const member = await person(target(), "member", org.orgId);
    const guest = await person(target(), "guest", org.orgId);
    const room = await createChannel(target(), owner, [admin.userId, member.userId, guest.userId]);
    await json(await setRole(owner, room.id, admin.userId, "admin"), 200);
    expect((await setHistoryOk(target(), owner, room.id, false)).historyVisibleToNewMembers).toBe(false);
    expect((await setHistoryOk(target(), admin, room.id, true)).historyVisibleToNewMembers).toBe(true);

    await expectErrorEnvelope(await setHistory(target(), member, room.id, { historyVisibleToNewMembers: true }), "permission_denied");
    await expectErrorEnvelope(await setHistory(target(), guest, room.id, { historyVisibleToNewMembers: true }), "permission_denied");

    const outsider = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await setHistory(target(), outsider, room.id, { historyVisibleToNewMembers: true }), "not_found");
    // No org-admin bypass, like the W2-9 role PATCH.
    await expectErrorEnvelope(await setHistory(target(), org.admin, room.id, { historyVisibleToNewMembers: true }), "not_found");
    const other = await orgWithRoles(target());
    await expectErrorEnvelope(await setHistory(target(), other.owner, room.id, { historyVisibleToNewMembers: true }), "not_found");
    await expectErrorEnvelope(await setHistory(target(), owner, NIL, { historyVisibleToNewMembers: true }), "not_found");
    await expectErrorEnvelope(await setHistory(target(), owner, "not-a-uuid", { historyVisibleToNewMembers: true }), "invalid_request");

    const dm = await json<Conversation>(await openDm(target(), owner, "dm", member.userId), 201);
    await expectErrorEnvelope(await setHistory(target(), owner, dm.id, { historyVisibleToNewMembers: false }), "conflict");
    expect(await getConversation(target(), owner, dm.id)).toMatchObject({ historyVisibleToNewMembers: true, hiddenThroughSeq: null });
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    await expectErrorEnvelope(await setHistory(target(), a, ext.id, { historyVisibleToNewMembers: false }), "conflict");
    expect(await getConversation(target(), a, ext.id)).toMatchObject({ historyVisibleToNewMembers: true, hiddenThroughSeq: null });
  });

  test("S2: bad bodies are 400 and are parsed before the caller's membership is checked", async () => {
    const { org, owner, room } = await cutRoom(target(), { oldCount: 1 });
    const outsider = await person(target(), "member", org.orgId);
    const pointer = "/historyVisibleToNewMembers";

    expect(new Set(await fields(await setHistory(target(), owner, room.id, {})))).toEqual(new Set([pointer]));
    expect(new Set(await fields(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: "yes" })))).toEqual(new Set([pointer]));
    expect(new Set(await fields(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: null })))).toEqual(new Set([pointer]));
    expect(new Set(await fields(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: 1 })))).toEqual(new Set([pointer]));
    // An unknown key is reported on its own pointer.
    expect(await fields(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: true, force: true }))).toContain("/force");
    await expectErrorEnvelope(
      await setHistoryRaw(target(), owner, room.id, '{"historyVisibleToNewMembers":true,"historyVisibleToNewMembers":false}'),
      "invalid_request",
    );
    await expectErrorEnvelope(await setHistoryRaw(target(), owner, room.id, "[]"), "invalid_request");
    await expectErrorEnvelope(await setHistoryRaw(target(), owner, room.id, '"nope"'), "invalid_request");
    await expectErrorEnvelope(await setHistory(target(), outsider, room.id, {}), "invalid_request");
    expect((await getConversation(target(), owner, room.id)).historyVisibleToNewMembers).toBe(false);
  });

  test("S3: a changed value writes one audit and one event and names the wire fields; an unchanged value writes nothing", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const member = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, [member.userId]);
    const watcher = await connect(target(), member);
    try {
      const off = await setHistoryOk(target(), owner, room.id, false);
      expect(off).toMatchObject({ id: room.id, historyVisibleToNewMembers: false, hiddenThroughSeq: null });
      const ev = await nextEvent(watcher, "conversation.history_visibility_changed", room.id);
      expect(ev.tenantId).toBe(org.orgId);
      expect(ev.data).toEqual({ conversationId: room.id, historyVisibleToNewMembers: false, changedBy: owner.userId });
      expect(await getConversation(target(), member, room.id)).toMatchObject({ historyVisibleToNewMembers: false, hiddenThroughSeq: null });
      expect(await historyAudits(target(), org.orgId)).toHaveLength(1);

      expect((await setHistoryOk(target(), owner, room.id, false)).historyVisibleToNewMembers).toBe(false);
      const sentinel = await say(target(), owner, room.id, "sentinel");
      await nextEvent(watcher, "message.created", room.id, sentinel.id);
      expect(seen(watcher, "conversation.history_visibility_changed", room.id)).toEqual([]);
      expect(await historyAudits(target(), org.orgId)).toHaveLength(1);
    } finally {
      watcher.close();
    }
  });

  test("S4: an archived group refuses the route even for an unchanged value; a dissolved group is 404", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, []);
    await setHistoryOk(target(), owner, room.id, false);

    expect((await archive(owner, room.id)).status).toBe(204);
    await expectErrorEnvelope(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: true }), "conversation_archived");
    await expectErrorEnvelope(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: false }), "conversation_archived");
    expect(await historyAudits(target(), org.orgId)).toHaveLength(1);

    expect((await unarchive(owner, room.id)).status).toBe(204);
    expect((await dissolve(target(), owner, room.id)).status).toBe(204);
    await expectErrorEnvelope(await setHistory(target(), owner, room.id, { historyVisibleToNewMembers: true }), "not_found");
  });

  test("S5: with the default setting a member added later sees the full history with no cut", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const joiner = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, []);
    await say(target(), owner, room.id, "first");
    await say(target(), owner, room.id, "second");
    await addMembersOk(target(), owner, room.id, [joiner.userId]);

    const view = await getConversation(target(), joiner, room.id);
    expect(Object.keys(view).sort()).toEqual(CONVERSATION_KEYS);
    expect(view).toMatchObject({ historyVisibleToNewMembers: true, hiddenThroughSeq: null, unreadCount: 2 });
    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data.map((m) => m.body)).toEqual(["first", "second"]);
  });

  test("S6: members present at the flip keep everything, and on then off again never re-cuts them", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    expect(await getConversation(target(), member, room.id)).toMatchObject({ historyVisibleToNewMembers: false, hiddenThroughSeq: null });
    expect((await json<Page<Message>>(await messagesPage(target(), member, room.id), 200)).data).toHaveLength(2);

    await setHistoryOk(target(), owner, room.id, true);
    expect(await getConversation(target(), joiner, room.id)).toMatchObject({ historyVisibleToNewMembers: true, hiddenThroughSeq: null });
    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data.map((m) => m.id)).toEqual(old.map((m) => m.id));

    await setHistoryOk(target(), owner, room.id, false);
    expect(await getConversation(target(), joiner, room.id)).toMatchObject({ historyVisibleToNewMembers: false, hiddenThroughSeq: null });
    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data).toHaveLength(2);
    expect(await getConversation(target(), member, room.id)).toMatchObject({ hiddenThroughSeq: null });
  });

  test("S7: rejoining while the setting is off cuts from the rejoin; rejoining while it is on does not", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const joiner = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, [joiner.userId]);
    const kept = await say(target(), owner, room.id, "kept");

    // On: a leave and rejoin keeps the whole history.
    expect((await leave(joiner, room.id)).status).toBe(204);
    await addMembersOk(target(), owner, room.id, [joiner.userId]);
    expect(await getConversation(target(), joiner, room.id)).toMatchObject({ hiddenThroughSeq: null, unreadCount: 1 });
    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data.map((m) => m.id)).toEqual([kept.id]);

    // Off: the cut is the counter at the rejoin.
    await setHistoryOk(target(), owner, room.id, false);
    expect((await leave(joiner, room.id)).status).toBe(204);
    await say(target(), owner, room.id, "while away");
    await addMembersOk(target(), owner, room.id, [joiner.userId]);
    expect(await getConversation(target(), joiner, room.id)).toMatchObject({ hiddenThroughSeq: 2, unreadCount: 0 });
    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data).toEqual([]);
    await expectErrorEnvelope(await getMessage(target(), joiner, room.id, kept.id), "not_found");
    const fresh = await say(target(), owner, room.id, "after the rejoin");
    expect((await json<Page<Message>>(await messagesPage(target(), joiner, room.id), 200)).data.map((m) => m.id)).toEqual([fresh.id]);
  });

  test("S8: an old mention notification comes back restricted for a rejoiner with a cut", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const member = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, [member.userId]);
    const sent = await sendWithMentions(target(), owner, room.id, { body: "@you before you left", mentionUserIds: [member.userId] });
    expect(sent.status).toBe(201);
    const mentioned = ((await sent.json()) as { id: string }).id;
    const [note] = await waitForNotifications(target(), member, (l) => l.length === 1);
    expect(note.isRestricted).toBe(false);

    expect((await leave(member, room.id)).status).toBe(204);
    await say(target(), owner, room.id, "while away");
    await setHistoryOk(target(), owner, room.id, false);
    await addMembersOk(target(), owner, room.id, [member.userId]);
    await expectErrorEnvelope(await getMessage(target(), member, room.id, mentioned), "not_found");

    const [after] = await listAllNotifications(target(), member);
    expect(after).toMatchObject({ id: note.id, isRestricted: true, target: null, preview: null });
    expect(JSON.stringify(after)).not.toContain(room.id);
  });

  test("S9: an external group added while off sees its members_added notice and starts with one unread", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    await connectContacts(target(), org.member, contact);
    const colleague = await person(target(), "member", contact.orgId);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);
    const hidden = await say(target(), org.member, room.id, "before");
    await say(target(), org.member, room.id, "still before");
    await setHistoryOk(target(), org.member, room.id, false);

    expect((await json(await addMembers(target(), contact, room.id, { userIds: [colleague.userId] }), 200)).id).toBe(room.id);
    const view = await getConversation(target(), colleague, room.id);
    expect(view).toMatchObject({ historyVisibleToNewMembers: false, hiddenThroughSeq: 2, unreadCount: 1 });
    const page = await json<Page<Message>>(await messagesPage(target(), colleague, room.id), 200);
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      kind: "system",
      system: { type: "members_added", actorId: contact.userId, userIds: [colleague.userId] },
    });
    expect(view.lastMessage).toMatchObject({ id: page.data[0].id });
    await expectErrorEnvelope(await getMessage(target(), colleague, room.id, hidden.id), "not_found");
  });

  test("S10: an assign-owner newcomer reads the whole history even while the setting is off", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), lead, []);
    await say(target(), lead, room.id, "kept one");
    await say(target(), lead, room.id, "kept two");
    await setHistoryOk(target(), lead, room.id, false);
    expect((await leave(lead, room.id)).status).toBe(204);

    const newcomer = await person(target(), "member", org.orgId);
    expect((await assignOwner(target(), org.admin, room.id, { userId: newcomer.userId })).status).toBe(204);
    const view = await getConversation(target(), newcomer, room.id);
    expect(view).toMatchObject({ historyVisibleToNewMembers: false, hiddenThroughSeq: null, unreadCount: 0 });
    expect((await json<Page<Message>>(await messagesPage(target(), newcomer, room.id), 200)).data.map((m) => m.body)).toEqual([
      "kept one",
      "kept two",
    ]);
  });

  test("S11: a replayed send of a message its sender can no longer see still returns it", async () => {
    const { owner, member, room } = await cutRoom(target(), { oldCount: 2 });
    const key = `replay-${Bun.randomUUIDv7()}`;
    const mine = await json<Message>(await send(target(), member, room.id, { body: "my own words" }, key), 201);
    const replyKey = `replay-reply-${Bun.randomUUIDv7()}`;
    const replyBody = { body: "my own reply", threadRootId: mine.id };
    await json<Message>(await send(target(), member, room.id, replyBody, replyKey), 201);
    expect((await leave(member, room.id)).status).toBe(204);
    await say(target(), owner, room.id, "newer");
    await addMembersOk(target(), owner, room.id, [member.userId]);
    // The sender's new cut hides the message it sent.
    await expectErrorEnvelope(await getMessage(target(), member, room.id, mine.id), "not_found");

    const replay = await json<Message>(await send(target(), member, room.id, { body: "my own words" }, key), 201);
    expect(replay.id).toBe(mine.id);
    expect(replay.body).toBe("my own words");
    // A reply replay checks threadRootId first, and the root now reads as unknown (PR2 order).
    expect(new Set(await fields(await send(target(), member, room.id, replyBody, replyKey)))).toEqual(new Set(["/threadRootId"]));
  });

  test("S12: the pin and emoji limits stay per conversation and per message, not per viewer", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const joiner = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, []);
    for (let i = 0; i < 60; i++) await json(await pin(target(), owner, room.id, (await say(target(), owner, room.id, `old ${i}`)).id), 200);
    await setHistoryOk(target(), owner, room.id, false);
    await addMembersOk(target(), owner, room.id, [joiner.userId]);
    for (let i = 0; i < 40; i++) {
      const m = await say(target(), joiner, room.id, `new ${i}`);
      await json(await pin(target(), joiner, room.id, m.id), 200);
    }
    const overflow = await say(target(), joiner, room.id, "overflow");

    // The joiner sees 40 of the 100 existing pins, and the conversation limit binds both sides.
    await expectErrorEnvelope(await pin(target(), joiner, room.id, overflow.id), "conflict");
    await expectErrorEnvelope(await pin(target(), owner, room.id, overflow.id), "conflict");
    expect((await json<Page<Message>>(await pinsPage(target(), joiner, room.id, "limit=100"), 200)).data).toHaveLength(40);

    // The emoji limit is per message: 20 distinct emoji fit, the 21st is refused.
    for (const emoji of REACTION_SET.slice(0, 20)) expect((await react(target(), joiner, room.id, overflow.id, emoji)).status).toBe(200);
    await expectErrorEnvelope(await react(target(), joiner, room.id, overflow.id, REACTION_SET[20]), "conflict");
  });

  test("S13: a cut member receives no message.created or message.updated about a hidden message", async () => {
    const { owner, member, joiner, room, old } = await cutRoom(target(), { oldCount: 2 });
    const joinerSock = await connect(target(), joiner);
    const memberSock = await connect(target(), member);
    try {
      const reply = await replyOk(target(), owner, room.id, old[0].id, "hidden reply");
      expect((await react(target(), owner, room.id, old[1].id, "👍")).status).toBe(200);
      await json(await pin(target(), owner, room.id, old[1].id), 200);
      const sentinel = await say(target(), owner, room.id, "visible sentinel");

      // The control member still receives everything about the old messages.
      await nextEvent(memberSock, "message.created", room.id, reply.id);
      await nextEvent(memberSock, "message.updated", room.id, old[1].id);
      await nextEvent(memberSock, "message.updated", room.id, old[1].id);
      await nextEvent(joinerSock, "message.created", room.id, sentinel.id);
      expect(seen(joinerSock, "message.created", room.id, reply.id)).toEqual([]);
      expect(seen(joinerSock, "message.updated", room.id, old[1].id)).toEqual([]);
      expect(seen(joinerSock, "message.updated", room.id, old[0].id)).toEqual([]);
    } finally {
      joinerSock.close();
      memberSock.close();
    }
  });
});
