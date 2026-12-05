// W1-7 acceptance: sending (idempotency, contiguous seq), history paging and catch-up by seq, read
// cursors, ext_dm send rules and attachments. Numbers in test names are the plan's endpoints (E8-E11)
// and decisions (D5, D6, D8). Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  contactRowId,
  type Conversation,
  createChannel,
  externalPair,
  fields,
  getConversation,
  INSTANT,
  key,
  markRead,
  MESSAGE_KEYS,
  type Message,
  messagesPage,
  openDm,
  type Page,
  pendingBlob,
  readyBlob,
  rows,
  say,
  send,
  walk,
} from "./chat-fixtures.ts";

setDefaultTimeout(60_000);

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const seqs = (pages: Message[][]) => pages.flat().map((m) => m.seq);

describeContract("chat", (target) => {
  async function room() {
    const org = await orgWithRoles(target());
    const channel = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);
    return { org, channel };
  }

  async function sendMany(who: Parameters<typeof say>[1], id: string, n: number): Promise<void> {
    for (let i = 1; i <= n; i++) await say(target(), who, id, `message ${i}`);
  }

  test("E8: a send answers 201 with the Message shape, trimmed body and the next seq", async () => {
    const { org, channel } = await room();
    const first = await json<Message>(await send(target(), org.member, channel.id, { body: "  hello\n\tworld  " }), 201);
    expect(Object.keys(first).sort()).toEqual(MESSAGE_KEYS);
    expectCamelCaseKeys(first);
    expect(first).toMatchObject({ conversationId: channel.id, seq: 1, senderId: org.member.userId, body: "hello\n\tworld", attachments: [] });
    expect(first.createdAt).toMatch(INSTANT);
    const second = await say(target(), org.admin, channel.id, "next");
    expect(second.seq).toBe(2);
    const mine = await getConversation(target(), org.admin, channel.id);
    expect(mine).toMatchObject({ lastSeq: 2, lastReadSeq: 2, unreadCount: 0 });
    expect(mine.lastMessageAt).toMatch(INSTANT);
    expect(await getConversation(target(), org.owner, channel.id)).toMatchObject({ lastSeq: 2, lastReadSeq: 0, unreadCount: 2 });
    expect(await getConversation(target(), org.member, channel.id)).toMatchObject({ lastReadSeq: 1, unreadCount: 1 });
  });

  test("E8: body and Idempotency-Key are validated", async () => {
    const { org, channel } = await room();
    const post = (body: unknown, k: string | null = key()) => send(target(), org.member, channel.id, body, k);
    expect(await fields(await post({ body: "hi" }, null))).toContain("Idempotency-Key");
    expect(await fields(await post({ body: "hi" }, "x".repeat(129)))).toContain("Idempotency-Key");
    expect(await fields(await post({ body: "hi" }, "bad key!"))).toContain("Idempotency-Key");
    expect(await fields(await post({ body: "   " }))).toContain("/body");
    expect(await fields(await post({ body: "a".repeat(4001) }))).toContain("/body");
    expect(await fields(await post({ body: "bell\u0007" }))).toContain("/body");
    await expectErrorEnvelope(await post({ body: "hi", kind: "card" }), "invalid_request");
    expect((await json<Message>(await post({ body: "a".repeat(4000) }, "x".repeat(128)), 201)).seq).toBe(1);
    // Nothing above consumed a seq.
    expect((await say(target(), org.member, channel.id, "after")).seq).toBe(2);
  });

  test("D5: a repeated key with the same request returns the original message and writes nothing", async () => {
    const { org, channel } = await room();
    const k = key();
    const first = await json<Message>(await send(target(), org.member, channel.id, { body: "once" }, k), 201);
    const again = await json<Message>(await send(target(), org.member, channel.id, { body: "  once " }, k), 201);
    expect(again).toEqual(first);
    await expectErrorEnvelope(await send(target(), org.member, channel.id, { body: "different" }, k), "conflict");
    const theirs = await json<Message>(await send(target(), org.admin, channel.id, { body: "once" }, k), 201);
    expect(theirs.id).not.toBe(first.id);
    expect(theirs.seq).toBe(2);
    expect((await getConversation(target(), org.owner, channel.id)).lastSeq).toBe(2);
  });

  test("D5, D6: concurrent sends with one key make one message", async () => {
    const { org, channel } = await room();
    const k = key();
    const answers = await Promise.all(range(1, 10).map(() => send(target(), org.member, channel.id, { body: "race" }, k)));
    const ids = new Set<string>();
    for (const res of answers) ids.add((await json<Message>(res, 201)).id);
    expect(ids.size).toBe(1);
    expect((await getConversation(target(), org.member, channel.id)).lastSeq).toBe(1);
  });

  test("D6: concurrent sends from several members get contiguous seq 1..N with no gap or repeat", async () => {
    const { org, channel } = await room();
    const senders = [org.member, org.admin, org.owner];
    const answers = await Promise.all(range(1, 30).map((i) => say(target(), senders[i % 3], channel.id, `n${i}`)));
    expect(answers.map((m) => m.seq).sort((a, b) => a - b)).toEqual(range(1, 30));
    // The stored rows are PostgreSQL; on the demo the API page below checks the same seqs (W1-9).
    if (target().name === "server") {
      const stored = await rows<{ seq: string }>("SELECT seq::text AS seq FROM messages WHERE conversation_id = $1 ORDER BY messages.seq", channel.id);
      expect(stored.map((r) => Number(r.seq))).toEqual(range(1, 30));
    }
    const listed = await json<{ data: { seq: number }[] }>(await messagesPage(target(), org.member, channel.id, "limit=100"), 200);
    expect(listed.data.map((m) => m.seq)).toEqual(range(1, 30));
  });

  test("E9: afterSeq walks forward in ascending pages until nextCursor is null", async () => {
    const { org, channel } = await room();
    await sendMany(org.member, channel.id, 25);
    const pages = await walk(target(), org.admin, channel.id, "afterSeq=0", 10);
    expect(pages.map((p) => p.length)).toEqual([10, 10, 5]);
    expect(seqs(pages)).toEqual(range(1, 25));
    for (const m of pages.flat()) expect(Object.keys(m).sort()).toEqual(MESSAGE_KEYS);
    expect(seqs(await walk(target(), org.admin, channel.id, "afterSeq=20", 10))).toEqual(range(21, 25));
    const end = await json<Page<Message>>(await messagesPage(target(), org.admin, channel.id, "afterSeq=25"), 200);
    expect(end).toEqual({ data: [], nextCursor: null });
  });

  test("E9: beforeSeq and the default read backwards; every page is ascending", async () => {
    const { org, channel } = await room();
    await sendMany(org.member, channel.id, 25);
    const back = await walk(target(), org.admin, channel.id, "beforeSeq=11", 5);
    expect(back.map((p) => p.map((m) => m.seq))).toEqual([range(6, 10), range(1, 5)]);
    const latest = await walk(target(), org.admin, channel.id, "", 10);
    expect(latest.map((p) => p.map((m) => m.seq))).toEqual([range(16, 25), range(6, 15), range(1, 5)]);
    const all = await json<Page<Message>>(await messagesPage(target(), org.admin, channel.id), 200);
    expect(all.data.map((m) => m.seq)).toEqual(range(1, 25));
    expect(all.nextCursor).toBeNull();
  });

  test("E9: catch-up while messages keep arriving loses nothing", async () => {
    const { org, channel } = await room();
    // The writer's end is the only stop condition. A round budget here used to end the reader first,
    // and a stop flag then cut the writer short under load, so the test could lose messages it never
    // wrote. The reader keeps catching up until the writer has finished or failed, then reads the tail.
    let writerDone = false;
    const writer = (async () => {
      try {
        for (let i = 0; i < 40; i++) await say(target(), org.member, channel.id, `live ${i}`);
      } finally {
        writerDone = true;
      }
    })();
    const seen: number[] = [];
    let loaded = 0;
    while (!writerDone) {
      const pages = await walk(target(), org.admin, channel.id, `afterSeq=${loaded}`, 7);
      for (const m of pages.flat()) seen.push(m.seq);
      loaded = seen.length ? seen[seen.length - 1] : loaded;
    }
    await writer;
    for (const m of (await walk(target(), org.admin, channel.id, `afterSeq=${loaded}`, 7)).flat()) seen.push(m.seq);
    expect(seen).toEqual(range(1, 40));
  });

  test("E9: query parameters are validated", async () => {
    const { org, channel } = await room();
    await sendMany(org.member, channel.id, 3);
    const other = await createChannel(target(), org.member, []);
    await sendMany(org.member, other.id, 3);
    const bad = async (query: string) => expectErrorEnvelope(await messagesPage(target(), org.member, channel.id, query), "invalid_request");
    await bad("afterSeq=1&beforeSeq=3");
    await bad("afterSeq=-1");
    await bad("afterSeq=1.5");
    await bad("beforeSeq=abc");
    await bad("limit=0");
    const page = await json<Page<Message>>(await messagesPage(target(), org.member, other.id, "afterSeq=0&limit=1"), 200);
    const foreign = encodeURIComponent(page.nextCursor ?? "");
    expect(await fields(await messagesPage(target(), org.member, channel.id, `cursor=${foreign}`))).toContain("cursor");
    expect(await fields(await messagesPage(target(), org.member, channel.id, "cursor=garbage"))).toContain("cursor");
    await bad(`afterSeq=0&cursor=${foreign}`);
    const capped = await json<Page<Message>>(await messagesPage(target(), org.member, channel.id, "limit=1000"), 200);
    expect(capped.data.length).toBe(3);
  });

  test("E10: the read cursor only moves forward and is clamped to lastSeq", async () => {
    const { org, channel } = await room();
    await sendMany(org.member, channel.id, 5);
    const read = await json<Record<string, unknown>>(await markRead(target(), org.owner, channel.id, 3), 200);
    expect(read).toEqual({ conversationId: channel.id, lastReadSeq: 3, unreadCount: 2 });
    expect(await json(await markRead(target(), org.owner, channel.id, 1), 200)).toEqual({ conversationId: channel.id, lastReadSeq: 3, unreadCount: 2 });
    expect(await json(await markRead(target(), org.owner, channel.id, 99), 200)).toEqual({ conversationId: channel.id, lastReadSeq: 5, unreadCount: 0 });
    for (const value of [-1, 1.5, "3", null]) expect(await fields(await markRead(target(), org.owner, channel.id, value))).toContain("/lastReadSeq");
    const missing = await api(target(), "PUT", `/v1/conversations/${channel.id}/read`, { cookie: org.owner.cookie, body: {} });
    expect(await fields(missing)).toContain("/lastReadSeq");
    const stranger = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await markRead(target(), stranger, channel.id, 1), "not_found");
  });

  test("E8, E9: a non-member can neither send nor read", async () => {
    const { org, channel } = await room();
    await sendMany(org.member, channel.id, 1);
    const stranger = await person(target(), "member", org.orgId);
    const outsider = await person(target(), "owner");
    for (const who of [stranger, outsider]) {
      await expectErrorEnvelope(await send(target(), who, channel.id, { body: "hi" }), "not_found");
      await expectErrorEnvelope(await messagesPage(target(), who, channel.id), "not_found");
    }
  });

  test("E8: an ext_dm stops accepting sends once the contact is blocked or removed; history stays readable", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    expect((await say(target(), a, ext.id, "hi")).seq).toBe(1);
    expect((await say(target(), b, ext.id, "hello")).seq).toBe(2);
    const blocked = await api(target(), "POST", `/v1/contacts/external/${await contactRowId(target(), b, a)}/block`, { cookie: b.cookie });
    expect(blocked.status).toBeLessThan(300);
    await expectErrorEnvelope(await send(target(), a, ext.id, { body: "still there?" }), "permission_denied");
    await expectErrorEnvelope(await send(target(), b, ext.id, { body: "no" }), "permission_denied");
    expect(seqs(await walk(target(), a, ext.id, "afterSeq=0", 10))).toEqual([1, 2]);

    const [c, d] = await externalPair(target());
    const other = await json<Conversation>(await openDm(target(), c, "ext_dm", d.userId), 201);
    const removed = await api(target(), "DELETE", `/v1/contacts/external/${await contactRowId(target(), c, d)}`, { cookie: c.cookie });
    expect(removed.status).toBeLessThan(300);
    await expectErrorEnvelope(await send(target(), d, other.id, { body: "gone" }), "permission_denied");
    await expectErrorEnvelope(await openDm(target(), d, "ext_dm", c.userId), "not_found");
  });

  test("D8, E8: attachments are ready blobs of the sender's org, kept in request order", async () => {
    const { org, channel } = await room();
    const one = await readyBlob(target(), org.member, "one.txt");
    const two = await readyBlob(target(), org.member, "two.txt");
    const msg = await json<Message>(await send(target(), org.member, channel.id, { body: "", attachmentIds: [two.id, one.id] }), 201);
    expect(msg.body).toBe("");
    expect(msg.attachments).toEqual([
      { blobId: two.id, filename: "two.txt", contentType: "text/plain", sizeBytes: two.sizeBytes },
      { blobId: one.id, filename: "one.txt", contentType: "text/plain", sizeBytes: one.sizeBytes },
    ]);
    const history = await json<Page<Message>>(await messagesPage(target(), org.owner, channel.id), 200);
    expect(history.data[0].attachments).toEqual(msg.attachments);

    const post = (attachmentIds: unknown) => send(target(), org.member, channel.id, { body: "x", attachmentIds });
    expect(await fields(await post(range(0, 10).map(() => one.id)))).toContain("/attachmentIds");
    expect(await fields(await post([one.id, one.id]))).toContain("/attachmentIds/1");
    expect(await fields(await post([await pendingBlob(target(), org.member)]))).toContain("/attachmentIds/0");
    const foreign = await readyBlob(target(), await person(target(), "member"));
    expect(await fields(await post([one.id, foreign.id]))).toContain("/attachmentIds/1");
    expect(await fields(await post([Bun.randomUUIDv7()]))).toContain("/attachmentIds/0");
    // The owner made no grant on the member's blob, so the owner cannot attach it.
    expect(await fields(await send(target(), org.owner, channel.id, { body: "x", attachmentIds: [one.id] }))).toContain("/attachmentIds/0");

    const k = key();
    await json(await send(target(), org.member, channel.id, { body: "files", attachmentIds: [one.id] }, k), 201);
    await expectErrorEnvelope(await send(target(), org.member, channel.id, { body: "files", attachmentIds: [two.id] }, k), "conflict");
  });

  test("E11: members download attachments through the conversation; everyone else gets 404", async () => {
    const { org, channel } = await room();
    const blob = await readyBlob(target(), org.member);
    await json(await send(target(), org.member, channel.id, { body: "see file", attachmentIds: [blob.id] }), 201);
    const download = (who: { cookie: string }, conversationId: string, blobId: string) =>
      api(target(), "GET", `/v1/conversations/${conversationId}/attachments/${blobId}/download`, { cookie: who.cookie });
    const res = await download(org.owner, channel.id, blob.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control") ?? "").toContain("no-store");
    const body = (await res.json()) as { blob: { id: string }; download: { method: string; url: string; expiresAt: string } };
    expect(Object.keys(body).sort()).toEqual(["blob", "download"]);
    expect(body.blob.id).toBe(blob.id);
    expect(body.download.method).toBe("GET");
    const fetched = await target().external(body.download.url);
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(blob.bytes);

    const stranger = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await download(stranger, channel.id, blob.id), "not_found");
    const elsewhere = await createChannel(target(), org.member, [org.owner.userId]);
    await expectErrorEnvelope(await download(org.owner, elsewhere.id, blob.id), "not_found");
    const loose = await readyBlob(target(), org.member);
    await expectErrorEnvelope(await download(org.owner, channel.id, loose.id), "not_found");
    expect(await fields(await download(org.owner, channel.id, "nope"))).toContain("blobId");
  });

  test("E11, D8: an ext_dm peer in another org downloads the attachment", async () => {
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    const blob = await readyBlob(target(), a);
    await json(await send(target(), a, ext.id, { body: "contract draft", attachmentIds: [blob.id] }), 201);
    const res = await api(target(), "GET", `/v1/conversations/${ext.id}/attachments/${blob.id}/download`, { cookie: b.cookie });
    expect(res.status).toBe(200);
    expect(await target().fixtures.auditActions(b.orgId)).toContain("blob.download_issued");
    // The actor column has no fixture method; the demo store's audit log has no SQL to read (W1-9).
    if (target().name === "server") {
      const audit = await rows<{ actor_id: string }>(
        "SELECT actor_id::text FROM audit_logs WHERE org_id = $1 AND action = 'blob.download_issued' AND object_id = $2",
        b.orgId,
        blob.id,
      );
      expect(audit.map((r) => r.actor_id)).toEqual([b.userId]);
    }
  });
});
