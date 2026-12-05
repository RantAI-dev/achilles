// W2-17 acceptance: the quoted author gets one `chat_quote_reply`, deduped with mentions, @all and
// thread replies, never in a DM and never to someone who cannot see the quoted message
// (docs/notifications.md). Runs on the server and the demo transport. Written by the lead before the
// build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Conversation, createChannel, type Message, openDm, readyBlob, say, send } from "./chat-fixtures.ts";
import { replyOk } from "./chat-w2-actions.ts";
import { leaveConversation } from "./chat-w2-pr3b-actions.ts";
import { addMembersOk, setHistoryOk } from "./chat-w2-history-actions.ts";
import { quoteOk } from "./chat-w2-quote-actions.ts";
import {
  enableDnd,
  listAllNotifications,
  type Notification,
  settle,
  waitForNotifications,
} from "./notify-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("notifications", (target) => {
  const ofKind = (list: Notification[], kind: string) => list.filter((n) => n.kind === kind);
  const about = (list: Notification[], messageId: string) =>
    list.filter((n) => n.target?.id === messageId);

  async function kindsAbout(who: Person, messageId: string): Promise<string[]> {
    await settle(target());
    return about(await listAllNotifications(target(), who), messageId).map((n) => n.kind);
  }

  test("QN1: the quoted author gets chat_quote_reply about the quoting message; the sender gets nothing", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const original = await say(target(), org.admin, room.id, "my question");
    const reply = await quoteOk(target(), org.member, room.id, original.id, "my answer");

    const list = await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_quote_reply").length === 1);
    expect(ofKind(list, "chat_quote_reply")[0]).toMatchObject({
      source: "chat",
      actorId: org.member.userId,
      target: { type: "message", id: reply.id, parentId: room.id },
      preview: "my answer",
      count: 1,
      isSilent: false,
      isRestricted: false,
    });
    expect(await kindsAbout(org.member, reply.id)).toEqual([]);
    // A bystander who wrote nothing quoted gets nothing about it.
    expect(await kindsAbout(org.owner, reply.id)).toEqual([]);
  });

  test("QN2: quoting your own message notifies nobody", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const original = await say(target(), org.member, room.id, "mine");
    const reply = await quoteOk(target(), org.member, room.id, original.id, "still mine");
    expect(await kindsAbout(org.member, reply.id)).toEqual([]);
    expect(await kindsAbout(org.admin, reply.id)).toEqual([]);
  });

  test("QN3: a quote that also mentions the author, directly or with @all, gives one chat_mention", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const original = await say(target(), org.admin, room.id, "question");

    const direct = await quoteOk(target(), org.member, room.id, original.id, "@Admin answer", { mentionUserIds: [org.admin.userId] });
    await waitForNotifications(target(), org.admin, (l) => about(l, direct.id).length === 1);
    expect(await kindsAbout(org.admin, direct.id)).toEqual(["chat_mention"]);

    const all = await quoteOk(target(), org.member, room.id, original.id, "@all answer", { hasMentionAll: true });
    await waitForNotifications(target(), org.admin, (l) => about(l, all.id).length === 1);
    expect(await kindsAbout(org.admin, all.id)).toEqual(["chat_mention"]);
  });

  test("QN4: a quote inside a thread notifies the quoted replier once, as chat_quote_reply", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const root = await say(target(), org.member, room.id, "root");
    const earlier = await replyOk(target(), org.admin, room.id, root.id, "earlier reply");
    await waitForNotifications(target(), org.member, (l) => ofKind(l, "chat_thread_reply").length === 1);

    const reply = await quoteOk(target(), org.owner, room.id, earlier.id, "quoting the earlier reply", { threadRootId: root.id });

    // The quoted replier: one chat_quote_reply, and the thread row is not bumped by this reply.
    const admin = await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_quote_reply").length === 1);
    expect(ofKind(admin, "chat_quote_reply")[0]).toMatchObject({ target: { type: "message", id: reply.id, parentId: room.id } });
    await settle(target());
    expect(ofKind(await listAllNotifications(target(), org.admin), "chat_thread_reply")).toEqual([]);

    // The root's author was not quoted, so the thread reply reaches them as before.
    const member = await waitForNotifications(target(), org.member, (l) =>
      ofKind(l, "chat_thread_reply").some((n) => n.preview === "quoting the earlier reply"),
    );
    expect(ofKind(member, "chat_quote_reply")).toEqual([]);
  });

  test("QN5: a quote in a DM gives chat_dm only", async () => {
    const org = await orgWithRoles(target());
    const res = await openDm(target(), org.member, "dm", org.admin.userId);
    expect([200, 201]).toContain(res.status);
    const conv = (await res.json()) as Conversation;
    const original = await say(target(), org.admin, conv.id, "dm question");
    await quoteOk(target(), org.member, conv.id, original.id, "dm answer");

    await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_dm").some((n) => n.preview === "dm answer"));
    await settle(target());
    expect(ofKind(await listAllNotifications(target(), org.admin), "chat_quote_reply")).toEqual([]);
  });

  test("QN6: DND makes the row silent; a guest author is notified; an attachment-only reply previews its file", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);

    await enableDnd(target(), org.admin);
    const adminOriginal = await say(target(), org.admin, room.id, "busy");
    await quoteOk(target(), org.member, room.id, adminOriginal.id, "ping");
    const admin = await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_quote_reply").length === 1);
    expect(ofKind(admin, "chat_quote_reply")[0].isSilent).toBe(true);

    const guestOriginal = await say(target(), org.guest, room.id, "guest says");
    const pdf = await readyBlob(target(), org.member, "plan.pdf", "application/pdf");
    const reply = await json<Message>(
      await send(target(), org.member, room.id, { body: "", attachmentIds: [pdf.id], replyToMessageId: guestOriginal.id }),
      201,
    );
    const guest = await waitForNotifications(target(), org.guest, (l) => ofKind(l, "chat_quote_reply").length === 1);
    expect(ofKind(guest, "chat_quote_reply")[0]).toMatchObject({
      recipientId: org.guest.userId,
      actorId: org.member.userId,
      target: { type: "message", id: reply.id, parentId: room.id },
      preview: "Sent a file: plan.pdf",
    });
  });

  test("QN7: an author who rejoined with a cut that hides the quoted message is not notified", async () => {
    const org = await orgWithRoles(target());
    const owner = await person(target(), "member", org.orgId);
    const author = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), owner, [author.userId]);
    const original = await say(target(), author, room.id, "said before leaving");

    await setHistoryOk(target(), owner, room.id, false);
    expect((await leaveConversation(target(), author, room.id)).status).toBe(204);
    await addMembersOk(target(), owner, room.id, [author.userId]);

    const reply = await quoteOk(target(), owner, room.id, original.id, "quoting the old one");
    expect(await kindsAbout(author, reply.id)).toEqual([]);
  });

  test("QN8: after the author leaves, the row comes back restricted", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const original = await say(target(), org.admin, room.id, "question");
    await quoteOk(target(), org.member, room.id, original.id, "answer");
    await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_quote_reply").length === 1);

    expect((await leaveConversation(target(), org.admin, room.id)).status).toBe(204);
    const [row] = ofKind(await listAllNotifications(target(), org.admin), "chat_quote_reply");
    expect(row).toMatchObject({ isRestricted: true, preview: null, target: null });
  });
});
