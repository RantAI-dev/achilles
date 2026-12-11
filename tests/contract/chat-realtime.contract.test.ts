// W1-7 acceptance: chat events over the W1-6 socket. Every change writes an outbox row in its own
// transaction; a dispatcher publishes it after commit to each active member, so a rolled-back or
// repeated request emits nothing and a row left pending (a crash before publish) still goes out.
// Event names and payloads are the plan's "WebSocket events" section and D7, D16, D18.
// Server only: sockets go straight to CONTRACT_BASE_URL. Written by the lead before the build; do not
// edit to make them pass.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import { serverFixtures } from "./fixtures.ts";
import { type ContractTarget, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles } from "./org-fixtures.ts";
import {
  type Conversation,
  createChannel,
  deliverSentinel,
  externalPair,
  INSTANT,
  key,
  markRead,
  type Message,
  openDm,
  outboxSettled,
  rows,
  say,
  send,
} from "./chat-fixtures.ts";
import { connect, type Frame, type Socket } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

const server = (): ContractTarget => {
  const base = process.env.CONTRACT_BASE_URL;
  if (!base) throw new Error("CONTRACT_BASE_URL is unset. Run the suite with scripts/check.sh --part contract.");
  return { name: "server", fetch: (path, init) => fetch(new URL(path, base), init), fixtures: serverFixtures };
};

interface ChatEvent {
  id: string;
  type: string;
  occurredAt: string;
  tenantId: string;
  data: Record<string, unknown>;
}

const isEvent = (type: string, pred: (data: Record<string, unknown>) => boolean = () => true) => (f: Frame) =>
  f.type === "event" && (f.event as ChatEvent).type === type && pred((f.event as ChatEvent).data);

async function nextEvent(socket: Socket, type: string, pred?: (data: Record<string, unknown>) => boolean): Promise<ChatEvent> {
  const frame = await socket.next(isEvent(type, pred), 5000);
  expect(Object.keys(frame).sort()).toEqual(["event", "type"]);
  const event = frame.event as ChatEvent;
  expect(Object.keys(event).sort()).toEqual(["data", "id", "occurredAt", "tenantId", "type"]);
  expect(event.occurredAt).toMatch(INSTANT);
  return event;
}

/** Every recorded event frame that mentions `needle`. Callers await a sentinel on the same
 * socket first, so an empty result means the dispatcher already passed the rows under test. */
function received(socket: Socket, needle: string): Frame[] {
  return socket.frames.filter((f) => f.type === "event" && JSON.stringify(f).includes(needle));
}

async function withSockets<T>(sockets: Promise<Socket>[], body: (s: Socket[]) => Promise<T>): Promise<T> {
  const open = await Promise.all(sockets);
  try {
    return await body(open);
  } finally {
    for (const s of open) s.close();
  }
}

