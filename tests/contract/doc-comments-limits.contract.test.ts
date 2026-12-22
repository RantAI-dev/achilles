// Docs comments at their edges: the numbers inside an anchor, the request body size and cursors used
// on another list. Both doors must answer alike.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  anchorFor,
  createThread,
  docsPath,
  fieldsOf,
  granted,
  listThreads,
  reply,
  send,
  threadInput,
} from "./doc-comments-fixtures.ts";
import { ownedDoc } from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { json, type Person } from "./org-fixtures.ts";

setDefaultTimeout(90_000);

async function doc(t: ContractTarget): Promise<{ owner: Person; assetId: string }> {
  const { owner, asset } = await ownedDoc(t);
  return { owner, assetId: asset.id };
}

const bytes = (...parts: number[]): string => Buffer.from(parts).toString("base64");
const times = (byte: number, count: number): number[] => new Array<number>(count).fill(byte);

/** Tag 0, then client, clock and assoc as the bytes given. */
const anchor = (client: number[], clock: number[], assoc: number[]): string => bytes(0, ...client, ...clock, ...assoc);

const ACCEPTED: [string, string][] = [
  ["the smallest position", anchor([1], [0], [0])],
  ["client 2^53 - 1 in 8 bytes", anchor([...times(0xff, 7), 0x0f], [0], [0])],
  ["a client padded to 8 bytes", anchor([0x81, ...times(0x80, 6), 0], [0], [0])],
  ["clock 2^32 - 1", anchor([1], [...times(0xff, 4), 0x0f], [0])],
  ["a clock padded to 5 bytes", anchor([1], [...times(0x80, 4), 0], [0])],
  ["assoc -1", anchor([1], [0], [0x41])],
  ["assoc -0", anchor([1], [0], [0x40])],
  ["assoc 127", anchor([1], [0], [0xbf, 0x01])],
  ["assoc -128", anchor([1], [0], [0xc0, 0x02])],
];

const REFUSED: [string, string][] = [
  ["an assoc of ten bytes ending in zero", "AAEAgICAgICAgICAgAA="],
  ["a negative assoc of ten bytes", "AAEAwICAgICAgICAAg=="],
  ["a tag that wraps to zero", "gICAgBABAAA="],
  ["an assoc that wraps to zero", "AAEAgICAgICAgICABA=="],
  ["a tag in two bytes", bytes(0x80, 0, 1, 0, 0)],
  ["client 2^53", anchor([...times(0x80, 7), 0x10], [0], [0])],
  ["a client in 9 bytes", anchor([0x81, ...times(0x80, 7), 0], [0], [0])],
  ["clock 2^32", anchor([1], [...times(0x80, 4), 0x10], [0])],
  ["a clock with wrapped bits", anchor([1], [...times(0xff, 4), 0x7f], [0])],
  ["a clock in 6 bytes", anchor([1], [...times(0x80, 5), 0], [0])],
  ["assoc 128", anchor([1], [0], [0x80, 0x02])],
  ["assoc -129", anchor([1], [0], [0xc1, 0x02])],
  ["an assoc in three bytes", anchor([1], [0], [0x80, 0x80, 0])],
  ["a cut assoc", anchor([1], [0], [0x80])],
  ["a byte after the assoc", anchor([1], [0], [0, 0])],
];

