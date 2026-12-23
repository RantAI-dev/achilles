// Comments on a slide or an object of a deck: a thread's whole life, the forms of an anchor, the
// routes of the other kind, the trash and retries. Written before the build; do not edit to make
// them pass. Numbers (S) are rows of this file.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  anotherDoc,
  cast,
  type Comment,
  COMMENT_KEYS,
  createThread,
  deleteComment,
  docsPath,
  editComment,
  fieldsOf,
  getComment,
  listComments,
  reply,
  send,
  threadInput,
} from "./doc-comments-fixtures.ts";
import {
  anotherDeck,
  calls,
  createSlideThread,
  deck,
  type Deck,
  expectEach,
  getSlideThread,
  listSlideThreads,
  postSlideThread,
  resolveSlideThread,
  SLIDE_THREAD_KEYS,
  type SlideThread,
  slidesPath,
  slideThreadInput,
} from "./slide-comments-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { json, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(60_000);

interface Seeded extends Deck {
  /** A thread the commenter started on the title of the first slide. */
  thread: SlideThread;
  /** The editor's reply in it. */
  answer: Comment;
}

async function seeded(t: ContractTarget): Promise<Seeded> {
  const d = await deck(t);
  const thread = await createSlideThread(t, d.commenter, d.assetId);
  const answer = await reply(t, d.editor, d.assetId, thread.id, "The number is confirmed", undefined, "slides");
  return { ...d, thread, answer };
}

