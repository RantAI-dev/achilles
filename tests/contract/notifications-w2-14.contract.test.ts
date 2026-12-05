// W2-14 acceptance: the unread count follows visibility, thread replies and reactions get their own
// kinds, attachment-only messages get a preview, and paging survives a bump (docs/notifications.md).
// Runs on the server and the demo transport. Written by the lead before the build; do not edit to make
// them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, type Conversation, type Message, openDm, readyBlob, say, send } from "./chat-fixtures.ts";
import { reactOk, replyOk, unreact } from "./chat-w2-actions.ts";
import { sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { dissolve } from "./chat-w2-dissolve-actions.ts";
import {
  enableDnd,
  isNotificationEvent,
  listAllNotifications,
  listPage,
  type Notification,
  settle,
  unreadCount,
  waitForNotifications,
} from "./notify-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

interface PageBody {
  data: Notification[];
  nextCursor: string | null;
}

describeContract("notifications", (target) => {
  const ofKind = (list: Notification[], kind: string) => list.filter((n) => n.kind === kind);

  async function dm(from: Person, to: Person): Promise<Conversation> {
    const res = await openDm(target(), from, "dm", to.userId);
    expect([200, 201]).toContain(res.status);
    return (await res.json()) as Conversation;
  }

  async function sendFiles(from: Person, conversationId: string, files: [string, string][]): Promise<Message> {
    const blobs = [];
    for (const [filename, contentType] of files) blobs.push(await readyBlob(target(), from, filename, contentType));
    return json<Message>(await send(target(), from, conversationId, { body: "", attachmentIds: blobs.map((b) => b.id) }), 201);
  }

  test("V1: a dissolved group's notification is not counted, and the badge drops live", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    expect((await sendWithMentions(target(), org.member, room.id, { body: "@Admin look", mentionUserIds: [org.admin.userId] })).status).toBe(201);
    await waitForNotifications(target(), org.admin, (l) => l.length === 1);
    expect(await unreadCount(target(), org.admin)).toBe(1);

    const socket = await connect(target(), org.admin);
    try {
      expect((await dissolve(target(), org.member, room.id)).status).toBe(204);
      const frame = await socket.next(isNotificationEvent("notification.restricted"), 8000);
      expect((frame.event as { data: unknown }).data).toEqual({ unreadCount: 0 });
    } finally {
      socket.close();
    }
    expect(await unreadCount(target(), org.admin)).toBe(0);
    const [row] = await listAllNotifications(target(), org.admin);
    expect(row).toMatchObject({ isRestricted: true, isRead: false, preview: null, target: null });
  });

  test("V2: leaving a channel lowers the count live; rows of other rooms still count", async () => {
    const org = await orgWithRoles(target());
    const left = await createChannel(target(), org.member, [org.admin.userId]);
    const kept = await createChannel(target(), org.member, [org.admin.userId]);
    for (const room of [left, kept]) {
      expect((await sendWithMentions(target(), org.member, room.id, { body: "@Admin hi", mentionUserIds: [org.admin.userId] })).status).toBe(201);
    }
    await waitForNotifications(target(), org.admin, (l) => l.length === 2);

    const socket = await connect(target(), org.admin);
    try {
      expect((await api(target(), "POST", `/v1/conversations/${left.id}/leave`, { cookie: org.admin.cookie })).status).toBe(204);
      const frame = await socket.next(isNotificationEvent("notification.restricted"), 8000);
      expect((frame.event as { data: unknown }).data).toEqual({ unreadCount: 1 });
    } finally {
      socket.close();
    }
    expect(await unreadCount(target(), org.admin)).toBe(1);
  });

  test("T1: a group thread reply notifies the root author and earlier repliers, not the sender", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const root = await say(target(), org.member, room.id, "root question");
    await replyOk(target(), org.admin, room.id, root.id, "first answer");
    await replyOk(target(), org.owner, room.id, root.id, "second answer");

    const member = await waitForNotifications(target(), org.member, (l) => ofKind(l, "chat_thread_reply").some((n) => n.preview === "second answer"));
    const replies = ofKind(member, "chat_thread_reply");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      source: "chat",
      actorId: org.owner.userId,
      target: { type: "message", id: root.id, parentId: room.id },
      preview: "second answer",
      count: 2,
    });
    const admin = await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_thread_reply").length === 1);
    expect(ofKind(admin, "chat_thread_reply")[0]).toMatchObject({ actorId: org.owner.userId, count: 1 });

    await settle(target());
    expect(ofKind(await listAllNotifications(target(), org.owner), "chat_thread_reply")).toEqual([]);
  });

  test("T2: a DM reply that mentions the other member gives one mention and nothing else", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const root = await say(target(), org.admin, conv.id, "root");
    const res = await send(target(), org.member, conv.id, {
      body: "@Admin see this",
      threadRootId: root.id,
      mentionUserIds: [org.admin.userId],
    });
    expect(res.status).toBe(201);

    await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_mention").length === 1);
    await settle(target());
    const list = await listAllNotifications(target(), org.admin);
    expect(list.map((n) => n.kind)).toEqual(["chat_mention"]);
  });

  test("T3: a reply in a DM is a thread reply, never chat_dm", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const root = await say(target(), org.member, conv.id, "root in dm");
    await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_dm").length === 1);
    await replyOk(target(), org.member, conv.id, root.id, "follow up in thread");

    const list = await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_thread_reply").length === 1);
    expect(ofKind(list, "chat_thread_reply")[0]).toMatchObject({
      actorId: org.member.userId,
      target: { type: "message", id: root.id, parentId: conv.id },
      preview: "follow up in thread",
    });
    await settle(target());
    const dms = ofKind(await listAllNotifications(target(), org.admin), "chat_dm");
    expect(dms).toHaveLength(1);
    expect(dms[0]).toMatchObject({ count: 1, preview: "root in dm" });

    // Reading the DM up to the reply closes the thread reply as it closes chat_dm.
    const read = await api(target(), "PUT", `/v1/conversations/${conv.id}/read`, { cookie: org.admin.cookie, body: { lastReadSeq: 2 } });
    expect(read.status).toBe(200);
    const after = await waitForNotifications(target(), org.admin, (l) => l.every((n) => n.isRead));
    expect(after).toHaveLength(2);
    expect(await unreadCount(target(), org.admin)).toBe(0);
  });

  test("R1: a reaction notifies the author once per reactor, whatever the reactor does next", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "ship it");

    await reactOk(target(), org.admin, room.id, msg.id, "👍");
    expect((await unreact(target(), org.admin, room.id, msg.id, "👍")).status).toBe(200);
    await reactOk(target(), org.admin, room.id, msg.id, "👍");
    await reactOk(target(), org.admin, room.id, msg.id, "🎉");
    await reactOk(target(), org.member, room.id, msg.id, "👍");

    await waitForNotifications(target(), org.member, (l) => ofKind(l, "chat_reaction").length >= 1);
    await settle(target());
    const reactions = ofKind(await listAllNotifications(target(), org.member), "chat_reaction");
    expect(reactions).toHaveLength(1);
    expect(reactions[0]).toMatchObject({
      source: "chat",
      actorId: org.admin.userId,
      target: { type: "message", id: msg.id, parentId: room.id },
      preview: "👍 ship it",
      count: 1,
    });
    expect(ofKind(await listAllNotifications(target(), org.admin), "chat_reaction")).toEqual([]);
  });

  test("R2: thread replies and reactions respect DND", async () => {
    const org = await orgWithRoles(target());
    await enableDnd(target(), org.member);
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "quiet please");
    await replyOk(target(), org.admin, room.id, root.id, "answer");
    await reactOk(target(), org.admin, room.id, root.id, "👀");

    const list = await waitForNotifications(
      target(),
      org.member,
      (l) => ofKind(l, "chat_thread_reply").length === 1 && ofKind(l, "chat_reaction").length === 1,
    );
    for (const n of list) expect(n.isSilent).toBe(true);
  });

  test("A1: attachment-only messages carry a preview that names the files", async () => {
    const org = await orgWithRoles(target());
    const conv = await dm(org.member, org.admin);
    const cases: [[string, string][], string][] = [
      [[["plan.pdf", "application/pdf"]], "Sent a file: plan.pdf"],
      [[["a.png", "image/png"], ["b.png", "image/png"]], "Sent 2 images"],
      [[["c.png", "image/png"]], "Sent an image"],
      [[["d.pdf", "application/pdf"], ["e.png", "image/png"]], "Sent 2 files"],
    ];
    let last: Message | null = null;
    for (const [i, [files, preview]] of cases.entries()) {
      last = await sendFiles(org.member, conv.id, files);
      const list = await waitForNotifications(target(), org.admin, (l) => ofKind(l, "chat_dm")[0]?.count === i + 1);
      expect(ofKind(list, "chat_dm")[0].preview).toBe(preview);
    }

    if (last === null) throw new Error("no message sent");
    await reactOk(target(), org.admin, conv.id, last.id, "👍");
    const reacted = await waitForNotifications(target(), org.member, (l) => ofKind(l, "chat_reaction").length === 1);
    expect(ofKind(reacted, "chat_reaction")[0].preview).toBe("👍 Sent 2 files");
  });

  test("A2: an attachment-only mention and thread reply carry the file preview", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const root = await say(target(), org.member, room.id, "root");
    const blob = await readyBlob(target(), org.admin, "notes.pdf", "application/pdf");
    const res = await send(target(), org.admin, room.id, { body: "", attachmentIds: [blob.id], threadRootId: root.id });
    expect(res.status).toBe(201);

    const list = await waitForNotifications(target(), org.member, (l) => ofKind(l, "chat_thread_reply").length === 1);
    expect(ofKind(list, "chat_thread_reply")[0].preview).toBe("Sent a file: notes.pdf");
  });

  test("P1: a row bumped while page 1 is open still comes back on a later page", async () => {
    const org = await orgWithRoles(target());
    const senders = [org.member, org.owner, await person(target(), "member", org.orgId), await person(target(), "member", org.orgId)];
    const convs: Conversation[] = [];
    for (const [i, s] of senders.entries()) {
      const conv = await dm(s, org.admin);
      convs.push(conv);
      await say(target(), s, conv.id, `hello ${i}`);
      await waitForNotifications(target(), org.admin, (l) => l.length === i + 1);
    }

    const page1 = await json<PageBody>(await listPage(target(), org.admin, "?limit=2"), 200);
    expect(page1.data.map((n) => n.target?.id)).toEqual([convs[3].id, convs[2].id]);
    expect(page1.nextCursor).not.toBeNull();

    // The oldest row sits on page 2; a new message moves it above the cursor.
    await say(target(), senders[0], convs[0].id, "bumped");
    await waitForNotifications(target(), org.admin, (l) => l.some((n) => n.preview === "bumped"));

    const seen = new Map<string, Notification>();
    for (const n of page1.data) seen.set(n.id, n);
    let cursor = page1.nextCursor;
    for (let i = 0; cursor !== null && i < 10; i++) {
      const page = await json<PageBody>(await listPage(target(), org.admin, `?limit=2&cursor=${encodeURIComponent(cursor)}`), 200);
      for (const n of page.data) seen.set(n.id, n);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    const byConv = new Map([...seen.values()].map((n) => [n.target?.id, n]));
    expect([...byConv.keys()].sort()).toEqual(convs.map((c) => c.id).sort());
    expect(byConv.get(convs[0].id)).toMatchObject({ preview: "bumped", count: 2 });
  });
});
