// W2-1 acceptance (PR2): pinned messages and the shared revision (plan behaviours N1-N7). Runs on
// the server and the demo transport; SQL checks are server-only.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, auditActions, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  type Conversation,
  contactRowId,
  createChannel,
  externalPair,
  fields,
  INSTANT,
  type Message,
  deliverSentinel,
  openDm,
  type Page,
  say,
} from "./chat-fixtures.ts";
import {
  messageOk,
  nextEvent,
  pin,
  pinsPage,
  react,
  reactOk,
  replyOk,
  seen,
  unpin,
  walkAll,
} from "./chat-w2-actions.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  test("N1: pin, list and unpin, each idempotent", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const a = await say(target(), org.member, room.id, "a");
    const b = await say(target(), org.member, room.id, "b");

    const pinnedA = await json<Message>(await pin(target(), org.admin, room.id, a.id), 200);
    expect(pinnedA).toMatchObject({ id: a.id, pinnedBy: org.admin.userId, rev: 1 });
    expect(pinnedA.pinnedAt).toMatch(INSTANT);
    expect(await json<Message>(await pin(target(), org.member, room.id, a.id), 200)).toEqual(pinnedA);
    await json<Message>(await pin(target(), org.member, room.id, b.id), 200);

    const list = await json<Page<Message>>(await pinsPage(target(), org.admin, room.id), 200);
    expect(list.data.map((m) => m.id)).toEqual([b.id, a.id]);
    expect(list.nextCursor).toBeNull();

    const unpinned = await json<Message>(await unpin(target(), org.member, room.id, a.id), 200);
    expect(unpinned).toMatchObject({ id: a.id, pinnedAt: null, pinnedBy: null, rev: 2 });
    expect(await json<Message>(await unpin(target(), org.member, room.id, a.id), 200)).toEqual(unpinned);
    expect((await json<Page<Message>>(await pinsPage(target(), org.admin, room.id), 200)).data.map((m) => m.id)).toEqual([b.id]);

    for (let i = 0; i < 5; i++) await json(await pin(target(), org.member, room.id, (await say(target(), org.member, room.id, `p${i}`)).id), 200);
    const pages = await walkAll((q) => pinsPage(target(), org.admin, room.id, q), 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2, 2]);
    const at = pages.flat().map((m) => m.pinnedAt as string);
    expect([...at].sort().reverse()).toEqual(at);
    expect(await fields(await pinsPage(target(), org.admin, room.id, "limit=0"))).toContain("limit");
    // A limit above the maximum is lowered to it (docs/conventions.md, Lists).
    expect((await json<Page<Message>>(await pinsPage(target(), org.admin, room.id, "limit=101"), 200)).data).toHaveLength(6);
    expect(await fields(await pinsPage(target(), org.admin, room.id, "cursor=garbage"))).toContain("cursor");
  });

  test("N2: guests cannot pin, non-members see 404, an inactive ext pair is 403", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.guest.userId]);
    const msg = await say(target(), org.member, room.id, "pin me");
    await expectErrorEnvelope(await pin(target(), org.guest, room.id, msg.id), "permission_denied");
    await json(await pin(target(), org.member, room.id, msg.id), 200);
    await expectErrorEnvelope(await unpin(target(), org.guest, room.id, msg.id), "permission_denied");
    // Guests still read pins.
    expect((await json<Page<Message>>(await pinsPage(target(), org.guest, room.id), 200)).data.map((m) => m.id)).toEqual([msg.id]);
    // Order: an unknown message is 404 before the guest check.
    await expectErrorEnvelope(await pin(target(), org.guest, room.id, Bun.randomUUIDv7()), "not_found");

    const outsider = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await pin(target(), outsider, room.id, msg.id), "not_found");
    await expectErrorEnvelope(await pinsPage(target(), outsider, room.id), "not_found");
    await expectErrorEnvelope(await pin(target(), org.member, room.id, "nope"), "invalid_request");

    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const extMsg = await say(target(), a, ext.id, "across");
    await json(await pin(target(), b, ext.id, extMsg.id), 200);
    const blocked = await api(target(), "POST", `/v1/contacts/external/${await contactRowId(target(), b, a)}/block`, { cookie: b.cookie });
    expect(blocked.status).toBeLessThan(300);
    await expectErrorEnvelope(await unpin(target(), a, ext.id, extMsg.id), "permission_denied");
    await expectErrorEnvelope(await pin(target(), b, ext.id, extMsg.id), "permission_denied");
    expect((await json<Page<Message>>(await pinsPage(target(), a, ext.id), 200)).data).toHaveLength(1);
  });

  test("N3: the 101st pin and a pinned reply are 409", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, []);
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) ids.push((await say(target(), org.member, room.id, `m${i}`)).id);
    for (const id of ids.slice(0, 100)) await json(await pin(target(), org.member, room.id, id), 200);
    await expectErrorEnvelope(await pin(target(), org.member, room.id, ids[100]), "conflict");
    // Re-pinning an already pinned message at the limit is still a 200 no-op.
    await json(await pin(target(), org.member, room.id, ids[0]), 200);
    await json(await unpin(target(), org.member, room.id, ids[0]), 200);
    await json(await pin(target(), org.member, room.id, ids[100]), 200);

    const r = await replyOk(target(), org.member, room.id, ids[1], "a reply");
    await json(await unpin(target(), org.member, room.id, ids[2]), 200);
    await expectErrorEnvelope(await pin(target(), org.member, room.id, r.id), "conflict");
  });

  test("N4: pin and unpin reach every member as message.updated, never a non-member", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);
    const msg = await say(target(), org.member, room.id, "news");
    const guest = await connect(target(), org.guest);
    const outsider = await connect(target(), org.owner);
    try {
      await json(await pin(target(), org.admin, room.id, msg.id), 200);
      const on = await nextEvent(guest, "message.updated", room.id, msg.id);
      expect(on.data.message as Message).toMatchObject({ id: msg.id, pinnedBy: org.admin.userId, rev: 1 });
      await json(await pin(target(), org.admin, room.id, msg.id), 200);
      await json(await unpin(target(), org.member, room.id, msg.id), 200);
      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(guest, "message.created", room.id, sentinel.id);
      // The outsider needs its own sentinel: the guest's frame says nothing about its socket.
      await deliverSentinel(target(), org.owner, outsider);
      // next() removed the rev 1 event read above; only the unpin is left, and the no-op pin added none.
      expect(seen(guest, "message.updated", room.id, msg.id).map((e) => (e.data.message as Message).rev)).toEqual([2]);
      expect(outsider.frames.filter((f) => JSON.stringify(f).includes(room.id))).toEqual([]);
    } finally {
      guest.close();
      outsider.close();
    }
  });

  test("N5: pin and unpin are audited in the caller's org", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "audit");
    await json(await pin(target(), org.admin, room.id, msg.id), 200);
    await json(await pin(target(), org.admin, room.id, msg.id), 200);
    await json(await unpin(target(), org.admin, room.id, msg.id), 200);
    const actions = (await auditActions(target(), org.orgId)).filter((a) => a.startsWith("message."));
    expect(actions).toEqual(["message.pinned", "message.unpinned"]);

    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const extMsg = await say(target(), a, ext.id, "across");
    await json(await pin(target(), b, ext.id, extMsg.id), 200);
    expect((await auditActions(target(), b.orgId)).filter((x) => x === "message.pinned")).toHaveLength(1);
    expect((await auditActions(target(), a.orgId)).filter((x) => x === "message.pinned")).toHaveLength(0);
  });

  test("N6: one rev counts reactions, pins and replies on a message", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const msg = await say(target(), org.member, room.id, "busy");
    const watcher = await connect(target(), org.member);
    try {
      await reactOk(target(), org.admin, room.id, msg.id, "👍");
      await json(await pin(target(), org.admin, room.id, msg.id), 200);
      await replyOk(target(), org.admin, room.id, msg.id, "reply");
      const now = await messageOk(target(), org.member, room.id, msg.id);
      expect(now).toMatchObject({ rev: 3, replyCount: 1, pinnedBy: org.admin.userId });
      expect(now.reactions.map((r) => r.emoji)).toEqual(["👍"]);
      const sentinel = await say(target(), org.member, room.id, "sentinel");
      await nextEvent(watcher, "message.created", room.id, sentinel.id);
      const revs = seen(watcher, "message.updated", room.id, msg.id).map((e) => (e.data.message as Message).rev);
      expect(revs).toEqual([1, 2, 3]);
      // Each snapshot carries every group, so a late event can never hide another group's change.
      const last = seen(watcher, "message.updated", room.id, msg.id).at(-1)?.data.message as Message;
      expect(last).toMatchObject({ replyCount: 1, pinnedBy: org.admin.userId });
      expect(last.reactions.map((r) => r.emoji)).toEqual(["👍"]);
    } finally {
      watcher.close();
    }
  });

  test("N7 (server): concurrent writes on one message finish without a deadlock", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    for (let round = 0; round < 10; round++) {
      const root = await say(target(), org.member, room.id, `root ${round}`);
      const results = await Promise.all([
        replyOk(target(), org.member, room.id, root.id, "reply").then(() => 201),
        react(target(), org.member, room.id, root.id, "🔥").then((r) => r.status),
        pin(target(), org.admin, room.id, root.id).then((r) => r.status),
        replyOk(target(), org.admin, room.id, root.id, "reply 2").then(() => 201),
      ]);
      expect(results).toEqual([201, 200, 200, 201]);
      expect((await messageOk(target(), org.member, room.id, root.id)).rev).toBe(4);
      await json(await unpin(target(), org.admin, room.id, root.id), 200);
    }
  });
});