describe("chat realtime (server)", () => {
  const target = server;

  test("message.created reaches every member, sender included, and nobody else", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    await withSockets([connect(target(), org.member), connect(target(), org.admin), connect(target(), org.owner)], async ([m, a, o]) => {
      const sent = await say(target(), org.member, room.id, "ping");
      for (const socket of [m, a]) {
        const event = await nextEvent(socket, "message.created");
        expect(event.tenantId).toBe(org.orgId);
        expect(event.data).toEqual({ conversationId: room.id, message: sent });
      }
      await deliverSentinel(target(), org.owner, o);
      expect(received(o, room.id)).toEqual([]);
    });
  });

  test("events of one conversation arrive in seq order", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    await withSockets([connect(target(), org.admin)], async ([a]) => {
      for (let i = 0; i < 15; i++) await say(target(), org.member, room.id, `n${i}`);
      const got: number[] = [];
      for (let i = 0; i < 15; i++) got.push(((await nextEvent(a, "message.created")).data.message as Message).seq);
      expect(got).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    });
  });

  test("a repeated or conflicting idempotent send emits no second event", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    await withSockets([connect(target(), org.admin)], async ([a]) => {
      const k = key();
      const first = await json<Message>(await send(target(), org.member, room.id, { body: "once" }, k), 201);
      await json(await send(target(), org.member, room.id, { body: "once" }, k), 201);
      await expectErrorEnvelope(await send(target(), org.member, room.id, { body: "twice" }, k), "conflict");
      expect(((await nextEvent(a, "message.created")).data.message as Message).id).toBe(first.id);
      const again = await say(target(), org.member, room.id, "again");
      await nextEvent(a, "message.created", (d) => (d.message as Message).id === again.id);
      expect(received(a, "message.created")).toEqual([]);
    });
  });

  test("conversation.created reaches each member as that member sees it", async () => {
    const org = await orgWithRoles(target());
    await withSockets([connect(target(), org.member), connect(target(), org.admin), connect(target(), org.owner)], async ([m, a, o]) => {
      const dm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
      const mine = await nextEvent(m, "conversation.created");
      const theirs = await nextEvent(a, "conversation.created");
      expect((mine.data.conversation as Conversation).id).toBe(dm.id);
      expect((mine.data.conversation as Conversation).peer?.userId).toBe(org.admin.userId);
      expect((theirs.data.conversation as Conversation).peer?.userId).toBe(org.member.userId);
      expect(Object.keys(mine.data)).toEqual(["conversation"]);
      await deliverSentinel(target(), org.owner, o);
      expect(received(o, dm.id)).toEqual([]);
      // Reopening the dm (200) writes no event.
      await json(await openDm(target(), org.admin, "dm", org.member.userId), 200);
      const again = await say(target(), org.admin, dm.id, "again");
      await nextEvent(m, "message.created", (d) => (d.message as Message).id === again.id);
      expect(received(m, "conversation.created")).toEqual([]);
    });
  });

  test("conversation.members_added names only the new ids and reaches old and new members", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    await withSockets([connect(target(), org.member), connect(target(), org.owner)], async ([m, o]) => {
      await json(
        await api(target(), "POST", `/v1/conversations/${room.id}/members`, {
          cookie: org.member.cookie,
          body: { userIds: [org.admin.userId, org.owner.userId] },
        }),
        200,
      );
      for (const socket of [m, o]) {
        const event = await nextEvent(socket, "conversation.members_added");
        expect(event.data).toEqual({ conversationId: room.id, userIds: [org.owner.userId] });
      }
      // Adding only existing members writes no event.
      await json(
        await api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: org.member.cookie, body: { userIds: [org.owner.userId] } }),
        200,
      );
      const again = await say(target(), org.member, room.id, "again");
      await nextEvent(m, "message.created", (d) => (d.message as Message).id === again.id);
      expect(received(m, "conversation.members_added")).toEqual([]);
    });
  });

  test("conversation.read goes only to the reader, and only when the cursor moved", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    for (let i = 0; i < 3; i++) await say(target(), org.member, room.id, `m${i}`);
    await withSockets([connect(target(), org.admin), connect(target(), org.admin), connect(target(), org.member)], async ([a1, a2, m]) => {
      await json(await markRead(target(), org.admin, room.id, 2), 200);
      for (const socket of [a1, a2]) {
        expect((await nextEvent(socket, "conversation.read")).data).toEqual({ conversationId: room.id, lastReadSeq: 2, unreadCount: 1 });
      }
      await json(await markRead(target(), org.admin, room.id, 1), 200);
      const again = await say(target(), org.member, room.id, "again");
      for (const socket of [a1, m]) {
        await nextEvent(socket, "message.created", (d) => (d.message as Message).id === again.id);
      }
      expect(received(a1, "conversation.read")).toEqual([]);
      expect(received(m, "conversation.read")).toEqual([]);
    });
  });

  test("an ext_dm event carries each recipient's own org as tenantId", async () => {
    const [a, b] = await externalPair(target());
    await withSockets([connect(target(), a), connect(target(), b)], async ([sa, sb]) => {
      const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
      const sent = await say(target(), b, ext.id, "hi from outside");
      const forA = await nextEvent(sa, "message.created");
      const forB = await nextEvent(sb, "message.created");
      expect(forA.tenantId).toBe(a.orgId);
      expect(forB.tenantId).toBe(b.orgId);
      expect(forA.data.message).toEqual(sent);
    });
  });

  test("D7: every change leaves a published outbox row; a pending row left by a crash is still published", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const sent = await say(target(), org.member, room.id, "durable");
    await outboxSettled(room.id);
    const stored = await rows<{ status: string; payload: { message: { id: string } } }>(
      "SELECT status, payload FROM outbox_events WHERE event_type = 'message.created' AND aggregate_id = $1",
      room.id,
    );
    expect(stored.map((r) => r.status)).toEqual(["published"]);
    expect(stored[0].payload.message.id).toBe(sent.id);

    await withSockets([connect(target(), org.admin)], async ([a]) => {
      const id = Bun.randomUUIDv7();
      await rows(
        "INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) \
         VALUES ($1, $2, 'conversation.read', 'conversation', $3, $2, $4, ($5::text)::jsonb)",
        id,
        org.orgId,
        room.id,
        org.admin.userId,
        JSON.stringify({ conversationId: room.id, lastReadSeq: 1 }),
      );
      const event = await nextEvent(a, "conversation.read");
      expect(event.id).toBe(id);
      expect(event.data).toEqual({ conversationId: room.id, lastReadSeq: 1 });
      // The dispatcher fans out before it commits `published`, so the frame can arrive first.
      await outboxSettled(room.id);
      const [row] = await rows<{ status: string }>("SELECT status FROM outbox_events WHERE id = $1", id);
      expect(row.status).toBe("published");
    });
  });
});