describeContract("docs-comments", (target) => {
  describe("anchor numbers", () => {
    test("L1: every number of an anchor is bounded, the same way on both ends", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const path = docsPath(assetId, "/comment-threads");
      const valid = anchorFor();
      const seen: string[] = [];
      const wanted: string[] = [];
      for (const [status, table] of [
        [201, ACCEPTED],
        [400, REFUSED],
      ] as const) {
        for (const [name, value] of table) {
          for (const side of ["start", "end"] as const) {
            const res = await send(t, owner, "POST", path, threadInput({ anchor: { ...valid, [side]: value } }));
            const body = (await res.json()) as { error?: { errors?: { field: string }[] } };
            const fields = body.error ? fieldsOf({ error: body.error }) : [];
            seen.push(`${name} ${side}: ${res.status} ${fields.join(",")}`);
            wanted.push(`${name} ${side}: ${status} ${status === 400 ? `/anchor/${side}` : ""}`);
          }
        }
      }
      expect(seen).toEqual(wanted);
    });
  });

  describe("body size", () => {
    test("L2: the largest valid thread, reply and edit fit the body limit", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const mentionUserIds: string[] = [];
      for (let i = 0; i < 20; i++) mentionUserIds.push(await granted(t, owner, assetId, "commenter"));
      const body = "😀".repeat(4000);
      const input = threadInput({ body, quotedText: "😀".repeat(500), mentionUserIds });
      expect(Buffer.byteLength(JSON.stringify(input))).toBeGreaterThan(16 * 1024);

      const thread = await createThread(t, owner, assetId, input);
      expect(thread.rootComment.mentions).toHaveLength(20);
      await reply(t, owner, assetId, thread.id, body, mentionUserIds);
      const path = docsPath(assetId, `/comments/${thread.rootComment.id}`);
      const edited = await send(t, owner, "PATCH", path, { body, mentionUserIds });
      await json(edited, 200);
    });

    test("L3: a body over 32 KiB is 413 on every write, and one just under it is read", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const thread = await createThread(t, owner, assetId);
      const big = "a".repeat(32 * 1024);
      const writes: [string, string, unknown][] = [
        ["POST", "/comment-threads", threadInput({ body: big })],
        ["POST", `/comment-threads/${thread.id}/comments`, { body: big }],
        ["PATCH", `/comment-threads/${thread.id}`, { isResolved: true, padding: big }],
        ["PATCH", `/comments/${thread.rootComment.id}`, { body: big }],
        ["POST", "/mentions", { userIds: [big] }],
      ];
      for (const [method, rest, body] of writes) {
        const res = await send(t, owner, method, docsPath(assetId, rest), body);
        expect(`${method} ${rest}: ${res.status}`).toBe(`${method} ${rest}: 413`);
        await expectErrorEnvelope(res, "payload_too_large");
      }

      const under = threadInput({ body: "a".repeat(30 * 1024) });
      const res = await send(t, owner, "POST", docsPath(assetId, "/comment-threads"), under);
      const envelope = await expectErrorEnvelope(res, "invalid_request");
      expect(fieldsOf(envelope)).toEqual(["/body"]);
    });
  });

  describe("cursors", () => {
    test("L4: a cursor works only on the thread and status that gave it", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const first = await createThread(t, owner, assetId);
      const second = await createThread(t, owner, assetId);
      for (const thread of [first, second]) await reply(t, owner, assetId, thread.id);

      const threads = await listThreads(t, owner, assetId, "?status=all&limit=1");
      const threadCursor = encodeURIComponent(threads.nextCursor ?? "");
      expect(threadCursor).not.toBe("");
      const commentPath = (id: string) => docsPath(assetId, `/comment-threads/${id}/comments`);
      const comments = await json<{ nextCursor: string }>(
        await send(t, owner, "GET", `${commentPath(first.id)}?limit=1`),
        200,
      );
      const commentCursor = encodeURIComponent(comments.nextCursor);

      for (const path of [
        docsPath(assetId, `/comment-threads?status=open&cursor=${threadCursor}`),
        docsPath(assetId, `/comment-threads?status=resolved&cursor=${threadCursor}`),
        docsPath(assetId, `/comment-threads?cursor=${threadCursor}`),
        `${commentPath(second.id)}?cursor=${commentCursor}`,
      ]) {
        const envelope = await expectErrorEnvelope(await send(t, owner, "GET", path), "invalid_request");
        expect(fieldsOf(envelope)).toEqual(["cursor"]);
      }
      expect((await send(t, owner, "GET", `${commentPath(first.id)}?cursor=${commentCursor}`)).status).toBe(200);
    });
  });
});
