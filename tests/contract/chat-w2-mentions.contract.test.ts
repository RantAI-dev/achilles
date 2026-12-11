// W2-1 acceptance (PR3a): mentions on messages and Idempotency-Key `sys.` rejection (behaviours
// M1-M11). Runs on the server and the demo transport.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import {
  createChannel,
  fields,
  key,
  getConversation,
  type Message,
  MESSAGE_KEYS,
  messagesPage,
  type Page,
  deliverSentinel,
  readyBlob,
  say,
  send,
} from "./chat-fixtures.ts";
import {
  getMessage,
  messageOk,
  nextEvent,
  pin,
  pinsPage,
  reactOk,
  repliesPage,
  replyOk,
  seen,
  unpin,
} from "./chat-w2-actions.ts";
import { sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(120_000);

/** Creates a user group owned by `owner` and returns its id (POST /v1/user-groups). */
async function createUserGroup(target: Parameters<typeof api>[0], owner: Person, memberIds: string[]): Promise<string> {
  const res = await api(target, "POST", "/v1/user-groups", {
    cookie: owner.cookie,
    body: { handle: `grp-${Bun.randomUUIDv7().replaceAll("-", "").slice(-10)}`, name: "order", description: "", memberIds },
  });
  return (await json<{ id: string }>(res, 201)).id;
}

describeContract("chat", (target) => {
  test("M1: mentionUserIds stores [B] and sends message.mentioned only to B", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const senderSock = await connect(target(), org.member);
    const mentionedSock = await connect(target(), org.admin);
    const otherSock = await connect(target(), org.owner);
    try {
      const longText = `  hi @Admin ${"x".repeat(150)}  `;
      const msg = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: longText,
          mentionUserIds: [org.admin.userId],
        }),
        201,
      );
      expect(Object.keys(msg).sort()).toEqual(MESSAGE_KEYS);
      expectCamelCaseKeys(msg);
      expect(msg).toMatchObject({
        kind: "text",
        mentionUserIds: [org.admin.userId],
        hasMentionAll: false,
        buzzedAt: null,
      });

      const ev = await nextEvent(mentionedSock, "message.mentioned", room.id, msg.id);
      expect(ev.tenantId).toBe(org.orgId);
      expect(ev.data).toEqual({
        conversationId: room.id,
        messageId: msg.id,
        senderId: org.member.userId,
        recipientId: org.admin.userId,
        preview: `hi @Admin ${"x".repeat(130)}`,
      });

      // An attachment-only mention produces preview: null; a reply mentioning the root author emits both events.
      const blob = await readyBlob(target(), org.admin);
      const replyMention = await json<Message>(
        await sendWithMentions(target(), org.admin, room.id, {
          body: "",
          attachmentIds: [blob.id],
          threadRootId: msg.id,
          mentionUserIds: [org.member.userId],
        }),
        201,
      );
      const repliedEv = await nextEvent(senderSock, "message.replied", room.id, replyMention.id);
      expect(repliedEv.data).toMatchObject({ recipientId: org.member.userId, preview: null });
      const mentionedAuthorEv = await nextEvent(senderSock, "message.mentioned", room.id, replyMention.id);
      expect(mentionedAuthorEv.data).toEqual({
        conversationId: room.id,
        messageId: replyMention.id,
        senderId: org.admin.userId,
        recipientId: org.member.userId,
        preview: null,
      });

      const sentinel = await say(target(), org.member, room.id, "sentinel");
      for (const s of [senderSock, mentionedSock, otherSock]) {
        await nextEvent(s, "message.created", room.id, sentinel.id);
      }
      // The sentinel frames awaited above bound both sockets: message.mentioned rows are
      // aggregate-delivery outbox rows carrying a target user (the conversation handler in
      // crates/achilles-message/src/outbox.rs), claimed in id order before the sentinel's row.
      // Consume sentinel; sender received no message.mentioned for its own first send, otherSock received none at all.
      expect(seen(senderSock, "message.mentioned", room.id, msg.id)).toEqual([]);
      expect(seen(otherSock, "message.mentioned", room.id)).toEqual([]);
    } finally {
      for (const s of [senderSock, mentionedSock, otherSock]) s.close();
    }
  });

  test("M2: non-member mention ids are dropped and receive no event", async () => {
    const org = await orgWithRoles(target());
    const otherOrgId = await target().fixtures.createOrg();
    const foreign = await person(target(), "member", otherOrgId);
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const outsiderSock = await connect(target(), org.owner);
    const foreignSock = await connect(target(), foreign);
    try {
      const msg = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: "hello",
          mentionUserIds: [org.owner.userId, foreign.userId, Bun.randomUUIDv7(), org.admin.userId],
        }),
        201,
      );
      expect(msg.mentionUserIds).toEqual([org.admin.userId]);

      const onlyOutsiders = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: "nobody here",
          mentionUserIds: [org.owner.userId, Bun.randomUUIDv7()],
        }),
        201,
      );
      expect(onlyOutsiders.mentionUserIds).toEqual([]);

      // Sentinels on the checked sockets themselves: neither user is in the room, so the
      // sentinel travels through a channel of their own, still on the same dispatcher path.
      await deliverSentinel(target(), org.owner, outsiderSock);
      await deliverSentinel(target(), foreign, foreignSock);
      expect(outsiderSock.frames.filter((f) => JSON.stringify(f).includes(room.id))).toEqual([]);
      expect(foreignSock.frames.filter((f) => JSON.stringify(f).includes(room.id))).toEqual([]);
    } finally {
      outsiderSock.close();
      foreignSock.close();
    }
  });

  test("M3: mentioning yourself stores nothing for you and emits nothing to you", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const senderSock = await connect(target(), org.member);
    const adminSock = await connect(target(), org.admin);
    try {
      const selfOnly = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: "note to self",
          mentionUserIds: [org.member.userId],
        }),
        201,
      );
      expect(selfOnly.mentionUserIds).toEqual([]);

      const mixed = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: "self and admin",
          mentionUserIds: [org.member.userId, org.admin.userId],
        }),
        201,
      );
      expect(mixed.mentionUserIds).toEqual([org.admin.userId]);
      await nextEvent(adminSock, "message.mentioned", room.id, mixed.id);

      const sentinel = await say(target(), org.admin, room.id, "sentinel");
      await nextEvent(senderSock, "message.created", room.id, sentinel.id);
      expect(seen(senderSock, "message.mentioned", room.id)).toEqual([]);
    } finally {
      senderSock.close();
      adminSock.close();
    }
  });

  test("M4: a repeated mentionUserIds entry is 400 duplicate on its index, and the order of distinct ids is kept", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);

    const dup = await sendWithMentions(target(), org.member, room.id, {
      body: "ping",
      mentionUserIds: [org.admin.userId, org.owner.userId, org.admin.userId],
    });
    const body = await expectErrorEnvelope(dup, "invalid_request");
    expect((body.error.errors ?? []).map((e) => `${e.field} ${e.code}`)).toEqual(["/mentionUserIds/2 duplicate"]);

    // Distinct ids keep request order in the stored list.
    const ordered = await json<Message>(
      await sendWithMentions(target(), org.member, room.id, {
        body: "two",
        mentionUserIds: [org.owner.userId, org.admin.userId],
      }),
      201,
    );
    expect(ordered.mentionUserIds).toEqual([org.owner.userId, org.admin.userId]);

    // The idempotency hash sorts the ids, so the same set in another order replays the first send.
    const idempotencyKey = key();
    const first = await json<Message>(
      await sendWithMentions(target(), org.member, room.id, { body: "order", mentionUserIds: [org.admin.userId, org.owner.userId] }, idempotencyKey),
      201,
    );
    const replay = await json<Message>(
      await sendWithMentions(target(), org.member, room.id, { body: "order", mentionUserIds: [org.owner.userId, org.admin.userId] }, idempotencyKey),
      201,
    );
    expect(replay.id).toBe(first.id);
  });

  test("M4b: the same distinct mentionGroupIds in another order replay the first send, on both doors", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const groupA = await createUserGroup(target(), org.owner, [org.admin.userId]);
    const groupB = await createUserGroup(target(), org.owner, [org.admin.userId]);
    const idempotencyKey = key();

    const first = await json<Message>(
      await send(target(), org.member, room.id, { body: "@groups order", mentionGroupIds: [groupA, groupB] }, idempotencyKey),
      201,
    );
    const replay = await json<Message>(
      await send(target(), org.member, room.id, { body: "@groups order", mentionGroupIds: [groupB, groupA] }, idempotencyKey),
      201,
    );
    expect(replay.id).toBe(first.id);
  });

  test("M5: hasMentionAll sends message.mentioned to the three other active members in a group of four", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId, org.guest.userId]);
    const sockets = {
      member: await connect(target(), org.member),
      admin: await connect(target(), org.admin),
      owner: await connect(target(), org.owner),
      guest: await connect(target(), org.guest),
    };
    try {
      const msg = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: "@all please review",
          hasMentionAll: true,
        }),
        201,
      );
      expect(msg.hasMentionAll).toBe(true);
      expect(msg.mentionUserIds).toEqual([]);

      for (const recipient of [
        [sockets.admin, org.admin],
        [sockets.owner, org.owner],
        [sockets.guest, org.guest],
      ] as const) {
        const ev = await nextEvent(recipient[0], "message.mentioned", room.id, msg.id);
        expect(ev.data).toEqual({
          conversationId: room.id,
          messageId: msg.id,
          senderId: org.member.userId,
          recipientId: recipient[1].userId,
          preview: "@all please review",
        });
      }

      const sentinel = await say(target(), org.admin, room.id, "sentinel");
      await nextEvent(sockets.member, "message.created", room.id, sentinel.id);
      expect(seen(sockets.member, "message.mentioned", room.id)).toEqual([]);
    } finally {
      for (const s of Object.values(sockets)) s.close();
    }
  });

  test("M6: guest hasMentionAll rules (true -> 403 before validation, wrong type -> 400, mentionUserIds -> 201)", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.guest.userId]);

    await expectErrorEnvelope(
      await sendWithMentions(target(), org.guest, room.id, { body: "hey @all", hasMentionAll: true }),
      "permission_denied",
    );
    // Guest check runs before field validation when hasMentionAll is true.
    await expectErrorEnvelope(
      await sendWithMentions(target(), org.guest, room.id, { body: "", hasMentionAll: true }),
      "permission_denied",
    );

    const wrongType = await sendWithMentions(target(), org.guest, room.id, {
      body: "hey",
      hasMentionAll: "true",
    });
    expect(new Set(await fields(wrongType))).toEqual(new Set(["/hasMentionAll"]));

    const allowed = await json<Message>(
      await sendWithMentions(target(), org.guest, room.id, {
        body: "hi @member",
        mentionUserIds: [org.member.userId],
        hasMentionAll: false,
      }),
      201,
    );
    expect(allowed.mentionUserIds).toEqual([org.member.userId]);
    expect(allowed.hasMentionAll).toBe(false);
  });

  test("M7: mentionUserIds and hasMentionAll validation pointers", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);

    const fiftyOne = Array.from({ length: 51 }, () => Bun.randomUUIDv7());
    const tooMany = await sendWithMentions(target(), org.member, room.id, {
      body: "crowd",
      mentionUserIds: fiftyOne,
    });
    expect(new Set(await fields(tooMany))).toEqual(new Set(["/mentionUserIds"]));

    const fiftyOk = await json<Message>(
      await sendWithMentions(target(), org.member, room.id, {
        body: "fifty",
        mentionUserIds: fiftyOne.slice(0, 50),
      }),
      201,
    );
    expect(fiftyOk.mentionUserIds).toEqual([]);

    const badIndex = await sendWithMentions(target(), org.member, room.id, {
      body: "bad item",
      mentionUserIds: [org.admin.userId, "not-a-uuid"],
    });
    expect(new Set(await fields(badIndex))).toEqual(new Set(["/mentionUserIds/1"]));

    const wrongType = await sendWithMentions(target(), org.member, room.id, {
      body: "wrong type",
      mentionUserIds: org.admin.userId,
    });
    expect(new Set(await fields(wrongType))).toEqual(new Set(["/mentionUserIds"]));

    const combined = await sendWithMentions(target(), org.member, room.id, {
      body: "   ",
      mentionUserIds: [org.admin.userId, "bad"],
      hasMentionAll: "yes",
    });
    expect(new Set(await fields(combined))).toEqual(
      new Set(["/body", "/mentionUserIds/1", "/hasMentionAll"]),
    );
  });

  test("M8: mention idempotency replay emits no duplicate event and conflicts on changed mentions", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    const adminSock = await connect(target(), org.admin);
    try {
      const k = `idem-${Bun.randomUUIDv7()}`;
      const first = await json<Message>(
        await sendWithMentions(
          target(),
          org.member,
          room.id,
          { body: "ping", mentionUserIds: [org.admin.userId] },
          k,
        ),
        201,
      );
      await nextEvent(adminSock, "message.created", room.id, first.id);
      await nextEvent(adminSock, "message.mentioned", room.id, first.id);

      const replay = await json<Message>(
        await sendWithMentions(
          target(),
          org.member,
          room.id,
          { body: "  ping  ", mentionUserIds: [org.admin.userId.toUpperCase()] },
          k,
        ),
        201,
      );
      expect(replay.id).toBe(first.id);

      await expectErrorEnvelope(
        await sendWithMentions(
          target(),
          org.member,
          room.id,
          { body: "ping", mentionUserIds: [org.owner.userId] },
          k,
        ),
        "conflict",
      );
      await expectErrorEnvelope(
        await sendWithMentions(target(), org.member, room.id, { body: "ping" }, k),
        "conflict",
      );
      await expectErrorEnvelope(
        await sendWithMentions(
          target(),
          org.member,
          room.id,
          { body: "ping", mentionUserIds: [org.admin.userId], hasMentionAll: true },
          k,
        ),
        "conflict",
      );

      // Plain send first, then adding mentions on the same key -> 409 conflict.
      const kPlain = `plain-${Bun.randomUUIDv7()}`;
      const plain = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, { body: "plain" }, kPlain),
        201,
      );
      await nextEvent(adminSock, "message.created", room.id, plain.id);
      await expectErrorEnvelope(
        await sendWithMentions(
          target(),
          org.member,
          room.id,
          { body: "plain", mentionUserIds: [org.admin.userId] },
          kPlain,
        ),
        "conflict",
      );

      // Non-member id still participates in the request hash even though it is dropped on store.
      const kNonMember = `nm-${Bun.randomUUIDv7()}`;
      await json<Message>(
        await sendWithMentions(
          target(),
          org.member,
          room.id,
          { body: "nm", mentionUserIds: [Bun.randomUUIDv7()] },
          kNonMember,
        ),
        201,
      );
      await expectErrorEnvelope(
        await sendWithMentions(target(), org.member, room.id, { body: "nm" }, kNonMember),
        "conflict",
      );

      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(adminSock, "message.created", room.id, sentinel.id);
      expect(seen(adminSock, "message.mentioned", room.id, first.id)).toEqual([]);
      expect(seen(adminSock, "message.created", room.id, first.id)).toEqual([]);
    } finally {
      adminSock.close();
    }
  });

  test("M9: send without mention fields replays identically as before", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const k = `base-${Bun.randomUUIDv7()}`;
    const first = await json<Message>(
      await sendWithMentions(target(), org.member, room.id, { body: "plain" }, k),
      201,
    );
    const second = await json<Message>(
      await sendWithMentions(target(), org.member, room.id, { body: "plain" }, k),
      201,
    );
    expect(second).toEqual(first);
    const emptyExplicit = await json<Message>(
      await sendWithMentions(
        target(),
        org.member,
        room.id,
        { body: "plain", mentionUserIds: [], hasMentionAll: false },
        k,
      ),
      201,
    );
    expect(emptyExplicit).toEqual(first);
  });

  test("M10: every message shape in responses and events has exactly MESSAGE_KEYS", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const sock = await connect(target(), org.admin);
    try {
      const root = await json<Message>(
        await sendWithMentions(target(), org.member, room.id, {
          body: "root",
          mentionUserIds: [org.admin.userId],
        }),
        201,
      );
      const createdEv = await nextEvent(sock, "message.created", room.id, root.id);
      expect(Object.keys(createdEv.data.message as Message).sort()).toEqual(MESSAGE_KEYS);
      expectCamelCaseKeys(createdEv.data.message);

      const rep = await replyOk(target(), org.admin, room.id, root.id, "reply");
      expect(Object.keys(rep).sort()).toEqual(MESSAGE_KEYS);
      const rootUpdatedEv = await nextEvent(sock, "message.updated", room.id, root.id);
      expect(Object.keys(rootUpdatedEv.data.message as Message).sort()).toEqual(MESSAGE_KEYS);

      await reactOk(target(), org.admin, room.id, root.id, "👍");
      const pinned = await json<Message>(await pin(target(), org.admin, room.id, root.id), 200);
      expect(Object.keys(pinned).sort()).toEqual(MESSAGE_KEYS);
      const unpinned = await json<Message>(await unpin(target(), org.admin, room.id, root.id), 200);
      expect(Object.keys(unpinned).sort()).toEqual(MESSAGE_KEYS);

      expect(Object.keys(await messageOk(target(), org.admin, room.id, root.id)).sort()).toEqual(MESSAGE_KEYS);
      expect(Object.keys((await json<Page<Message>>(await messagesPage(target(), org.admin, room.id), 200)).data[0]).sort()).toEqual(MESSAGE_KEYS);
      expect(Object.keys((await json<Page<Message>>(await repliesPage(target(), org.admin, room.id, root.id), 200)).data[0]).sort()).toEqual(MESSAGE_KEYS);
      await json(await pin(target(), org.admin, room.id, root.id), 200);
      expect(Object.keys((await json<Page<Message>>(await pinsPage(target(), org.admin, room.id), 200)).data[0]).sort()).toEqual(MESSAGE_KEYS);

      const conv = await getConversation(target(), org.admin, room.id);
      expect(conv.lastMessage?.kind).toBe("text");
      // Also verify GET /messages/{id} status and keys via raw helper.
      expect((await getMessage(target(), org.admin, room.id, rep.id)).status).toBe(200);
    } finally {
      sock.close();
    }
  });

  test("M11: an Idempotency-Key starting with sys. is 400 on Idempotency-Key", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    for (const bad of ["sys.", "sys.reserved", "sys.123"]) {
      const res = await sendWithMentions(target(), org.member, room.id, { body: "hi" }, bad);
      expect(new Set(await fields(res))).toEqual(new Set(["Idempotency-Key"]));
    }
  });
});
