// W2-1 acceptance (PR3a): Urgent/Buzz, receipts, acknowledgements, and pending buzzes (behaviours
// B1-B21). Runs on the server and the demo transport.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, deactivateInDb, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  type Buzz,
  type BuzzAck,
  type Conversation,
  contactRowId,
  createChannel,
  externalPair,
  fields,
  INSTANT,
  key,
  markRead,
  type Message,
  MESSAGE_KEYS,
  openDm,
  type Page,
  type PendingBuzz,
  readyBlob,
  say,
  send,
} from "./chat-fixtures.ts";
import { messageOk, nextEvent, replyOk, seen } from "./chat-w2-actions.ts";
import { ackBuzz, buzz, buzzOk, listBuzzes, pendingBuzzes, walkPendingBuzzes } from "./chat-w2-buzz-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  test("B1-B3: recipient buzz creates Buzz, updates rev/buzzedAt for all members, and notifies only B", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId, org.guest.userId]);
    const msg = await say(target(), org.member, room.id, `  urgent ${"z".repeat(150)}  `);

    const senderSock = await connect(target(), org.member);
    const bSock = await connect(target(), org.admin);
    const otherSock = await connect(target(), org.owner);
    const guestSock = await connect(target(), org.guest);
    try {
      const created = await buzzOk(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] });
      expectCamelCaseKeys(created);
      expect(Object.keys(created).sort()).toEqual(
        ["conversationId", "createdAt", "id", "isAll", "messageId", "recipients", "senderId"],
      );
      expect(created).toMatchObject({
        conversationId: room.id,
        messageId: msg.id,
        senderId: org.member.userId,
        isAll: false,
        recipients: [{ userId: org.admin.userId, isRead: false, acknowledgedAt: null }],
      });
      expect(created.createdAt).toMatch(INSTANT);

      const fetched = await messageOk(target(), org.member, room.id, msg.id);
      expect(fetched.rev).toBe(1);
      expect(fetched.buzzedAt).toMatch(INSTANT);

      for (const s of [senderSock, bSock, otherSock, guestSock]) {
        const updated = await nextEvent(s, "message.updated", room.id, msg.id);
        const updatedMsg = updated.data.message as Message;
        expect(Object.keys(updatedMsg).sort()).toEqual(MESSAGE_KEYS);
        expect(updatedMsg.rev).toBe(1);
        expect(updatedMsg.buzzedAt).toBe(fetched.buzzedAt);
      }

      const buzzedEv = await nextEvent(bSock, "message.buzzed", room.id, msg.id);
      expect(buzzedEv.tenantId).toBe(org.orgId);
      expect(buzzedEv.data).toEqual({
        conversationId: room.id,
        messageId: msg.id,
        senderId: org.member.userId,
        buzzId: created.id,
        recipientId: org.admin.userId,
        preview: `urgent ${"z".repeat(133)}`,
      });

      // Attachment-only message buzzes with preview: null.
      const blob = await readyBlob(target(), org.member);
      const attMsg = await json<Message>(
        await send(target(), org.member, room.id, { body: "", attachmentIds: [blob.id] }),
        201,
      );
      const attBuzz = await buzzOk(target(), org.member, room.id, attMsg.id, { recipientIds: [org.admin.userId] });
      const attEv = await nextEvent(bSock, "message.buzzed", room.id, attMsg.id);
      expect(attEv.data).toMatchObject({ buzzId: attBuzz.id, preview: null });

      const sentinel = await say(target(), org.member, room.id, "sentinel");
      for (const s of [senderSock, otherSock, guestSock]) {
        await nextEvent(s, "message.created", room.id, sentinel.id);
      }
      await Bun.sleep(300);
      expect(seen(senderSock, "message.buzzed", room.id)).toEqual([]);
      expect(seen(otherSock, "message.buzzed", room.id)).toEqual([]);
      expect(seen(guestSock, "message.buzzed", room.id)).toEqual([]);
    } finally {
      for (const s of [senderSock, bSock, otherSock, guestSock]) s.close();
    }
  });

  test("B4, B21: isAll buzzes the three other members in a group of four and 409s when alone", async () => {
    const org = await orgWithRoles(target());
    const solo = await createChannel(target(), org.member, []);
    const soloMsg = await say(target(), org.member, solo.id, "echo");
    await expectErrorEnvelope(
      await buzz(target(), org.member, solo.id, soloMsg.id, { isAll: true }),
      "conflict",
    );

    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId, org.guest.userId]);
    const msg = await say(target(), org.member, room.id, "all hands");
    const senderSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);
    const ownerSock = await connect(target(), org.owner);
    const guestSock = await connect(target(), org.guest);
    try {
      const created = await buzzOk(target(), org.member, room.id, msg.id, { isAll: true });
      const expectedRecipients = [org.admin.userId, org.owner.userId, org.guest.userId].sort();
      expect(created.isAll).toBe(true);
      expect(created.recipients.map((r) => r.userId)).toEqual(expectedRecipients);

      for (const [sock, person] of [
        [adminSock, org.admin],
        [ownerSock, org.owner],
        [guestSock, org.guest],
      ] as const) {
        const ev = await nextEvent(sock, "message.buzzed", room.id, msg.id);
        expect(ev.data).toMatchObject({ buzzId: created.id, recipientId: person.userId });
      }
      const sentinel = await say(target(), org.admin, room.id, "sentinel");
      await nextEvent(senderSock, "message.created", room.id, sentinel.id);
      await Bun.sleep(300);
      expect(seen(senderSock, "message.buzzed", room.id)).toEqual([]);
    } finally {
      for (const s of [senderSock, adminSock, ownerSock, guestSock]) s.close();
    }
  });

  test("B5, B20: buzz idempotency replay/conflict, duplicate recipientIds, separate key spaces, sys. key", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const sendKey = key();
    const msg = await json<Message>(
      await send(target(), org.member, room.id, { body: "ping" }, sendKey),
      201,
    );
    const bSock = await connect(target(), org.admin);
    try {
      // Reusing the send key on buzz does not conflict because routes 8 and 21 keep separate key spaces.
      const first = await buzzOk(
        target(),
        org.member,
        room.id,
        msg.id,
        { recipientIds: [org.owner.userId, org.admin.userId] },
        sendKey,
      );
      await nextEvent(bSock, "message.buzzed", room.id, msg.id);
      await nextEvent(bSock, "message.updated", room.id, msg.id);

      // Same recipients in reversed order and uppercase replay the existing buzz with current state.
      await json<BuzzAck>(await ackBuzz(target(), org.admin, room.id, msg.id), 200);
      const replay = await buzzOk(
        target(),
        org.member,
        room.id,
        msg.id,
        { recipientIds: [org.admin.userId.toUpperCase(), org.owner.userId] },
        sendKey,
      );
      expect(replay.id).toBe(first.id);
      expect(replay.recipients.find((r) => r.userId === org.admin.userId)?.acknowledgedAt).toMatch(INSTANT);

      await expectErrorEnvelope(
        await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] }, sendKey),
        "conflict",
      );
      await expectErrorEnvelope(
        await buzz(target(), org.member, room.id, msg.id, { isAll: true }, sendKey),
        "conflict",
      );

      // Duplicate recipient id -> 400 on /recipientIds/1.
      const dup = await buzz(target(), org.member, room.id, msg.id, {
        recipientIds: [org.admin.userId, org.admin.userId.toUpperCase()],
      });
      expect(new Set(await fields(dup))).toEqual(new Set(["/recipientIds/1"]));

      // B20: sys. prefix on Idempotency-Key -> 400 on Idempotency-Key.
      for (const badKey of ["sys.", "sys.buzz"]) {
        const res = await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] }, badKey);
        expect(new Set(await fields(res))).toEqual(new Set(["Idempotency-Key"]));
      }
      expect(new Set(await fields(await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] }, null)))).toEqual(
        new Set(["Idempotency-Key"]),
      );

      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(bSock, "message.created", room.id, sentinel.id);
      await Bun.sleep(300);
      expect(seen(bSock, "message.buzzed", room.id, msg.id)).toEqual([]);
      expect(seen(bSock, "message.updated", room.id, msg.id)).toEqual([]);
    } finally {
      bSock.close();
    }
  });

  test("B6-B10: authorization order, recipient validation, body shapes, and 6th-buzz 409", async () => {
    const org = await orgWithRoles(target());
    const inactive = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId, inactive.userId]);
    await deactivateInDb(target(), org.orgId, inactive.userId);
    const otherRoom = await createChannel(target(), org.member, []);
    const msg = await say(target(), org.member, room.id, "author msg");
    const guestMsg = await say(target(), org.guest, room.id, "guest msg");
    const otherMsg = await say(target(), org.member, otherRoom.id, "elsewhere");

    // B10: non-member gets 404 even with malformed body/missing key; malformed ids get 400.
    await expectErrorEnvelope(await buzz(target(), org.owner, room.id, msg.id, { bogus: 1 }, null), "not_found");
    await expectErrorEnvelope(await buzz(target(), org.member, "nope", msg.id, { bogus: 1 }), "invalid_request");
    await expectErrorEnvelope(await buzz(target(), org.member, room.id, "nope", { bogus: 1 }), "invalid_request");
    await expectErrorEnvelope(await buzz(target(), org.member, room.id, Bun.randomUUIDv7(), { bogus: 1 }), "not_found");
    await expectErrorEnvelope(await buzz(target(), org.member, room.id, otherMsg.id, { bogus: 1 }), "not_found");

    // B6: non-author gets 403; guest author gets 403 (checked before body validation).
    await expectErrorEnvelope(
      await buzz(target(), org.admin, room.id, msg.id, { recipientIds: [org.member.userId] }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await buzz(target(), org.guest, room.id, guestMsg.id, { bogus: 1 }, null),
      "permission_denied",
    );

    // B7: non-member recipient -> /recipientIds/0; sender's own id -> its index; deactivated member -> its index.
    expect(new Set(await fields(await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.owner.userId] })))).toEqual(
      new Set(["/recipientIds/0"]),
    );
    expect(
      new Set(await fields(await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId, org.member.userId] }))),
    ).toEqual(new Set(["/recipientIds/1"]));
    expect(
      new Set(await fields(await buzz(target(), org.member, room.id, msg.id, { recipientIds: [inactive.userId] }))),
    ).toEqual(new Set(["/recipientIds/0"]));

    // B8: both, neither, or empty recipientIds is 400 invalid_request.
    await expectErrorEnvelope(
      await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId], isAll: true }),
      "invalid_request",
    );
    await expectErrorEnvelope(await buzz(target(), org.member, room.id, msg.id, {}), "invalid_request");
    await expectErrorEnvelope(await buzz(target(), org.member, room.id, msg.id, { recipientIds: [] }), "invalid_request");
    expect(
      new Set(await fields(await buzz(target(), org.member, room.id, msg.id, { recipientIds: ["bad-uuid"] }))),
    ).toEqual(new Set(["/recipientIds/0"]));

    // B9: 5 buzzes succeed, 6th buzz is 409 conflict.
    const keys: string[] = [];
    for (let i = 0; i < 5; i++) {
      const k = key();
      keys.push(k);
      await buzzOk(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] }, k);
    }
    await expectErrorEnvelope(
      await buzz(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] }),
      "conflict",
    );
    expect((await buzzOk(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] }, keys[0])).messageId).toBe(msg.id);
  });

  test("B11: blocked ext_dm forbids new buzzes (403) while pre-block buzzes remain acknowledgeable", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const extMsg = await say(target(), a, ext.id, "across orgs");
    const aSock = await connect(target(), a);
    const bSock = await connect(target(), b);
    try {
      const pre = await buzzOk(target(), a, ext.id, extMsg.id, { recipientIds: [b.userId] });
      const buzzEv = await nextEvent(bSock, "message.buzzed", ext.id, extMsg.id);
      expect(buzzEv.tenantId).toBe(b.orgId);

      const blocked = await api(target(), "POST", `/v1/contacts/external/${await contactRowId(target(), b, a)}/block`, {
        cookie: b.cookie,
      });
      expect(blocked.status).toBeLessThan(300);

      await expectErrorEnvelope(
        await buzz(target(), a, ext.id, extMsg.id, { recipientIds: [b.userId] }),
        "permission_denied",
      );

      // Inactive ext_dm pair still allows acknowledging an earlier buzz.
      const acked = await json<BuzzAck>(await ackBuzz(target(), b, ext.id, extMsg.id), 200);
      expect(acked.messageId).toBe(extMsg.id);
      expect(acked.acknowledgedAt).toMatch(INSTANT);
      const aAckEv = await nextEvent(aSock, "message.buzz_acknowledged", ext.id, extMsg.id);
      expect(aAckEv.tenantId).toBe(a.orgId);
      expect(aAckEv.data).toMatchObject({ buzzId: pre.id, userId: b.userId });
    } finally {
      aSock.close();
      bSock.close();
    }
  });

  test("B12-B15, B18: ack idempotency, rev unchanged, read receipts, and buzzing replies", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId, org.guest.userId]);
    const root = await say(target(), org.member, room.id, "root");
    // B18: buzzing a reply is allowed.
    const reply = await replyOk(target(), org.member, room.id, root.id, "reply");

    const senderSock = await connect(target(), org.member);
    const bSock = await connect(target(), org.admin);
    const otherSock = await connect(target(), org.owner);
    try {
      const bz = await buzzOk(target(), org.member, room.id, reply.id, { recipientIds: [org.admin.userId] });
      expect((await messageOk(target(), org.member, room.id, reply.id)).rev).toBe(1);
      await nextEvent(bSock, "message.buzzed", room.id, reply.id);

      // B14: unbuzzed member gets 404 on ack and 404 on listBuzzes.
      await expectErrorEnvelope(await ackBuzz(target(), org.owner, room.id, reply.id), "not_found");
      await expectErrorEnvelope(await listBuzzes(target(), org.owner, room.id, reply.id), "not_found");
      await expectErrorEnvelope(await ackBuzz(target(), await person(target(), "member", org.orgId), room.id, reply.id), "not_found");

      // B15: isRead stays false at seq - 1 and turns true when marked read at reply.seq.
      await json(await markRead(target(), org.admin, room.id, reply.seq - 1), 200);
      let receipts = await json<Page<Buzz>>(await listBuzzes(target(), org.member, room.id, reply.id), 200);
      expect(receipts.nextCursor).toBeNull();
      expect(receipts.data[0].recipients[0].isRead).toBe(false);

      await json(await markRead(target(), org.admin, room.id, reply.seq), 200);
      receipts = await json<Page<Buzz>>(await listBuzzes(target(), org.admin, room.id, reply.id), 200);
      expect(receipts.data[0].recipients[0].isRead).toBe(true);

      // B12: ack returns 200, emits to sender and B, leaves rev at 1.
      const ack1 = await json<BuzzAck>(await ackBuzz(target(), org.admin, room.id, reply.id), 200);
      expect(Object.keys(ack1).sort()).toEqual(["acknowledgedAt", "messageId"]);
      expect(ack1.messageId).toBe(reply.id);
      expect(ack1.acknowledgedAt).toMatch(INSTANT);
      expect((await messageOk(target(), org.member, room.id, reply.id)).rev).toBe(1);

      for (const s of [senderSock, bSock]) {
        const ackEv = await nextEvent(s, "message.buzz_acknowledged", room.id, reply.id);
        expect(ackEv.data).toEqual({
          conversationId: room.id,
          messageId: reply.id,
          buzzId: bz.id,
          userId: org.admin.userId,
          acknowledgedAt: ack1.acknowledgedAt,
        });
      }

      // B13: second ack returns same acknowledgedAt and emits nothing.
      const ack2 = await json<BuzzAck>(await ackBuzz(target(), org.admin, room.id, reply.id), 200);
      expect(ack2).toEqual(ack1);

      // Guest can also be buzzed and acknowledge.
      await buzzOk(target(), org.member, room.id, root.id, { recipientIds: [org.guest.userId] });
      const guestAck = await json<BuzzAck>(await ackBuzz(target(), org.guest, room.id, root.id), 200);
      expect(guestAck.acknowledgedAt).toMatch(INSTANT);

      const sentinel = await say(target(), org.member, room.id, "sentinel");
      for (const s of [senderSock, bSock, otherSock]) {
        await nextEvent(s, "message.created", room.id, sentinel.id);
      }
      await Bun.sleep(300);
      expect(seen(senderSock, "message.buzz_acknowledged", room.id, reply.id)).toEqual([]);
      expect(seen(bSock, "message.buzz_acknowledged", room.id, reply.id)).toEqual([]);
      expect(seen(otherSock, "message.buzz_acknowledged", room.id)).toEqual([]);
    } finally {
      for (const s of [senderSock, bSock, otherSock]) s.close();
    }
  });

  test("B16, B17, B19: GET /v1/buzzes lists pending, drops on ack or leave (even after re-add), and pages", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const m1 = await say(target(), org.member, room.id, "first");
    const m2 = await say(target(), org.member, room.id, "second");
    const m3 = await say(target(), org.member, room.id, "third");

    const b1 = await buzzOk(target(), org.member, room.id, m1.id, { recipientIds: [org.admin.userId] });
    const b2 = await buzzOk(target(), org.member, room.id, m2.id, { recipientIds: [org.admin.userId] });
    const b3 = await buzzOk(target(), org.member, room.id, m3.id, { recipientIds: [org.admin.userId] });

    // B16 + B19: newest first, shape, limit validation, limit=500 -> 200, paging with limit=1.
    const list = await json<Page<PendingBuzz>>(await pendingBuzzes(target(), org.admin), 200);
    expect(list.data.map((p) => p.buzzId)).toEqual([b3.id, b2.id, b1.id]);
    expect(list.nextCursor).toBeNull();
    expect(Object.keys(list.data[0]).sort()).toEqual(
      ["buzzId", "conversationId", "createdAt", "messageId", "preview", "senderId"],
    );
    expect(list.data[0]).toMatchObject({
      buzzId: b3.id,
      conversationId: room.id,
      messageId: m3.id,
      senderId: org.member.userId,
      preview: "third",
    });
    expect(list.data[0].createdAt).toMatch(INSTANT);

    expect(new Set(await fields(await pendingBuzzes(target(), org.admin, "limit=0")))).toEqual(new Set(["limit"]));
    expect(new Set(await fields(await pendingBuzzes(target(), org.admin, "cursor=garbage")))).toEqual(new Set(["cursor"]));
    expect((await pendingBuzzes(target(), org.admin, "limit=500")).status).toBe(200);

    const pages = await walkPendingBuzzes(target(), org.admin, 1);
    expect(pages.map((p) => p.length)).toEqual([1, 1, 1]);
    expect(pages.flat().map((p) => p.buzzId)).toEqual([b3.id, b2.id, b1.id]);

    // B16: ack removes m3's buzz from pending list.
    await json<BuzzAck>(await ackBuzz(target(), org.admin, room.id, m3.id), 200);
    const afterAck = await json<Page<PendingBuzz>>(await pendingBuzzes(target(), org.admin), 200);
    expect(afterAck.data.map((p) => p.buzzId)).toEqual([b2.id, b1.id]);

    // B17: leaving hides remaining pending buzzes; re-adding does not resurrect them.
    expect((await api(target(), "POST", `/v1/conversations/${room.id}/leave`, { cookie: org.admin.cookie })).status).toBe(204);
    expect((await json<Page<PendingBuzz>>(await pendingBuzzes(target(), org.admin), 200)).data).toEqual([]);

    expect(
      (await api(target(), "POST", `/v1/conversations/${room.id}/members`, {
        cookie: org.member.cookie,
        body: { userIds: [org.admin.userId] },
      })).status,
    ).toBe(200);
    expect((await json<Page<PendingBuzz>>(await pendingBuzzes(target(), org.admin), 200)).data).toEqual([]);
  });

  test("B22: a recipient reads only the buzzes that name them; the sender reads all", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const msg = await say(target(), org.member, room.id, "two buzzes");
    const toAdmin = await buzzOk(target(), org.member, room.id, msg.id, { recipientIds: [org.admin.userId] });
    const toOwner = await buzzOk(target(), org.member, room.id, msg.id, { recipientIds: [org.owner.userId] });

    const senderView = await json<Page<Buzz>>(await listBuzzes(target(), org.member, room.id, msg.id), 200);
    expect(senderView.data.map((b) => b.id)).toEqual([toAdmin.id, toOwner.id]);

    const adminView = await json<Page<Buzz>>(await listBuzzes(target(), org.admin, room.id, msg.id), 200);
    expect(adminView.data.map((b) => b.id)).toEqual([toAdmin.id]);
    expect(adminView.data[0].recipients.map((r) => r.userId)).toEqual([org.admin.userId]);

    const ownerView = await json<Page<Buzz>>(await listBuzzes(target(), org.owner, room.id, msg.id), 200);
    expect(ownerView.data.map((b) => b.id)).toEqual([toOwner.id]);
  });
});
