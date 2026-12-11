// W2-2 acceptance: the Notification Center API, the chat source, DND and live frames.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { exec } from "./fixtures.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Conversation, createChannel, fields, INSTANT, markRead, openDm, say } from "./chat-fixtures.ts";
import { connect } from "./ws-fixtures.ts";
import {
  enableDnd,
  getSettings,
  listAllNotifications,
  listPage,
  markAllRead,
  markOneRead,
  nextNotificationById,
  nextNotificationEvent,
  NOTIFICATION_KEYS,
  type Notification,
  notificationFrames,
  putSettings,
  type Settings,
  settle,
  unreadCount,
  waitForNotifications,
} from "./notify-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("notifications", (target) => {
  async function dmPair() {
    const org = await orgWithRoles(target());
    const dm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    return { org, dm, sender: org.member, recipient: org.admin };
  }

  /** A DM from a new member of `recipient`'s org, with one message; returns the recipient's new notification. */
  async function dmFromNewPerson(recipient: Person, text: string): Promise<Notification> {
    const sender = await person(target(), "member", recipient.orgId);
    const dm = await json<Conversation>(await openDm(target(), sender, "dm", recipient.userId), 201);
    await say(target(), sender, dm.id, text);
    const list = await waitForNotifications(target(), recipient, (l) => l.some((n) => n.target?.id === dm.id));
    const found = list.find((n) => n.target?.id === dm.id);
    if (!found) throw new Error("notification missing");
    return found;
  }

  test("a DM message makes one chat_dm for the other member and none for the sender", async () => {
    const { dm, sender, recipient } = await dmPair();
    await say(target(), sender, dm.id, "  Lunch at noon?  ");
    const [n] = await waitForNotifications(target(), recipient, (l) => l.length === 1);
    expect(Object.keys(n).sort()).toEqual(NOTIFICATION_KEYS);
    expectCamelCaseKeys(n);
    expect(n).toMatchObject({
      recipientId: recipient.userId,
      kind: "chat_dm",
      source: "chat",
      actorId: sender.userId,
      target: { type: "conversation", id: dm.id, parentId: null },
      preview: "Lunch at noon?",
      count: 1,
      isRead: false,
      readAt: null,
      isSilent: false,
      isRestricted: false,
    });
    expect(n.occurredAt).toMatch(INSTANT);
    expect(n.createdAt).toMatch(INSTANT);
    await settle(target());
    expect(await listAllNotifications(target(), sender)).toEqual([]);
    expect(await listAllNotifications(target(), recipient)).toHaveLength(1);
  });

  test("a second DM message while unread updates the same notification", async () => {
    const { dm, sender, recipient } = await dmPair();
    await say(target(), sender, dm.id, "one");
    const [first] = await waitForNotifications(target(), recipient, (l) => l.length === 1);
    await say(target(), sender, dm.id, "two");
    const [second] = await waitForNotifications(target(), recipient, (l) => l.length === 1 && l[0].count === 2);
    expect(second.id).toBe(first.id);
    expect(second.preview).toBe("two");
    expect(Date.parse(second.occurredAt)).toBeGreaterThanOrEqual(Date.parse(first.occurredAt));
    expect(await unreadCount(target(), recipient)).toBe(1);
  });

  test("the preview is the first 140 characters of the trimmed body", async () => {
    const { dm, sender, recipient } = await dmPair();
    await say(target(), sender, dm.id, `   ${"é".repeat(200)}`);
    const [n] = await waitForNotifications(target(), recipient, (l) => l.length === 1);
    expect(n.preview).toBe("é".repeat(140));
  });

  test("a channel message makes no notification", async () => {
    const { org, dm, sender, recipient } = await dmPair();
    const channel = await createChannel(target(), sender, [recipient.userId, org.guest.userId]);
    await say(target(), sender, channel.id, "to everyone");
    await say(target(), sender, dm.id, "sentinel");
    const list = await waitForNotifications(target(), recipient, (l) => l.length >= 1);
    await settle(target());
    expect((await listAllNotifications(target(), recipient)).map((n) => n.target?.id)).toEqual([dm.id]);
    expect(list.every((n) => n.kind === "chat_dm")).toBe(true);
    expect(await listAllNotifications(target(), org.guest)).toEqual([]);
  });

  test("marking one read is idempotent, and the next message opens a new notification", async () => {
    const { dm, sender, recipient } = await dmPair();
    await say(target(), sender, dm.id, "first");
    const [n] = await waitForNotifications(target(), recipient, (l) => l.length === 1);
    expect(await unreadCount(target(), recipient)).toBe(1);
    expect((await markOneRead(target(), recipient, n.id)).status).toBe(204);
    expect((await markOneRead(target(), recipient, n.id)).status).toBe(204);
    expect(await unreadCount(target(), recipient)).toBe(0);
    const [read] = await listAllNotifications(target(), recipient);
    expect(read).toMatchObject({ id: n.id, isRead: true });
    expect(read.readAt).toMatch(INSTANT);
    await say(target(), sender, dm.id, "again");
    const list = await waitForNotifications(target(), recipient, (l) => l.length === 2);
    expect(list[0]).toMatchObject({ isRead: false, count: 1, preview: "again" });
    expect(list[0].id).not.toBe(n.id);
    expect(list[1]).toMatchObject({ id: n.id, isRead: true, count: 1, preview: "first" });
  });

  test("reading the DM in chat marks its notification read", async () => {
    const { dm, sender, recipient } = await dmPair();
    await say(target(), sender, dm.id, "one");
    const last = await say(target(), sender, dm.id, "two");
    await waitForNotifications(target(), recipient, (l) => l.length === 1 && l[0].count === 2);
    await json(await markRead(target(), recipient, dm.id, last.seq), 200);
    await waitForNotifications(target(), recipient, (l) => l.length === 1 && l[0].isRead);
    expect(await unreadCount(target(), recipient)).toBe(0);
  });

  test("reading only up to an earlier message keeps the notification unread", async () => {
    const { dm, sender, recipient } = await dmPair();
    const first = await say(target(), sender, dm.id, "one");
    await say(target(), sender, dm.id, "two");
    await waitForNotifications(target(), recipient, (l) => l.length === 1 && l[0].count === 2);
    await json(await markRead(target(), recipient, dm.id, first.seq), 200);
    await settle(target());
    const [n] = await listAllNotifications(target(), recipient);
    expect(n.isRead).toBe(false);
  });

  test("read-all marks rows up to upToOccurredAt, or all of them with null", async () => {
    const { recipient } = await dmPair();
    const older = await dmFromNewPerson(recipient, "older");
    await Bun.sleep(20);
    const newer = await dmFromNewPerson(recipient, "newer");
    expect(Date.parse(newer.occurredAt)).toBeGreaterThan(Date.parse(older.occurredAt));
    expect(await json(await markAllRead(target(), recipient, older.occurredAt), 200)).toEqual({ unreadCount: 1 });
    const list = await listAllNotifications(target(), recipient);
    expect(list.find((n) => n.id === older.id)?.isRead).toBe(true);
    expect(list.find((n) => n.id === newer.id)?.isRead).toBe(false);
    expect(await json(await markAllRead(target(), recipient, null), 200)).toEqual({ unreadCount: 0 });
    expect(await fields(await markAllRead(target(), recipient, "yesterday"))).toContain("/upToOccurredAt");
    const missing = await api(target(), "POST", "/v1/notifications/read-all", { cookie: recipient.cookie, body: {} });
    expect(await fields(missing)).toContain("/upToOccurredAt");
  });

  test("the list pages newest first and validates its parameters", async () => {
    const { recipient } = await dmPair();
    const made: Notification[] = [];
    for (const text of ["a", "b", "c"]) {
      made.push(await dmFromNewPerson(recipient, text));
      await Bun.sleep(20);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 3; i++) {
      const q: string = cursor === null ? "?limit=1" : `?limit=1&cursor=${encodeURIComponent(cursor)}`;
      const page = await json<{ data: Notification[]; nextCursor: string | null }>(await listPage(target(), recipient, q), 200);
      expect(page.data).toHaveLength(1);
      seen.push(page.data[0].id);
      cursor = page.nextCursor;
    }
    expect(cursor).toBeNull();
    expect(seen).toEqual(made.map((n) => n.id).reverse());
    expect(await fields(await listPage(target(), recipient, "?limit=0"))).toContain("limit");
    expect(await fields(await listPage(target(), recipient, "?limit=ten"))).toContain("limit");
    expect(await fields(await listPage(target(), recipient, "?unreadOnly=maybe"))).toContain("unreadOnly");
    expect((await listPage(target(), recipient, "?limit=1000")).status).toBe(200);
    expect((await markOneRead(target(), recipient, made[0].id)).status).toBe(204);
    const unread = await listAllNotifications(target(), recipient, "?unreadOnly=true");
    expect(unread.map((n) => n.id).sort()).toEqual([made[1].id, made[2].id].sort());
  });

  test("an id that is not the caller's is 404, and a malformed id is 400", async () => {
    const { org, dm, sender, recipient } = await dmPair();
    await say(target(), sender, dm.id, "mine");
    const [n] = await waitForNotifications(target(), recipient, (l) => l.length === 1);
    for (const who of [sender, org.owner, org.guest]) {
      await expectErrorEnvelope(await markOneRead(target(), who, n.id), "not_found");
    }
    await expectErrorEnvelope(await markOneRead(target(), recipient, Bun.randomUUIDv7()), "not_found");
    expect(await fields(await markOneRead(target(), recipient, "nope"))).toContain("id");
    expect((await listAllNotifications(target(), recipient))[0].isRead).toBe(false);
  });

  test("settings default to DND off, update, and reject bad end times", async () => {
    const { recipient } = await dmPair();
    expect(await json<Settings>(await getSettings(target(), recipient), 200)).toEqual({
      isDndEnabled: false,
      dndEndsAt: null,
      isDndActive: false,
    });
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    const updated = await json<Settings>(await putSettings(target(), recipient, { isDndEnabled: true, dndEndsAt: endsAt }), 200);
    expect(updated).toEqual({ isDndEnabled: true, dndEndsAt: endsAt, isDndActive: true });
    expect(await json<Settings>(await getSettings(target(), recipient), 200)).toEqual(updated);
    const past = new Date(Date.now() - 60_000).toISOString();
    expect(await fields(await putSettings(target(), recipient, { isDndEnabled: true, dndEndsAt: past }))).toContain("/dndEndsAt");
    expect(await fields(await putSettings(target(), recipient, { isDndEnabled: false, dndEndsAt: endsAt }))).toContain("/dndEndsAt");
    expect(await fields(await putSettings(target(), recipient, { isDndEnabled: true }))).toContain("/dndEndsAt");
    await expectErrorEnvelope(await putSettings(target(), recipient, { isDndEnabled: false, dndEndsAt: null, mute: true }), "invalid_request");
    const off = await json<Settings>(await putSettings(target(), recipient, { isDndEnabled: false, dndEndsAt: null }), 200);
    expect(off).toEqual({ isDndEnabled: false, dndEndsAt: null, isDndActive: false });
  });

  test("with DND on, notifications arrive silent and still count; with it off, they are not silent", async () => {
    const { dm, sender, recipient } = await dmPair();
    await enableDnd(target(), recipient);
    const socket = await connect(target(), recipient);
    try {
      await say(target(), sender, dm.id, "quiet please");
      const created = await nextNotificationEvent(socket, "notification.created");
      expect(created.data.notification.isSilent).toBe(true);
      expect(created.data.unreadCount).toBe(1);
      const [n] = await listAllNotifications(target(), recipient);
      expect(n.isSilent).toBe(true);
      expect(await unreadCount(target(), recipient)).toBe(1);
      await json(await putSettings(target(), recipient, { isDndEnabled: false, dndEndsAt: null }), 200);
      await say(target(), sender, dm.id, "now you hear me");
      const updated = await nextNotificationEvent(socket, "notification.updated");
      expect(updated.data.notification).toMatchObject({ id: n.id, count: 2, isSilent: false, preview: "now you hear me" });
    } finally {
      socket.close();
    }
  });

  test("frames go only to the recipient's sockets, and read state follows on its frames", async () => {
    const { org, dm, sender, recipient } = await dmPair();
    const mine = await connect(target(), recipient);
    const theirs = await connect(target(), sender);
    const admin = await connect(target(), org.owner);
    try {
      await say(target(), sender, dm.id, "hello");
      const created = await nextNotificationEvent(mine, "notification.created");
      expect(created.tenantId).toBe(org.orgId);
      expect(created.data.notification).toMatchObject({ recipientId: recipient.userId, kind: "chat_dm", count: 1 });
      expect(created.data.unreadCount).toBe(1);
      expectCamelCaseKeys(created.data);
      const id = created.data.notification.id;
      expect((await listAllNotifications(target(), recipient))[0].id).toBe(id);
      await say(target(), sender, dm.id, "again");
      const updated = await nextNotificationEvent(mine, "notification.updated");
      expect(updated.data.notification).toMatchObject({ id, count: 2 });
      expect((await markOneRead(target(), recipient, id)).status).toBe(204);
      const read = await nextNotificationEvent(mine, "notification.read");
      expect(read.data as unknown).toEqual({ ids: [id], upToOccurredAt: null, unreadCount: 0 });
      await json(await markAllRead(target(), recipient, null), 200);
      const all = await nextNotificationEvent(mine, "notification.read");
      expect(all.data as unknown).toEqual({ ids: null, upToOccurredAt: null, unreadCount: 0 });
      // Same-consumer sentinels, one per checked socket: each DM below makes a notification
      // through the same consumer, later in its cursor order than every row above. Each wait
      // matches its sentinel's own id, so a leaked frame stays buffered for the assertions.
      await say(target(), recipient, dm.id, "sentinel");
      const theirsNotes = await waitForNotifications(target(), sender, (l) =>
        l.some((n) => n.kind === "chat_dm" && n.target?.id === dm.id && n.preview === "sentinel"),
      );
      const theirsSentinel = theirsNotes.find((n) => n.kind === "chat_dm" && n.target?.id === dm.id && n.preview === "sentinel");
      if (!theirsSentinel) throw new Error("sender sentinel notification not found");
      await nextNotificationById(theirs, theirsSentinel.id);
      const ownerDm = await json<Conversation>(await openDm(target(), sender, "dm", org.owner.userId), 201);
      await say(target(), sender, ownerDm.id, "sentinel");
      const ownerNotes = await waitForNotifications(target(), org.owner, (l) =>
        l.some((n) => n.kind === "chat_dm" && n.target?.id === ownerDm.id),
      );
      const ownerSentinel = ownerNotes.find((n) => n.kind === "chat_dm" && n.target?.id === ownerDm.id);
      if (!ownerSentinel) throw new Error("owner sentinel notification not found");
      await nextNotificationById(admin, ownerSentinel.id);
      expect(notificationFrames(theirs)).toEqual([]);
      expect(notificationFrames(admin)).toEqual([]);
    } finally {
      mine.close();
      theirs.close();
      admin.close();
    }
  });

  test("targeted chat events from W2-1 become chat_mention and chat_buzz for a member, never for a non-member", async () => {
    // W2-1 writes these rows; until it ships, the suite writes them by SQL, which only the server has.
    if (target().name !== "server") return;
    const { org, dm, sender, recipient } = await dmPair();
    const messageId = Bun.randomUUIDv7();
    const row = (type: string, to: Person, payload: Record<string, unknown>) =>
      exec(
        "INSERT INTO outbox_events (id, org_id, event_type, aggregate_type, aggregate_id, target_org_id, target_user_id, payload) VALUES ($1, $2, $3, 'conversation', $4, $5, $6, ($7::text)::jsonb)",
        Bun.randomUUIDv7(),
        org.orgId,
        type,
        dm.id,
        to.orgId,
        to.userId,
        JSON.stringify(payload),
      );
    const base = { conversationId: dm.id, messageId, senderId: sender.userId };
    await row("message.mentioned", recipient, { ...base, recipientId: recipient.userId, preview: "@you look" });
    await row("message.buzzed", recipient, { ...base, recipientId: recipient.userId, buzzId: Bun.randomUUIDv7() });
    // The guest is not in the DM: the source's visibility check drops both of these.
    await row("message.mentioned", org.guest, { ...base, recipientId: org.guest.userId, preview: "leak" });
    await row("message.buzzed", org.guest, { ...base, recipientId: org.guest.userId, buzzId: Bun.randomUUIDv7() });
    const list = await waitForNotifications(target(), recipient, (l) => l.length === 2);
    const target_ = { type: "message", id: messageId, parentId: dm.id };
    expect(list.find((n) => n.kind === "chat_mention")).toMatchObject({ actorId: sender.userId, target: target_, preview: "@you look" });
    expect(list.find((n) => n.kind === "chat_buzz")).toMatchObject({ actorId: sender.userId, target: target_, preview: null });
    await settle(target());
    expect(await listAllNotifications(target(), org.guest)).toEqual([]);
  });
});
