// W2-2 acceptance: the guest isolation matrix for notifications (rows N1-N10). A notification is
// readable only by its recipient (`recipientId === user.id`), in the recipient's own org, and only while
// the recipient can still see its source object. Written by the lead before the build; do not edit to
// make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { exec } from "./fixtures.ts";
import { deactivateInDb, json, orgWithRoles, person, signIn } from "./org-fixtures.ts";
import { type Conversation, createChannel, externalPair, openDm, rows, say, tuple } from "./chat-fixtures.ts";
import { connect } from "./ws-fixtures.ts";
import {
  enableDnd,
  getSettings,
  listAllNotifications,
  markAllRead,
  markOneRead,
  nextNotificationById,
  nextNotificationEvent,
  notificationFrames,
  putSettings,
  type Settings,
  settle,
  unreadCount,
  waitForNotifications,
} from "./notify-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("notifications", (target) => {
  /** An org whose guest shares a channel with the member, and a DM the guest opened with the member. */
  async function setup() {
    const org = await orgWithRoles(target());
    await createChannel(target(), org.member, [org.guest.userId]);
    const dm = await json<Conversation>(await openDm(target(), org.guest, "dm", org.member.userId), 201);
    return { org, dm };
  }

  test("N1: a guest gets a DM notification, and only the guest's socket gets its frame", async () => {
    const { org, dm } = await setup();
    const guestSocket = await connect(target(), org.guest);
    const adminSocket = await connect(target(), org.admin);
    try {
      await say(target(), org.member, dm.id, "hi guest");
      const event = await nextNotificationEvent(guestSocket, "notification.created");
      expect(event.tenantId).toBe(org.orgId);
      expect(event.data.notification).toMatchObject({ recipientId: org.guest.userId, kind: "chat_dm", actorId: org.member.userId });
      // Same-consumer sentinel: a DM to the admin makes a notification through the same
      // consumer, later in its cursor order than the guest's row, so its frame on this
      // socket proves any frame for the guest DM would already have arrived. The wait
      // matches the sentinel's own id, so a leaked frame stays buffered for the assertion.
      const adminDm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
      await say(target(), org.member, adminDm.id, "sentinel");
      const notes = await waitForNotifications(target(), org.admin, (l) =>
        l.some((n) => n.kind === "chat_dm" && n.target?.id === adminDm.id),
      );
      const sentinelNote = notes.find((n) => n.kind === "chat_dm" && n.target?.id === adminDm.id);
      if (!sentinelNote) throw new Error("sentinel notification not found");
      await nextNotificationById(adminSocket, sentinelNote.id);
      expect(notificationFrames(adminSocket)).toEqual([]);
    } finally {
      guestSocket.close();
      adminSocket.close();
    }
  });

  test("N2: every row a guest lists has the guest as recipient; the member's rows never appear", async () => {
    const { org, dm } = await setup();
    await say(target(), org.member, dm.id, "to the guest");
    await say(target(), org.guest, dm.id, "to the member");
    const guestList = await waitForNotifications(target(), org.guest, (l) => l.length === 1);
    const memberList = await waitForNotifications(target(), org.member, (l) => l.length === 1);
    expect(guestList.every((n) => n.recipientId === org.guest.userId)).toBe(true);
    expect(memberList.every((n) => n.recipientId === org.member.userId)).toBe(true);
    expect(guestList.map((n) => n.id)).not.toContain(memberList[0].id);
  });

  test("N3: a guest cannot read a member's notification, and the guest's read-all leaves the member's alone", async () => {
    const { org, dm } = await setup();
    await say(target(), org.guest, dm.id, "for the member");
    await say(target(), org.member, dm.id, "for the guest");
    const [memberN] = await waitForNotifications(target(), org.member, (l) => l.length === 1);
    await waitForNotifications(target(), org.guest, (l) => l.length === 1);
    await expectErrorEnvelope(await markOneRead(target(), org.guest, memberN.id), "not_found");
    expect(await json(await markAllRead(target(), org.guest, null), 200)).toEqual({ unreadCount: 0 });
    expect(await unreadCount(target(), org.member)).toBe(1);
    expect((await listAllNotifications(target(), org.member))[0].isRead).toBe(false);
  });

  test("N4: a roster row plus a userset tuple, without a direct guest tuple, gets a guest no notification", async () => {
    // Tuples and roster rows are written by SQL, which only the server target has (as in chat G11).
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const dm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    const teamId = Bun.randomUUIDv7();
    await tuple(org.orgId, dm.id, "team", teamId, "member");
    await rows(
      "INSERT INTO permission_tuples (id, org_id, object_type, object_id, relation, subject_type, subject_id) VALUES ($1, $2, 'team', $3, 'member', 'user', $4)",
      Bun.randomUUIDv7(),
      org.orgId,
      teamId,
      org.guest.userId,
    );
    await rows(
      "INSERT INTO conversation_members (id, conversation_id, org_id, user_id) VALUES ($1, $2, $3, $4)",
      Bun.randomUUIDv7(),
      dm.id,
      org.orgId,
      org.guest.userId,
    );
    await say(target(), org.member, dm.id, "members only");
    await waitForNotifications(target(), org.admin, (l) => l.length === 1);
    await settle(target());
    expect(await listAllNotifications(target(), org.guest)).toEqual([]);
  });

  test("N5: after a guest loses access, its notification is restricted: no actor, target or preview, not counted", async () => {
    // Removing a DM participant has no endpoint in v1, so the tuple is deleted by SQL (server only).
    if (target().name !== "server") return;
    const { org, dm } = await setup();
    await say(target(), org.member, dm.id, "secret plans");
    const [before] = await waitForNotifications(target(), org.guest, (l) => l.length === 1);
    expect(before.isRestricted).toBe(false);
    await exec(
      "DELETE FROM permission_tuples WHERE org_id = $1 AND object_type = 'conversation' AND object_id = $2 AND subject_id = $3",
      org.orgId,
      dm.id,
      org.guest.userId,
    );
    const [after] = await listAllNotifications(target(), org.guest);
    expect(after).toMatchObject({
      id: before.id,
      recipientId: org.guest.userId,
      kind: "chat_dm",
      isRestricted: true,
      actorId: null,
      target: null,
      preview: null,
    });
    expect(JSON.stringify(after)).not.toContain(dm.id);
    // W2-14: the count follows the list's visibility rule (docs/notifications.md).
    expect(await unreadCount(target(), org.guest)).toBe(0);
    expect((await markOneRead(target(), org.guest, before.id)).status).toBe(204);
    expect(await unreadCount(target(), org.guest)).toBe(0);
  });

  test("N6: an ext_dm peer is notified in its own org, and neither org's admin can see or read it", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const socket = await connect(target(), b);
    try {
      await say(target(), a, ext.id, "hello from across");
      const event = await nextNotificationEvent(socket, "notification.created");
      expect(event.tenantId).toBe(b.orgId);
      expect(event.data.notification).toMatchObject({ recipientId: b.userId, kind: "chat_dm", actorId: a.userId });
      const id = event.data.notification.id;
      for (const admin of [await person(target(), "admin", a.orgId), await person(target(), "admin", b.orgId)]) {
        expect((await listAllNotifications(target(), admin)).map((n) => n.id)).not.toContain(id);
        await expectErrorEnvelope(await markOneRead(target(), admin, id), "not_found");
      }
      await expectErrorEnvelope(await markOneRead(target(), a, id), "not_found");
    } finally {
      socket.close();
    }
  });

  test("N7: an owner or admin of the guest's org cannot see or read the guest's notification", async () => {
    const { org, dm } = await setup();
    await say(target(), org.member, dm.id, "for the guest");
    const [n] = await waitForNotifications(target(), org.guest, (l) => l.length === 1);
    for (const who of [org.owner, org.admin]) {
      expect((await listAllNotifications(target(), who)).map((x) => x.id)).not.toContain(n.id);
      await expectErrorEnvelope(await markOneRead(target(), who, n.id), "not_found");
    }
    expect((await listAllNotifications(target(), org.guest))[0].isRead).toBe(false);
  });

  test("N8: a guest with DND on gets silent notifications that still count", async () => {
    const { org, dm } = await setup();
    await enableDnd(target(), org.guest);
    await say(target(), org.member, dm.id, "shh");
    const [n] = await waitForNotifications(target(), org.guest, (l) => l.length === 1);
    expect(n.isSilent).toBe(true);
    expect(await unreadCount(target(), org.guest)).toBe(1);
  });

  test("N9: a deactivated guest gets no notification", async () => {
    const { org, dm } = await setup();
    await deactivateInDb(target(), org.orgId, org.guest.userId);
    await say(target(), org.member, dm.id, "are you there");
    // Same-consumer sentinel: a DM to the admin is ingested later in the consumer's global
    // cursor order than the guest's row, so its arrival proves that row was already
    // ingested (or correctly dropped).
    const adminDm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    await say(target(), org.member, adminDm.id, "sentinel");
    await waitForNotifications(target(), org.admin, (l) => l.some((n) => n.kind === "chat_dm"));
    await target().fixtures.setMembership(org.orgId, org.guest.userId, { deactivated: false });
    const cookie = await signIn(target(), org.guest.email);
    expect(await listAllNotifications(target(), { ...org.guest, cookie })).toEqual([]);
  });

  test("N10: settings belong to one user: a guest's DND does not change a member's", async () => {
    const { org } = await setup();
    await enableDnd(target(), org.guest);
    expect(await json<Settings>(await getSettings(target(), org.member), 200)).toEqual({
      isDndEnabled: false,
      dndEndsAt: null,
      isDndActive: false,
    });
    await json(await putSettings(target(), org.member, { isDndEnabled: false, dndEndsAt: null }), 200);
    expect((await json<Settings>(await getSettings(target(), org.guest), 200)).isDndActive).toBe(true);
  });
});
