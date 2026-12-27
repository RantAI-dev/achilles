// Comments on a deck: who may read, write, resolve and delete, guests, a role lost between two
// calls, mentions, their notifications and the live frame. Written before the build; do not edit to
// make them pass. Numbers (A) are rows of this file.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  candidates,
  cast,
  type Comment,
  createThread,
  deleteComment,
  docsPath,
  editComment,
  fieldsOf,
  joinedAs,
  listComments,
  reply,
  send,
  threadInput,
} from "./doc-comments-fixtures.ts";
import {
  calls,
  createSlideThread,
  deck,
  type Deck,
  expectEach,
  getSlideThread,
  listSlideThreads,
  postSlideThread,
  resolveSlideThread,
  type SlideThread,
  slidesPath,
  slideThreadInput,
} from "./slide-comments-fixtures.ts";
import {
  ASSETS,
  createAsset,
  deleteGrant,
  type DocSocket,
  fromUtf8,
  grantWithId,
  join,
  setGrantRole,
  TAG,
} from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { type Notification, settle, waitForNotifications } from "./notify-fixtures.ts";
import { api, deactivateInDb, json, type Person, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(90_000);

/** Master, layouts and the title slide `s1`: what a client sends first on an empty deck. */
const SEED_FILE = new URL("../../crates/achilles-slides/tests/fixtures/slide-seed.v1.bin", import.meta.url);

/** The `0x07` COMMENTS server frame. */
const COMMENTS = 0x07;

interface Seeded extends Deck {
  /** A thread without a quote, which the commenter started on a slide. */
  thread: SlideThread;
  /** The editor's reply in it. */
  answer: Comment;
}

async function seeded(t: ContractTarget): Promise<Seeded> {
  const d = await deck(t);
  const thread = await postSlideThread(t, d.commenter, d.assetId, { anchor: { pageId: "s1" }, body: "Please check this number" });
  const answer = await reply(t, d.editor, d.assetId, thread.id, "The number is confirmed", undefined, "slides");
  return { ...d, thread, answer };
}

const deckCalls = (s: Seeded) => calls((rest) => slidesPath(s.assetId, rest), s.thread.id, s.answer.id, slideThreadInput());

/** The thread and its two comments are as seeded: a refused call changed nothing. */
async function expectUntouched(t: ContractTarget, s: Seeded): Promise<void> {
  const listed = await listSlideThreads(t, s.owner, s.assetId, "?status=all");
  expect(listed.data.map((x) => [x.id, x.isResolved, x.replyCount])).toEqual([[s.thread.id, false, 1]]);
  const comments = await listComments(t, s.owner, s.assetId, s.thread.id, "", "slides");
  expect(comments.data.map((c) => c.body)).toEqual(["Please check this number", "The number is confirmed"]);
}

const docsRows = (list: Notification[]) => list.filter((n) => n.source === "docs");

async function docsNotifications(t: ContractTarget, who: Person, count: number): Promise<Notification[]> {
  return docsRows(await waitForNotifications(t, who, (list) => docsRows(list).length >= count));
}

describeContract("slides.comments", (target) => {
  describe("access", () => {
    test("A1: without view access every route is 404 and without a session 401: no grant, another organization, a guest without a grant", async () => {
      const t = target();
      const s = await seeded(t);
      const { reads, writes } = deckCalls(s);
      const all = [...reads, ...writes];
      const outsider = await person(t, "member", s.owner.orgId);
      const stranger = await person(t, "owner");
      const guest = await person(t, "guest", s.owner.orgId);
      // A share link gives no document role.
      const opener = await person(t, "member", s.owner.orgId);
      const link = await json<{ token: string }>(
        await api(t, "POST", `${ASSETS}/${s.assetId}/share-links`, { cookie: s.owner.cookie, body: { role: "editor" } }),
        201,
      );
      await json(await api(t, "POST", "/v1/workspace/share-links/open", { cookie: opener.cookie, body: { token: link.token } }), 200);

      for (const who of [outsider, stranger, guest, opener]) await expectEach(t, who, all, "not_found");
      await expectEach(t, undefined, all, "unauthenticated");
      await expectUntouched(t, s);
    });

    test("A2: a viewer gets 403 on every route, a guest viewer too", async () => {
      const t = target();
      const s = await seeded(t);
      const { reads, writes } = deckCalls(s);
      const guest = await joinedAs(t, s.owner, s.assetId, "viewer", "guest");
      for (const who of [s.viewer, guest]) await expectEach(t, who, [...reads, ...writes], "permission_denied");
      await expectUntouched(t, s);
    });

    test("A3: a commenter, a guest with the role too, writes, and edits, resolves and deletes only their own", async () => {
      const t = target();
      const s = await seeded(t);
      const guest = await joinedAs(t, s.owner, s.assetId, "commenter", "guest");
      const root = s.thread.rootComment.id;
      for (const who of [await joinedAs(t, s.owner, s.assetId, "commenter"), guest]) {
        for (const call of deckCalls(s).reads) {
          expect(`${call.name}: ${(await send(t, who, call.method, call.path)).status}`).toBe(`${call.name}: 200`);
        }
        const at = (rest: string) => slidesPath(s.assetId, rest);
        await expectEach(t, who, [
          { name: "edit another's comment", method: "PATCH", path: at(`/comments/${root}`), body: { body: "x" } },
          { name: "delete another's reply", method: "DELETE", path: at(`/comments/${s.answer.id}`) },
          { name: "delete another's thread", method: "DELETE", path: at(`/comments/${root}`) },
          { name: "resolve another's thread", method: "PATCH", path: at(`/comment-threads/${s.thread.id}`), body: { isResolved: true } },
        ], "permission_denied");

        const thread = await createSlideThread(t, who, s.assetId);
        expect(thread.access).toEqual({ canResolve: true, canDelete: true });
        const mine = await reply(t, who, s.assetId, thread.id, "Mine", undefined, "slides");
        expect((await editComment(t, who, s.assetId, mine.id, { body: "Still mine" }, "slides")).status).toBe(200);
        await resolveSlideThread(t, who, s.assetId, thread.id, true);
        await resolveSlideThread(t, who, s.assetId, thread.id, false);
        expect((await deleteComment(t, who, s.assetId, mine.id, "slides")).status).toBe(204);
        expect((await deleteComment(t, who, s.assetId, thread.rootComment.id, "slides")).status).toBe(204);
      }
      await expectUntouched(t, s);
    });

    test("A4: an editor and the owner edit only their own comment, and resolve and delete any", async () => {
      const t = target();
      const d = await deck(t);
      for (const who of [d.editor, d.owner]) {
        const thread = await createSlideThread(t, d.commenter, d.assetId);
        const theirs = await reply(t, d.commenter, d.assetId, thread.id, "Theirs", undefined, "slides");
        expect((await getSlideThread(t, who, d.assetId, thread.id)).access).toEqual({ canResolve: true, canDelete: true });
        for (const id of [thread.rootComment.id, theirs.id]) {
          await expectErrorEnvelope(await editComment(t, who, d.assetId, id, { body: "x" }, "slides"), "permission_denied");
        }
        await resolveSlideThread(t, who, d.assetId, thread.id, true);
        await resolveSlideThread(t, who, d.assetId, thread.id, false);
        expect((await deleteComment(t, who, d.assetId, theirs.id, "slides")).status).toBe(204);
        expect((await deleteComment(t, who, d.assetId, thread.rootComment.id, "slides")).status).toBe(204);
      }
    });

    test("A5: a role lost between two calls holds on the next one", async () => {
      const t = target();
      const s = await seeded(t);
      const who = await person(t, "member", s.owner.orgId);
      const grantId = await grantWithId(t, s.owner, s.assetId, who, "commenter");
      const thread = await createSlideThread(t, who, s.assetId);
      const { reads, writes } = calls((rest) => slidesPath(s.assetId, rest), thread.id, thread.rootComment.id, slideThreadInput());

      await setGrantRole(t, s.owner, s.assetId, grantId, "viewer");
      await expectEach(t, who, [...reads, ...writes], "permission_denied");
      await deleteGrant(t, s.owner, s.assetId, grantId);
      await expectEach(t, who, [...reads, ...writes], "not_found");

      const after = await getSlideThread(t, s.owner, s.assetId, thread.id);
      expect([after.replyCount, after.isResolved, after.rootComment.body]).toEqual([0, false, "Please check this number"]);
    });

    test("A6: the role before the thread, the thread before ownership, ownership before the values", async () => {
      const t = target();
      const s = await seeded(t);
      const at = (rest: string) => slidesPath(s.assetId, rest);
      const missing = Bun.randomUUIDv7();
      const blank = { body: " " };
      const lost = [
        { name: "missing thread", method: "POST", path: at(`/comment-threads/${missing}/comments`), body: blank },
        { name: "missing comment", method: "PATCH", path: at(`/comments/${missing}`), body: blank },
      ];
      await expectEach(t, s.viewer, lost, "permission_denied");
      await expectEach(t, s.commenter, lost, "not_found");
      await expectErrorEnvelope(await send(t, s.commenter, "PATCH", at(`/comments/${s.answer.id}`), blank), "permission_denied");
      await expectErrorEnvelope(await send(t, s.commenter, "PATCH", at(`/comments/${s.thread.rootComment.id}`), blank), "invalid_request");
      await expectUntouched(t, s);
    });
  });

  describe("access, asked from outside", () => {
    test("A11: without view access a trashed deck is 404 on every route, never asset_trashed", async () => {
      const t = target();
      const s = await seeded(t);
      const { reads, writes } = deckCalls(s);
      const outsider = await person(t, "member", s.owner.orgId);
      const stranger = await person(t, "owner");
      const guest = await person(t, "guest", s.owner.orgId);
      await trashAsset(t, s.assetId);
      for (const who of [outsider, stranger, guest]) await expectEach(t, who, [...reads, ...writes], "not_found");
    });

    test("A12: a viewer of a Doc under the slides routes, and a viewer of a deck under the docs routes, get 404 and not 403", async () => {
      const t = target();
      const s = await seeded(t);
      const c = await cast(t);
      const docThread = await createThread(t, c.commenter, c.assetId);

      const asSlides = calls((rest) => slidesPath(c.assetId, rest), docThread.id, docThread.rootComment.id, slideThreadInput());
      await expectEach(t, c.viewer, [...asSlides.writes, ...asSlides.reads], "not_found");
      const asDocs = calls((rest) => docsPath(s.assetId, rest), s.thread.id, s.thread.rootComment.id, threadInput());
      await expectEach(t, s.viewer, [...asDocs.writes, ...asDocs.reads], "not_found");
      await expectUntouched(t, s);
    });

    test("A13: a key replayed by who may no longer comment is refused as a first call is, and answers no resource", async () => {
      const t = target();
      const s = await seeded(t);
      const who = await person(t, "member", s.owner.orgId);
      const grantId = await grantWithId(t, s.owner, s.assetId, who, "commenter");
      const replayed = [
        { name: "create thread", path: slidesPath(s.assetId, "/comment-threads"), body: slideThreadInput(), key: Bun.randomUUIDv7() },
        { name: "reply", path: slidesPath(s.assetId, `/comment-threads/${s.thread.id}/comments`), body: { body: "Done" }, key: Bun.randomUUIDv7() },
      ];
      for (const call of replayed) expect((await send(t, who, "POST", call.path, call.body, call.key)).status).toBe(201);

      const again = async (code: "permission_denied" | "not_found") => {
        for (const call of replayed) await expectErrorEnvelope(await send(t, who, "POST", call.path, call.body, call.key), code);
      };
      await setGrantRole(t, s.owner, s.assetId, grantId, "viewer");
      await again("permission_denied");
      await deleteGrant(t, s.owner, s.assetId, grantId);
      await again("not_found");
    });
  });

  describe("who else asks", () => {
    test("A15: the id of a Sheet and an id of no asset are 404 on every route", async () => {
      const t = target();
      const s = await seeded(t);
      const sheet = await createAsset(t, s.owner, "sheet", "Budget");
      for (const asset of [sheet.id, Bun.randomUUIDv7()]) {
        const { reads, writes } = calls((rest) => slidesPath(asset, rest), s.thread.id, s.answer.id, slideThreadInput());
        await expectEach(t, s.owner, [...reads, ...writes], "not_found");
      }
      await expectUntouched(t, s);
    });

    test("A16: a guest with an editor grant acts as an editor: their own comment to edit, any thread to resolve and delete", async () => {
      const t = target();
      const s = await seeded(t);
      const guest = await joinedAs(t, s.owner, s.assetId, "editor", "guest");
      for (const call of deckCalls(s).reads) {
        expect(`${call.name}: ${(await send(t, guest, call.method, call.path)).status}`).toBe(`${call.name}: 200`);
      }
      const thread = await createSlideThread(t, s.commenter, s.assetId);
      expect((await getSlideThread(t, guest, s.assetId, thread.id)).access).toEqual({ canResolve: true, canDelete: true });
      await expectErrorEnvelope(
        await editComment(t, guest, s.assetId, thread.rootComment.id, { body: "x" }, "slides"),
        "permission_denied",
      );
      const mine = await reply(t, guest, s.assetId, thread.id, "Mine", undefined, "slides");
      expect((await editComment(t, guest, s.assetId, mine.id, { body: "Still mine" }, "slides")).status).toBe(200);
      await resolveSlideThread(t, guest, s.assetId, thread.id, true);
      expect((await deleteComment(t, guest, s.assetId, thread.rootComment.id, "slides")).status).toBe(204);
      await expectUntouched(t, s);
    });

    test("A17: who opened a share link and also holds a grant is judged by the grant", async () => {
      const t = target();
      const s = await seeded(t);
      const who = await person(t, "member", s.owner.orgId);
      const link = await json<{ token: string }>(
        await api(t, "POST", `${ASSETS}/${s.assetId}/share-links`, { cookie: s.owner.cookie, body: { role: "editor" } }),
        201,
      );
      await json(await api(t, "POST", "/v1/workspace/share-links/open", { cookie: who.cookie, body: { token: link.token } }), 200);
      const grantId = await grantWithId(t, s.owner, s.assetId, who, "viewer");
      const { reads, writes } = deckCalls(s);
      await expectEach(t, who, [...reads, ...writes], "permission_denied");

      await setGrantRole(t, s.owner, s.assetId, grantId, "commenter");
      for (const call of reads) {
        expect(`${call.name}: ${(await send(t, who, call.method, call.path)).status}`).toBe(`${call.name}: 200`);
      }
      // The link says editor; the grant does not.
      const at = (rest: string) => slidesPath(s.assetId, rest);
      await expectEach(t, who, [
        { name: "delete another's thread", method: "DELETE", path: at(`/comments/${s.thread.rootComment.id}`) },
        { name: "resolve another's thread", method: "PATCH", path: at(`/comment-threads/${s.thread.id}`), body: { isResolved: true } },
      ], "permission_denied");
      await expectUntouched(t, s);
    });

    test("A18: a commenter and an editor of a Doc under the slides routes, and of a deck under the docs routes, get 404", async () => {
      const t = target();
      const s = await seeded(t);
      const c = await cast(t);
      const docThread = await createThread(t, c.commenter, c.assetId);

      const asSlides = calls((rest) => slidesPath(c.assetId, rest), docThread.id, docThread.rootComment.id, slideThreadInput());
      for (const who of [c.commenter, c.editor]) await expectEach(t, who, [...asSlides.reads, ...asSlides.writes], "not_found");
      const asDocs = calls((rest) => docsPath(s.assetId, rest), s.thread.id, s.thread.rootComment.id, threadInput());
      for (const who of [s.commenter, s.editor]) await expectEach(t, who, [...asDocs.reads, ...asDocs.writes], "not_found");
      await expectUntouched(t, s);
    });

    test("A19: on a trashed deck an editor and a guest with a grant read 404 and write 409", async () => {
      const t = target();
      const s = await seeded(t);
      const guest = await joinedAs(t, s.owner, s.assetId, "commenter", "guest");
      const { reads, writes } = deckCalls(s);
      await trashAsset(t, s.assetId);
      for (const who of [s.editor, guest]) {
        await expectEach(t, who, reads, "not_found");
        await expectEach(t, who, writes, "asset_trashed");
      }
    });
  });

  describe("mentions", () => {
    test("A7: a mention of someone without access to the deck is refused as on a Doc, and notifies nobody", async () => {
      const t = target();
      const s = await seeded(t);
      const nobody = await person(t, "member", s.owner.orgId);
      const stranger = await person(t, "owner");
      const gone = await joinedAs(t, s.owner, s.assetId, "commenter");
      await deactivateInDb(t, s.owner.orgId, gone.userId);

      /** The error of a 400 on `/mentionUserIds`, without the request id. */
      const refusal = async (res: Response) => {
        const envelope = await expectErrorEnvelope(res, "invalid_request");
        expect(fieldsOf(envelope)).toEqual(["/mentionUserIds"]);
        return { ...envelope.error, requestId: "" };
      };
      const c = await cast(t);
      const onADoc = await refusal(
        await send(t, c.commenter, "POST", docsPath(c.assetId, "/comment-threads"), threadInput({ mentionUserIds: [Bun.randomUUIDv7()] })),
      );

      const threads = slidesPath(s.assetId, "/comment-threads");
      const replies = slidesPath(s.assetId, `/comment-threads/${s.thread.id}/comments`);
      for (const id of [Bun.randomUUIDv7(), stranger.userId, nobody.userId, s.viewer.userId, gone.userId]) {
        // One bad id beside a good one refuses the whole request.
        for (const mentionUserIds of [[id], [s.owner.userId, id]]) {
          expect(await refusal(await send(t, s.commenter, "POST", threads, slideThreadInput({ mentionUserIds })))).toEqual(onADoc);
          expect(await refusal(await send(t, s.commenter, "POST", replies, { body: "x", mentionUserIds }))).toEqual(onADoc);
          const edit = await editComment(t, s.commenter, s.assetId, s.thread.rootComment.id, { body: "x", mentionUserIds }, "slides");
          expect(await refusal(edit)).toEqual(onADoc);
        }
      }
      await expectUntouched(t, s);

      // A mention that is taken bounds the wait for anything the refused ones wrote.
      await createSlideThread(t, s.commenter, s.assetId, { mentionUserIds: [s.editor.userId] });
      await docsNotifications(t, s.editor, 1);
      await settle(t);
      for (const who of [nobody, s.viewer, s.owner, stranger]) {
        expect(docsRows(await waitForNotifications(t, who, () => true))).toEqual([]);
      }
    });

    test("A8: the candidates are the people who may comment on the deck; a guest sees only its owner and who wrote there", async () => {
      const t = target();
      const s = await seeded(t);
      const guest = await joinedAs(t, s.owner, s.assetId, "commenter", "guest");
      const ids = async (who: Person) => (await candidates(t, who, s.assetId, "", "slides")).data.map((p) => p.id).sort();

      expect(await ids(s.commenter)).toEqual([s.owner.userId, s.editor.userId, guest.userId].sort());
      expect(await ids(guest)).toEqual([s.owner.userId, s.commenter.userId, s.editor.userId].sort());
      const silent = await joinedAs(t, s.owner, s.assetId, "commenter");
      expect(await ids(guest)).not.toContain(silent.userId);
      const res = await send(t, guest, "POST", slidesPath(s.assetId, "/comment-threads"), slideThreadInput({ mentionUserIds: [silent.userId] }));
      expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/mentionUserIds"]);
    });

    test("A9: a mention and an answer in a thread without a quote make the Docs rows, pointed at the comment in the deck", async () => {
      const t = target();
      const d = await deck(t);
      const thread = await postSlideThread(t, d.commenter, d.assetId, {
        anchor: { pageId: "s1" },
        body: "Can you confirm the number?",
        mentionUserIds: [d.editor.userId, d.commenter.userId],
      });
      const answer = await reply(t, d.editor, d.assetId, thread.id, "Confirmed", undefined, "slides");

      const [mention] = await docsNotifications(t, d.editor, 1);
      expect(mention).toMatchObject({
        kind: "docs_comment_mention",
        actorId: d.commenter.userId,
        target: { type: "doc_comment", id: thread.rootComment.id, parentId: d.assetId },
        preview: "Can you confirm the number?",
        isRestricted: false,
      });
      const [replied] = await docsNotifications(t, d.commenter, 1);
      expect(replied).toMatchObject({
        kind: "docs_comment_reply",
        actorId: d.editor.userId,
        target: { type: "doc_comment", id: answer.id, parentId: d.assetId },
        preview: "Confirmed",
        isRestricted: false,
      });
      await settle(t);
      expect(docsRows(await waitForNotifications(t, d.viewer, () => true))).toEqual([]);

      await trashAsset(t, d.assetId);
      const after = await waitForNotifications(t, d.commenter, () => true);
      expect(after.find((n) => n.id === replied.id)).toMatchObject({ isRestricted: true, preview: null, target: null });
    });
  });

  describe("live frame", () => {
    test("A10: frame 0x07 reaches the commenter and the editor on the deck's socket with no text, and never a viewer", async () => {
      const t = target();
      const d = await deck(t);
      const editor = await join(t, d.editor, d.assetId);
      const commenter = await join(t, d.commenter, d.assetId);
      const viewer = await join(t, d.viewer, d.assetId);
      const members: DocSocket[] = [editor.socket, commenter.socket];

      const expectHint = async (threadId: string, ...changes: string[]) => {
        for (const socket of members) {
          const hint = JSON.parse(fromUtf8((await socket.next(COMMENTS)).body)) as Record<string, string>;
          expect(Object.keys(hint).sort()).toEqual(["change", "threadId"]);
          expect(hint.threadId).toBe(threadId);
          expect(changes).toContain(hint.change);
        }
      };

      const thread = await createSlideThread(t, d.commenter, d.assetId);
      await expectHint(thread.id, "created");
      const answer = await reply(t, d.editor, d.assetId, thread.id, "Agreed", undefined, "slides");
      await expectHint(thread.id, "updated");
      await resolveSlideThread(t, d.editor, d.assetId, thread.id, true);
      await expectHint(thread.id, "updated");
      expect((await editComment(t, d.editor, d.assetId, answer.id, { body: "Edited" }, "slides")).status).toBe(200);
      await expectHint(thread.id, "updated");
      expect((await deleteComment(t, d.editor, d.assetId, answer.id, "slides")).status).toBe(204);
      await expectHint(thread.id, "updated");
      expect((await deleteComment(t, d.commenter, d.assetId, thread.rootComment.id, "slides")).status).toBe(204);
      await expectHint(thread.id, "deleted");

      // A later edit of the deck, its first content, reaches the viewer after every hint would have.
      editor.socket.update(editor.generation, new Uint8Array(await Bun.file(SEED_FILE).arrayBuffer()));
      await viewer.socket.next(TAG.UPDATE);
      expect(viewer.socket.history.filter((frame) => frame.tag === COMMENTS)).toEqual([]);
      for (const joined of [editor, commenter, viewer]) joined.socket.close();
    });

    test("A14: a commenter lowered to viewer while joined gets no 0x07 frame once the room has checked again", async () => {
      const t = target();
      const d = await deck(t);
      const who = await person(t, "member", d.owner.orgId);
      const grantId = await grantWithId(t, d.owner, d.assetId, who, "commenter");
      const second = await person(t, "member", d.owner.orgId);
      const secondGrantId = await grantWithId(t, d.owner, d.assetId, second, "editor");
      const editor = await join(t, d.editor, d.assetId);
      const lowered = await join(t, who, d.assetId);
      const sentinel = await join(t, second, d.assetId);
      await createSlideThread(t, d.commenter, d.assetId);
      for (const socket of [lowered.socket, editor.socket]) await socket.next(COMMENTS);

      // No frame tells a member who stays joined that the room has checked again. An editor lowered
      // after them is closed by a later check, so the close says the first change is applied too.
      await setGrantRole(t, d.owner, d.assetId, grantId, "viewer");
      await setGrantRole(t, d.owner, d.assetId, secondGrantId, "viewer");
      await sentinel.socket.expectClose(4403, 5000);

      await createSlideThread(t, d.commenter, d.assetId);
      await editor.socket.next(COMMENTS);
      editor.socket.update(editor.generation, new Uint8Array(await Bun.file(SEED_FILE).arrayBuffer()));
      await lowered.socket.next(TAG.UPDATE);
      expect(lowered.socket.history.filter((frame) => frame.tag === COMMENTS).length).toBe(1);
      for (const joined of [editor, lowered]) joined.socket.close();
    });
  });
});
