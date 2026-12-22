// Docs comments: the thread shape, anchors from real Yjs, the body, quote and mention limits, and paging.
// Written before the build; do not edit to make them pass. Numbers (V) are rows of this file.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import {
  anchorFor,
  base64,
  COMMENT_KEYS,
  type Comment,
  createThread,
  docsPath,
  editComment,
  fieldsOf,
  getThread,
  granted,
  listComments,
  listThreads,
  notifyMentions,
  position,
  reply,
  send,
  setResolved,
  textDoc,
  THREAD_KEYS,
  type Thread,
  threadInput,
  unbase64,
} from "./doc-comments-fixtures.ts";
import { ownedDoc } from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { json, type Person } from "./org-fixtures.ts";

setDefaultTimeout(90_000);

async function doc(t: ContractTarget): Promise<{ owner: Person; assetId: string }> {
  const { owner, asset } = await ownedDoc(t);
  return { owner, assetId: asset.id };
}

/** Expects 400 invalid_request naming exactly `fields`. */
async function expectFields(res: Response, ...fields: string[]): Promise<void> {
  const envelope = await expectErrorEnvelope(res, "invalid_request");
  expect(fieldsOf(envelope).sort()).toEqual([...fields].sort());
}

describeContract("docs-comments", (target) => {
  describe("shape and anchors", () => {
    test("V1: a new thread has exactly its fields, the anchor bytes as sent and the quote verbatim", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const input = threadInput({ anchor: anchorFor(), generation: 7, quotedText: "  launch\tplan\nis " });
      const res = await send(t, owner, "POST", docsPath(assetId, "/comment-threads"), input);
      const thread = await json<Thread>(res, 201);

      expect(Object.keys(thread).sort()).toEqual(THREAD_KEYS);
      expect(Object.keys(thread.rootComment).sort()).toEqual(COMMENT_KEYS);
      expect(thread).toMatchObject({
        assetId,
        anchor: input.anchor,
        generation: 7,
        quotedText: input.quotedText,
        isResolved: false,
        resolvedAt: null,
        resolvedBy: null,
        replyCount: 0,
        lastReplyAt: null,
      });
      expect(thread.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(thread.rootComment).toMatchObject({
        threadId: thread.id,
        author: { id: owner.userId, displayName: "Contract User" },
        body: input.body,
        mentions: [],
        editedAt: null,
      });
      expect(await getThread(t, owner, assetId, thread.id)).toEqual(thread);
    });

    test("V2: anchors on items the server has never received are accepted, deep in a long document too", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const { run } = textDoc("x".repeat(5000), 4_294_967_295);
      const anchor = { start: base64(position(run, 4000, 0)), end: base64(position(run, 5000, -1)) };
      expect(unbase64(anchor.start).length).toBeLessThanOrEqual(128);
      const thread = await createThread(t, owner, assetId, { anchor, quotedText: "xxx" });
      expect(thread.anchor).toEqual(anchor);
    });

    test("V3: a malformed anchor is 400 on the end that holds it, and nothing is stored", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const { doc: ydoc, run } = textDoc("The launch plan is ready");
      const good = position(run, 4, 0);
      const trailing = Uint8Array.of(...good, 0);
      const tooLong = new Uint8Array(129);
      tooLong.set(good);
      // Names only a type: no item id, so the range could never detach.
      const paragraphEnd = position(run, run.length, 0);
      const paragraphStart = position(run, 0, -1);
      const documentEnd = Y.encodeRelativePosition(
        Y.createRelativePositionFromTypeIndex(ydoc.getXmlFragment("default"), 1, 0),
      );
      for (const bytes of [paragraphEnd, paragraphStart, documentEnd]) {
        expect(Y.decodeRelativePosition(bytes).item).toBeNull();
      }

      const bad: [string, string][] = [
        ["empty", ""],
        ["not base64", "!!! not base64 !!!"],
        ["only the tag", base64(good.slice(0, 1))],
        ["cut inside the client id", base64(good.slice(0, 3))],
        ["a trailing byte", base64(trailing)],
        ["an unknown tag", base64(Uint8Array.of(3, 0, 0))],
        ["over 128 bytes", base64(tooLong)],
        ["the end of a paragraph", base64(paragraphEnd)],
        ["the start of a paragraph", base64(paragraphStart)],
        ["the end of the document", base64(documentEnd)],
      ];
      const path = docsPath(assetId, "/comment-threads");
      const valid = anchorFor();
      for (const [name, value] of bad) {
        for (const side of ["start", "end"] as const) {
          const anchor = { ...valid, [side]: value };
          const res = await send(t, owner, "POST", path, threadInput({ anchor }));
          expect(`${name} ${side}: ${res.status}`).toBe(`${name} ${side}: 400`);
          await expectFields(res, `/anchor/${side}`);
        }
      }
      await expectFields(
        await send(t, owner, "POST", path, threadInput({ anchor: { start: "", end: base64(trailing) } })),
        "/anchor/start",
        "/anchor/end",
      );
      expect((await listThreads(t, owner, assetId, "?status=all")).data).toEqual([]);
    });
  });

  describe("limits", () => {
    test("V4: a body is 1 to 4000 characters after trim, with newline and tab the only control characters", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const thread = await createThread(t, owner, assetId);
      const posts: [string, string, (body: string) => Promise<Response>][] = [
        ["thread", "201", (body) => send(t, owner, "POST", docsPath(assetId, "/comment-threads"), threadInput({ body }))],
        ["reply", "201", (body) => send(t, owner, "POST", docsPath(assetId, `/comment-threads/${thread.id}/comments`), { body })],
        ["edit", "200", (body) => editComment(t, owner, assetId, thread.rootComment.id, { body })],
      ];
      for (const [name, ok, post] of posts) {
        for (const body of ["a".repeat(4001), "", "   \n\t ", "a\u0000b", "a\u0007b", "a\rb"]) {
          const res = await post(body);
          expect(`${name} ${JSON.stringify(body.slice(0, 8))}: ${res.status}`).toBe(`${name} ${JSON.stringify(body.slice(0, 8))}: 400`);
          await expectFields(res, "/body");
        }
        for (const body of ["a", "a".repeat(4000), "😀".repeat(4000), "line\n\ttab", `  ${"b".repeat(4000)}\n `]) {
          const res = await post(body);
          const text = await res.text();
          expect(`${name}: ${res.status}`).toBe(`${name}: ${ok}`);
          const answer = JSON.parse(text) as Comment & { rootComment?: Comment };
          expect((answer.rootComment ?? answer).body).toBe(body.trim());
        }
      }
    });

    test("V5: a quote is 1 to 500 code points, stored as sent, and a generation is at least 1", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const path = docsPath(assetId, "/comment-threads");
      for (const quotedText of ["", "q".repeat(501), "😀".repeat(501), "a\u0000b", "a\rb", "a\u007fb"]) {
        await expectFields(await send(t, owner, "POST", path, threadInput({ quotedText })), "/quotedText");
      }
      for (const quotedText of ["q", "q".repeat(500), "😀".repeat(500), " padded\n\tquote ", "a\uFFFCb"]) {
        expect((await createThread(t, owner, assetId, { quotedText })).quotedText).toBe(quotedText);
      }
      await expectFields(await send(t, owner, "POST", path, threadInput({ generation: 0 })), "/generation");
      await expectErrorEnvelope(await send(t, owner, "POST", path, threadInput({ generation: -1 })), "invalid_request");
    });

    test("V6: a comment names at most 20 people after dedupe, and POST /mentions 1 to 20", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const ids: string[] = [];
      for (let i = 0; i < 21; i++) ids.push(await granted(t, owner, assetId, "commenter"));
      const twenty = ids.slice(0, 20);
      const path = docsPath(assetId, "/comment-threads");

      await expectFields(await send(t, owner, "POST", path, threadInput({ mentionUserIds: ids })), "/mentionUserIds");
      const thread = await createThread(t, owner, assetId, { mentionUserIds: [...twenty, ...twenty] });
      expect(thread.rootComment.mentions.map((m) => m.id).sort()).toEqual([...twenty].sort());

      const replies = docsPath(assetId, `/comment-threads/${thread.id}/comments`);
      await expectFields(await send(t, owner, "POST", replies, { body: "x", mentionUserIds: ids }), "/mentionUserIds");
      await expectFields(await editComment(t, owner, assetId, thread.rootComment.id, { body: "x", mentionUserIds: ids }), "/mentionUserIds");

      await expectFields(await notifyMentions(t, owner, assetId, ids), "/userIds");
      await expectFields(await notifyMentions(t, owner, assetId, []), "/userIds");
      expect((await notifyMentions(t, owner, assetId, [...twenty, twenty[0]])).status).toBe(204);
    });
  });

  describe("paging", () => {
    test("V7: threads are newest first, 50 by default and 100 at most, filtered by status", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const made: string[] = [];
      for (let i = 0; i < 101; i++) made.push((await createThread(t, owner, assetId, { body: `Point ${i}` })).id);
      const newestFirst = [...made].reverse();

      const first = await listThreads(t, owner, assetId);
      expect(first.data.map((x) => x.id)).toEqual(newestFirst.slice(0, 50));
      expect(first.nextCursor).not.toBeNull();
      for (const query of ["?limit=100", "?limit=1000"]) {
        expect((await listThreads(t, owner, assetId, query)).data.map((x) => x.id)).toEqual(newestFirst.slice(0, 100));
      }

      const walked: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 10; page++) {
        const query: string = cursor === null ? "?limit=40" : `?limit=40&cursor=${encodeURIComponent(cursor)}`;
        const body = await listThreads(t, owner, assetId, query);
        walked.push(...body.data.map((x) => x.id));
        cursor = body.nextCursor;
        if (cursor === null) break;
      }
      expect(walked).toEqual(newestFirst);

      for (const id of [made[0], made[100]]) expect((await setResolved(t, owner, assetId, id, true)).status).toBe(200);
      const open = await listThreads(t, owner, assetId, "?limit=100");
      expect(open.data.map((x) => x.id)).toEqual(newestFirst.slice(1, 100));
      expect(open.nextCursor).toBeNull();
      expect((await listThreads(t, owner, assetId, "?status=open&limit=100")).data.length).toBe(99);
      expect((await listThreads(t, owner, assetId, "?status=resolved")).data.map((x) => x.id)).toEqual([made[100], made[0]]);
      expect((await listThreads(t, owner, assetId, "?status=all&limit=100")).data.map((x) => x.id)).toEqual(newestFirst.slice(0, 100));

      for (const query of ["?limit=-1", "?status=closed", "?cursor=not-a-cursor"]) {
        await expectErrorEnvelope(await send(t, owner, "GET", docsPath(assetId, `/comment-threads${query}`)), "invalid_request");
      }
    });

    test("V8: comments are oldest first with the root, page by page", async () => {
      const t = target();
      const { owner, assetId } = await doc(t);
      const thread = await createThread(t, owner, assetId);
      const made = [thread.rootComment.id];
      for (let i = 0; i < 5; i++) made.push((await reply(t, owner, assetId, thread.id, `Reply ${i}`)).id);

      const all = await listComments(t, owner, assetId, thread.id);
      expect(all.data.map((c) => c.id)).toEqual(made);
      expect(all.nextCursor).toBeNull();
      expect(Object.keys(all.data[1]).sort()).toEqual(COMMENT_KEYS);

      const walked: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 6; page++) {
        const query: string = cursor === null ? "?limit=2" : `?limit=2&cursor=${encodeURIComponent(cursor)}`;
        const body = await listComments(t, owner, assetId, thread.id, query);
        expect(body.data.length).toBeLessThanOrEqual(2);
        walked.push(...body.data.map((c) => c.id));
        cursor = body.nextCursor;
        if (cursor === null) break;
      }
      expect(walked).toEqual(made);
      const path = docsPath(assetId, `/comment-threads/${thread.id}/comments`);
      for (const query of ["?limit=-1", "?cursor=not-a-cursor"]) {
        await expectErrorEnvelope(await send(t, owner, "GET", `${path}${query}`), "invalid_request");
      }
    });
  });
});