describeContract("slides.comments", (target) => {
  describe("a thread of a deck", () => {
    test("S1: a thread on an object and one on a slide, listed newest first, with the fields of a Doc thread but no generation", async () => {
      const t = target();
      const d = await deck(t);
      const object = await createSlideThread(t, d.commenter, d.assetId);
      expect(Object.keys(object).sort()).toEqual(SLIDE_THREAD_KEYS);
      expect(Object.keys(object.rootComment).sort()).toEqual(COMMENT_KEYS);
      expect(object).toMatchObject({
        assetId: d.assetId,
        anchor: { pageId: "s1", elementId: "title" },
        quotedText: "Quarterly plan",
        isResolved: false,
        replyCount: 0,
        lastReplyAt: null,
        rootComment: { threadId: object.id, body: "Please check this number", author: { id: d.commenter.userId } },
        access: { canResolve: true, canDelete: true },
      });
      // No object, no quote: both are null in every answer.
      const slide = await postSlideThread(t, d.editor, d.assetId, { anchor: { pageId: "p_2-b" }, body: "This slide is too full" });
      expect(Object.keys(slide).sort()).toEqual(SLIDE_THREAD_KEYS);
      expect(slide).toMatchObject({ anchor: { pageId: "p_2-b", elementId: null }, quotedText: null });
      expect(Object.keys(slide.anchor).sort()).toEqual(["elementId", "pageId"]);

      expect(await getSlideThread(t, d.commenter, d.assetId, object.id)).toEqual(object);
      expect((await getSlideThread(t, d.editor, d.assetId, slide.id)).quotedText).toBeNull();
      const listed = await listSlideThreads(t, d.owner, d.assetId);
      expect(listed.data.map((x) => [x.id, x.quotedText])).toEqual([
        [slide.id, null],
        [object.id, "Quarterly plan"],
      ]);
      expect(listed.nextCursor).toBeNull();
      const first = await listSlideThreads(t, d.owner, d.assetId, "?limit=1");
      expect(first.data.map((x) => x.id)).toEqual([slide.id]);
      const second = await listSlideThreads(t, d.owner, d.assetId, `?limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`);
      expect(second.data.map((x) => x.id)).toEqual([object.id]);
    });

    test("S2: reply, resolve, reopen by a reply, edit and delete, on a thread without a quote too", async () => {
      const t = target();
      const d = await deck(t);
      for (const input of [slideThreadInput(), { anchor: { pageId: "s1" }, body: "No quote here" }]) {
        const thread = await postSlideThread(t, d.commenter, d.assetId, input);
        const quoted = thread.quotedText;
        const answer = await reply(t, d.editor, d.assetId, thread.id, "  Fixed  ", undefined, "slides");
        expect(answer.body).toBe("Fixed");

        const resolved = await resolveSlideThread(t, d.editor, d.assetId, thread.id, true);
        expect(resolved).toMatchObject({ isResolved: true, resolvedBy: { id: d.editor.userId }, replyCount: 1, quotedText: quoted });
        expect((await listSlideThreads(t, d.owner, d.assetId, "?status=resolved")).data.map((x) => x.id)).toContain(thread.id);
        expect((await listSlideThreads(t, d.owner, d.assetId)).data.map((x) => x.id)).not.toContain(thread.id);
        const reopened = await resolveSlideThread(t, d.commenter, d.assetId, thread.id, false);
        expect(reopened).toMatchObject({ isResolved: false, resolvedAt: null, resolvedBy: null });

        await resolveSlideThread(t, d.commenter, d.assetId, thread.id, true);
        await reply(t, d.commenter, d.assetId, thread.id, "One more", undefined, "slides");
        expect((await getSlideThread(t, d.owner, d.assetId, thread.id)).isResolved).toBe(false);

        const edited = await json<Comment>(await editComment(t, d.editor, d.assetId, answer.id, { body: "Fixed now" }, "slides"), 200);
        expect(edited).toMatchObject({ body: "Fixed now" });
        expect(edited.editedAt).not.toBeNull();
        expect(await json<Comment>(await getComment(t, d.owner, d.assetId, answer.id, "slides"), 200)).toMatchObject({ threadId: thread.id });
        expect((await deleteComment(t, d.editor, d.assetId, answer.id, "slides")).status).toBe(204);
        const left = await listComments(t, d.owner, d.assetId, thread.id, "", "slides");
        expect(left.data.map((c) => c.body)).toEqual([thread.rootComment.body, "One more"]);
        expect((await deleteComment(t, d.commenter, d.assetId, thread.rootComment.id, "slides")).status).toBe(204);
        await expectErrorEnvelope(await send(t, d.owner, "GET", slidesPath(d.assetId, `/comment-threads/${thread.id}`)), "not_found");
      }
    });

    test("S3: a deleted comment and a deleted thread leave audit rows of the same names with ids only", async () => {
      const t = target();
      const s = await seeded(t);
      expect((await deleteComment(t, s.owner, s.assetId, s.answer.id, "slides")).status).toBe(204);
      expect((await deleteComment(t, s.owner, s.assetId, s.thread.rootComment.id, "slides")).status).toBe(204);
      const rows = (await t.fixtures.auditRows(s.owner.orgId)).filter((row) => row.action.startsWith("docs."));
      expect(rows.map((row) => [row.action, row.objectType, row.objectId])).toEqual([
        ["docs.comment_deleted", "doc_comment", s.answer.id],
        ["docs.comment_thread_deleted", "doc_comment_thread", s.thread.id],
      ]);
    });
  });

  describe("the anchor", () => {
    test("S4: an id of 1 to 16 characters of [A-Za-z0-9_-] is taken without opening the deck; any other is 400 on its field", async () => {
      const t = target();
      const d = await deck(t);
      // Nothing of the deck has these ids: the server judges the form only.
      for (const anchor of [{ pageId: "a" }, { pageId: "Ab0_-xyz12345678" }, { pageId: "gone", elementId: "never-made" }]) {
        const thread = await postSlideThread(t, d.commenter, d.assetId, slideThreadInput({ anchor }));
        expect(thread.anchor).toEqual({ pageId: anchor.pageId, elementId: anchor.elementId ?? null });
      }
      const nulled = await postSlideThread(t, d.commenter, d.assetId, slideThreadInput({ anchor: { pageId: "s1", elementId: null } }));
      expect(nulled.anchor).toEqual({ pageId: "s1", elementId: null });

      const bad = ["", "a".repeat(17), "with space", "a:b", "a/b", "é", "s1\u0000", "s1\n", "../s1", "a".repeat(2000)];
      const refused = async (anchor: unknown, fields: string[]) => {
        const res = await send(t, d.commenter, "POST", slidesPath(d.assetId, "/comment-threads"), { anchor, body: "x" });
        const envelope = await expectErrorEnvelope(res, "invalid_request");
        expect([JSON.stringify(anchor), fieldsOf(envelope)]).toEqual([JSON.stringify(anchor), fields]);
      };
      for (const id of bad) {
        await refused({ pageId: id }, ["/anchor/pageId"]);
        await refused({ pageId: "s1", elementId: id }, ["/anchor/elementId"]);
      }
      await refused({ pageId: "", elementId: " " }, ["/anchor/pageId", "/anchor/elementId"]);
      expect((await listSlideThreads(t, d.owner, d.assetId, "?status=all")).data.length).toBe(4);
    });

    test("S5: another shape of the anchor, and a field of a Doc thread, are 400 before access", async () => {
      const t = target();
      const d = await deck(t);
      const outsider = await person(t, "member", d.owner.orgId);
      const body = "x";
      const shapes: unknown[] = [
        { body },
        { anchor: null, body },
        { anchor: "s1", body },
        { anchor: {}, body },
        { anchor: { elementId: "title" }, body },
        { anchor: { pageId: 1 }, body },
        { anchor: { pageId: ["s1"] }, body },
        { anchor: { pageId: "s1", elementId: 2 }, body },
        { anchor: { pageId: "s1", cell: "r1:c1" }, body },
        { anchor: { pageId: "s1", kind: "slide" }, body },
        { anchor: { kind: "cell", sheetId: "s1", cell: "r1:c1" }, body },
        { anchor: threadInput().anchor, body },
        { ...slideThreadInput(), generation: 1 },
        { ...slideThreadInput(), quotedText: 1 },
        { anchor: { pageId: "s1" } },
      ];
      for (const who of [outsider, d.viewer, d.owner]) {
        for (const shape of shapes) {
          const res = await send(t, who, "POST", slidesPath(d.assetId, "/comment-threads"), shape);
          expect([JSON.stringify(shape), res.status]).toEqual([JSON.stringify(shape), 400]);
          await expectErrorEnvelope(res, "invalid_request");
        }
      }
      expect((await listSlideThreads(t, d.owner, d.assetId, "?status=all")).data).toEqual([]);
    });

    test("S6: quotedText is optional, and 1 to 500 characters without control characters when given", async () => {
      const t = target();
      const d = await deck(t);
      const longest = "𝄞".repeat(500);
      for (const quotedText of ["a", " two\n\tlines ", longest]) {
        expect((await createSlideThread(t, d.commenter, d.assetId, { quotedText })).quotedText).toBe(quotedText);
      }
      const none = await postSlideThread(t, d.commenter, d.assetId, { anchor: { pageId: "s1" }, quotedText: null, body: "x" });
      expect(none.quotedText).toBeNull();
      for (const quotedText of ["", "a".repeat(501), "a\u0007b", "a\r\n"]) {
        const res = await send(t, d.commenter, "POST", slidesPath(d.assetId, "/comment-threads"), slideThreadInput({ quotedText }));
        expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/quotedText"]);
      }
    });

    test("S7: the values are judged after access", async () => {
      const t = target();
      const d = await deck(t);
      const outsider = await person(t, "member", d.owner.orgId);
      const bad = slideThreadInput({ anchor: { pageId: "no spaces" } });
      const path = slidesPath(d.assetId, "/comment-threads");
      await expectErrorEnvelope(await send(t, outsider, "POST", path, bad), "not_found");
      await expectErrorEnvelope(await send(t, d.viewer, "POST", path, bad), "permission_denied");
    });
  });

  describe("routes", () => {
    test("S8: a Doc id under the slides routes and a deck id under the docs routes are 404, and nothing is written", async () => {
      const t = target();
      const s = await seeded(t);
      const c = await cast(t);
      const docThread = await createThread(t, c.commenter, c.assetId);
      const doc = c.assetId;

      // The Doc's own thread and comment, asked through the deck's routes.
      const asSlides = calls((rest) => slidesPath(doc, rest), docThread.id, docThread.rootComment.id, slideThreadInput());
      await expectEach(t, c.owner, [...asSlides.reads, ...asSlides.writes], "not_found");
      const asDocs = calls((rest) => docsPath(s.assetId, rest), s.thread.id, s.thread.rootComment.id, threadInput());
      await expectEach(t, s.owner, [...asDocs.reads, ...asDocs.writes], "not_found");
      await expectErrorEnvelope(
        await send(t, s.owner, "POST", docsPath(s.assetId, "/mentions"), { userIds: [s.viewer.userId] }),
        "not_found",
      );

      expect((await listSlideThreads(t, s.owner, s.assetId, "?status=all")).data.map((x) => [x.id, x.replyCount])).toEqual([[s.thread.id, 1]]);
      expect((await send(t, c.owner, "GET", docsPath(doc, "/comment-threads?status=all"))).status).toBe(200);
      expect((await listComments(t, c.owner, doc, docThread.id)).data.map((x) => x.body)).toEqual([docThread.rootComment.body]);
    });

    test("S9: a deck has no POST /mentions and no document scope", async () => {
      const t = target();
      const d = await deck(t);
      for (const who of [d.owner, d.commenter]) {
        await expectErrorEnvelope(await send(t, who, "POST", slidesPath(d.assetId, "/mentions"), { userIds: [d.viewer.userId] }), "not_found");
        for (const scope of ["document", "all"]) {
          const res = await send(t, who, "GET", slidesPath(d.assetId, `/mention-candidates?scope=${scope}`));
          expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["scope"]);
        }
        for (const query of ["", "?scope=comments"]) {
          expect((await send(t, who, "GET", slidesPath(d.assetId, `/mention-candidates${query}`))).status).toBe(200);
        }
      }
    });

    test("S10: a thread or comment of another deck or of a Doc is 404", async () => {
      const t = target();
      const s = await seeded(t);
      const other = await anotherDeck(t, s.owner);
      const doc = await anotherDoc(t, s.owner);
      const docThread = await createThread(t, s.owner, doc);
      for (const [asset, threadId, commentId] of [
        [other, s.thread.id, s.answer.id],
        [s.assetId, docThread.id, docThread.rootComment.id],
      ]) {
        const all = calls((rest) => slidesPath(asset, rest), threadId, commentId, slideThreadInput());
        const named = [...all.reads, ...all.writes].filter((c) => c.path.includes(threadId) || c.path.includes(commentId));
        expect(named.length).toBe(7);
        await expectEach(t, s.owner, named, "not_found");
      }
      expect((await listSlideThreads(t, s.owner, other, "?status=all")).data).toEqual([]);
    });

    test("S11: a trashed deck is 404 on a read and 409 asset_trashed on a write", async () => {
      const t = target();
      const s = await seeded(t);
      const all = calls((rest) => slidesPath(s.assetId, rest), s.thread.id, s.answer.id, slideThreadInput());
      await trashAsset(t, s.assetId);
      for (const who of [s.viewer, s.commenter, s.owner]) {
        await expectEach(t, who, all.reads, "not_found");
        await expectEach(t, who, all.writes, "asset_trashed");
      }
    });
  });

  describe("retries", () => {
    test("S12: a repeated key answers the same resource and writes nothing; another anchor or quote under it is 409", async () => {
      const t = target();
      const s = await seeded(t);
      const path = slidesPath(s.assetId, "/comment-threads");
      const key = Bun.randomUUIDv7();
      const input = slideThreadInput({ body: "Once" });
      const first = await postSlideThread(t, s.commenter, s.assetId, input, key);
      await resolveSlideThread(t, s.commenter, s.assetId, first.id, true);
      const again = await postSlideThread(t, s.commenter, s.assetId, input, key);
      expect([again.id, again.isResolved]).toEqual([first.id, true]);

      for (const other of [
        { ...input, anchor: { pageId: "s2", elementId: "title" } },
        { ...input, anchor: { pageId: "s1", elementId: "body" } },
        { ...input, anchor: { pageId: "s1" } },
        { ...input, quotedText: "Another quote" },
        { anchor: input.anchor, body: input.body },
        { ...input, body: "Twice" },
      ]) {
        await expectErrorEnvelope(await send(t, s.commenter, "POST", path, other, key), "conflict");
      }
      // The scope is the one a Doc's thread uses, and the request names the document: one key of one
      // person cannot make a thread on a Doc and then one on a deck.
      const doc = await anotherDoc(t, s.owner);
      const shared = Bun.randomUUIDv7();
      expect((await send(t, s.owner, "POST", docsPath(doc, "/comment-threads"), threadInput(), shared)).status).toBe(201);
      await expectErrorEnvelope(await send(t, s.owner, "POST", path, slideThreadInput(), shared), "conflict");

      const threads = await listSlideThreads(t, s.owner, s.assetId, "?status=all");
      expect(threads.data.map((x) => x.id)).toEqual([first.id, s.thread.id]);

      const replyKey = Bun.randomUUIDv7();
      const replies = slidesPath(s.assetId, `/comment-threads/${s.thread.id}/comments`);
      const one = await json<Comment>(await send(t, s.editor, "POST", replies, { body: "Done" }, replyKey), 201);
      const two = await json<Comment>(await send(t, s.editor, "POST", replies, { body: "Done" }, replyKey), 201);
      expect(two.id).toBe(one.id);
      await expectErrorEnvelope(await send(t, s.editor, "POST", replies, { body: "Not done" }, replyKey), "conflict");
      expect((await getSlideThread(t, s.owner, s.assetId, s.thread.id)).replyCount).toBe(2);
      const badKey = await send(t, s.editor, "POST", replies, { body: "x" }, "sys.key");
      await expectErrorEnvelope(badKey, "invalid_request");
    });
  });
});
