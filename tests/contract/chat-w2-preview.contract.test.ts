// W2-1 acceptance (PR1): the last-message preview, member read cursors and the read events the
// messenger UI needs (plan behaviours 1-4 and 11). Runs on the server and the demo transport.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  createChannel,
  deliverSentinel,
  externalPair,
  getConversation,
  INSTANT,
  listAll,
  markRead,
  type Member,
  type Message,
  openDm,
  type Page,
  readyBlob,
  say,
  send,
  type Conversation,
} from "./chat-fixtures.ts";
import { connect, type Frame, type Socket } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

interface ChatEvent {
  type: string;
  tenantId: string;
  data: Record<string, unknown>;
}

const isEvent = (type: string, conversationId: string, messageId?: string) => (f: Frame) => {
  if (f.type !== "event") return false;
  const ev = f.event as ChatEvent;
  if (ev.type !== type || ev.data.conversationId !== conversationId) return false;
  if (messageId === undefined) return true;
  return (ev.data.message as { id?: string } | undefined)?.id === messageId;
};

async function nextEvent(socket: Socket, type: string, conversationId: string, messageId?: string): Promise<ChatEvent> {
  return (await socket.next(isEvent(type, conversationId, messageId), 5000)).event as ChatEvent;
}

describeContract("chat", (target) => {
  async function roster(who: { cookie: string }, id: string): Promise<Member[]> {
    return (await json<Page<Member>>(await api(target(), "GET", `/v1/conversations/${id}/members?limit=200`, { cookie: who.cookie }), 200)).data;
  }

  test("P1: lastMessage is null before the first send and describes the latest message after it", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    expect(room.lastMessage).toBeNull();
    expect((await getConversation(target(), org.admin, room.id)).lastMessage).toBeNull();

    await say(target(), org.member, room.id, "first");
    const second = await say(target(), org.admin, room.id, "  second line\nwith a break  ");
    for (const viewer of [org.member, org.admin]) {
      const conv = await getConversation(target(), viewer, room.id);
      expect(conv.lastMessage).toEqual({
        id: second.id,
        seq: 2,
        senderId: org.admin.userId,
        senderDisplayName: expect.any(String),
        body: "second line\nwith a break",
        attachmentCount: 0,
        attachmentPreview: null,
        createdAt: second.createdAt,
        threadRootId: null,
        kind: "text",
        system: null,
      });
      expect(conv.lastMessage?.senderDisplayName.length).toBeGreaterThan(0);
      expect(conv.lastMessage?.createdAt).toMatch(INSTANT);
      const listed = (await listAll(target(), viewer)).find((c) => c.id === room.id);
      expect(listed?.lastMessage).toEqual(conv.lastMessage);
    }
  });

  test("P2: the preview body is cut to 200 characters, and an attachment-only message has an empty body", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    await say(target(), org.member, room.id, "😀".repeat(250));
    const long = await getConversation(target(), org.admin, room.id);
    expect(Array.from(long.lastMessage?.body ?? "")).toHaveLength(200);
    expect(long.lastMessage?.body).toBe("😀".repeat(200));

    const blob = await readyBlob(target(), org.member, "plan.pdf");
    await json<Message>(await send(target(), org.member, room.id, { body: "", attachmentIds: [blob.id] }), 201);
    const attached = await getConversation(target(), org.admin, room.id);
    expect(attached.lastMessage).toMatchObject({ seq: 2, body: "", attachmentCount: 1 });
    // The list names the file with the notification wording, so both doors agree on the text.
    expect(attached.lastMessage?.attachmentPreview).toBe("Sent a file: plan.pdf");
  });

  test("P3: every roster row carries that member's read cursor", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    await say(target(), org.member, room.id, "one");
    await say(target(), org.member, room.id, "two");
    await json(await markRead(target(), org.admin, room.id, 1), 200);
    for (const viewer of [org.member, org.guest]) {
      const byId = new Map((await roster(viewer, room.id)).map((m) => [m.userId, m.lastReadSeq]));
      expect(byId.get(org.member.userId)).toBe(2);
      expect(byId.get(org.admin.userId)).toBe(1);
      expect(byId.get(org.guest.userId)).toBe(0);
    }
  });

  test("P4: an advancing read emits conversation.read with unreadCount to the reader and member_read to every member", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    for (const text of ["a", "b", "c"]) await say(target(), org.member, room.id, text);
    const reader = await connect(target(), org.admin);
    const sender = await connect(target(), org.member);
    const guest = await connect(target(), org.guest);
    try {
      await json(await markRead(target(), org.admin, room.id, 2), 200);
      const own = await nextEvent(reader, "conversation.read", room.id);
      expect(own.data).toEqual({ conversationId: room.id, lastReadSeq: 2, unreadCount: 1 });
      for (const socket of [reader, sender, guest]) {
        const ev = await nextEvent(socket, "conversation.member_read", room.id);
        expect(ev.data).toEqual({ conversationId: room.id, userId: org.admin.userId, lastReadSeq: 2 });
      }
      // conversation.read stays private to the reader. A sentinel on each checked socket
      // bounds the read rows the markRead above wrote.
      const sentinel = await say(target(), org.admin, room.id, "sentinel");
      for (const socket of [reader, sender, guest]) await nextEvent(socket, "message.created", room.id, sentinel.id);
      for (const socket of [sender, guest]) {
        expect(socket.frames.filter(isEvent("conversation.read", room.id))).toEqual([]);
      }

      // A read that does not move the cursor emits nothing.
      await json(await markRead(target(), org.admin, room.id, 1), 200);
      const sentinel2 = await say(target(), org.admin, room.id, "sentinel");
      for (const socket of [reader, sender, guest]) await nextEvent(socket, "message.created", room.id, sentinel2.id);
      for (const socket of [reader, sender, guest]) {
        expect(socket.frames.filter(isEvent("conversation.member_read", room.id))).toEqual([]);
        expect(socket.frames.filter(isEvent("conversation.read", room.id))).toEqual([]);
      }
    } finally {
      reader.close();
      sender.close();
      guest.close();
    }
  });

  test("P5: member_read never reaches a non-member, and reaches an ext_dm peer in the peer's own tenant", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    await say(target(), org.member, room.id, "inside");
    const outsider = await person(target(), "member");
    const sameOrgOutsider = org.owner;
    const watchOutsider = await connect(target(), outsider);
    const watchOwner = await connect(target(), sameOrgOutsider);

    const [a, b] = await externalPair(target());
    const dm = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    await say(target(), a, dm.id, "hello across");
    const peerSocket = await connect(target(), a);
    try {
      await json(await markRead(target(), org.admin, room.id, 1), 200);
      await json(await markRead(target(), b, dm.id, 1), 200);
      const ev = await nextEvent(peerSocket, "conversation.member_read", dm.id);
      expect(ev.tenantId).toBe(a.orgId);
      expect(ev.data).toEqual({ conversationId: dm.id, userId: b.userId, lastReadSeq: 1 });
      await deliverSentinel(target(), outsider, watchOutsider);
      await deliverSentinel(target(), org.owner, watchOwner);
      for (const socket of [watchOutsider, watchOwner]) {
        expect(socket.frames.filter((f) => JSON.stringify(f).includes(room.id))).toEqual([]);
      }
    } finally {
      watchOutsider.close();
      watchOwner.close();
      peerSocket.close();
    }
  });
});
