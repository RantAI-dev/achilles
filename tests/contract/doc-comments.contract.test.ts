// Docs comments: the role matrix over every route and the order of answers. Written before the build;
// do not edit to make them pass. Numbers (M, O) are rows of this file, not of the plan.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  anotherDoc,
  type Cast,
  cast,
  type Comment,
  createThread,
  docsPath,
  getComment,
  getThread,
  joinedAs,
  listComments,
  listThreads,
  reply,
  send,
  setResolved,
  type Thread,
  threadInput,
} from "./doc-comments-fixtures.ts";
import { createAsset } from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { trashAsset } from "./workspace-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(60_000);

interface Seeded extends Cast {
  /** A thread the commenter started. */
  thread: Thread;
  /** The editor's reply in it. */
  answer: Comment;
}

async function seeded(t: ContractTarget): Promise<Seeded> {
  const c = await cast(t);
  const thread = await createThread(t, c.commenter, c.assetId);
  const answer = await reply(t, c.editor, c.assetId, thread.id, "The date is confirmed");
  return { ...c, thread, answer };
}

interface Call {
  name: string;
  method: string;
  path: string;
  body?: unknown;
}

interface Ids {
  threadId: string;
  commentId: string;
  userId: string;
}

/** Every read route on `assetId`. */
function reads(assetId: string, ids: Ids): Call[] {
  const at = (rest: string) => docsPath(assetId, rest);
  return [
    { name: "list threads", method: "GET", path: at("/comment-threads") },
    { name: "get thread", method: "GET", path: at(`/comment-threads/${ids.threadId}`) },
    { name: "list comments", method: "GET", path: at(`/comment-threads/${ids.threadId}/comments`) },
    { name: "get comment", method: "GET", path: at(`/comments/${ids.commentId}`) },
    { name: "candidates for comments", method: "GET", path: at("/mention-candidates?scope=comments") },
    { name: "candidates for the document", method: "GET", path: at("/mention-candidates?scope=document") },
  ];
}

/** Every write route on `assetId`, each with a body that is valid for a person who may call it. */
function writes(assetId: string, ids: Ids): Call[] {
  const at = (rest: string) => docsPath(assetId, rest);
  return [
    { name: "create thread", method: "POST", path: at("/comment-threads"), body: threadInput() },
    { name: "reply", method: "POST", path: at(`/comment-threads/${ids.threadId}/comments`), body: { body: "Reply" } },
    { name: "resolve", method: "PATCH", path: at(`/comment-threads/${ids.threadId}`), body: { isResolved: true } },
    { name: "edit comment", method: "PATCH", path: at(`/comments/${ids.commentId}`), body: { body: "Edited" } },
    { name: "delete comment", method: "DELETE", path: at(`/comments/${ids.commentId}`) },
    { name: "notify mentions", method: "POST", path: at("/mentions"), body: { userIds: [ids.userId] } },
  ];
}

const idsOf = (s: Seeded): Ids => ({ threadId: s.thread.id, commentId: s.answer.id, userId: s.commenter.userId });

async function expectAll(
  t: ContractTarget,
  who: Person | undefined,
  calls: Call[],
  code: "not_found" | "permission_denied" | "asset_trashed" | "invalid_request" | "unauthenticated",
): Promise<void> {
  for (const call of calls) {
    const res = await send(t, who, call.method, call.path, call.body);
    expect(`${call.name}: ${res.status}`).toBe(`${call.name}: ${STATUS[code]}`);
    await expectErrorEnvelope(res, code);
  }
}

const STATUS = { not_found: 404, permission_denied: 403, asset_trashed: 409, invalid_request: 400, unauthenticated: 401 } as const;

/** The thread and its two comments are as seeded: a refused call changed nothing. */
async function expectUntouched(t: ContractTarget, s: Seeded): Promise<void> {
  const thread = await getThread(t, s.owner, s.assetId, s.thread.id);
  expect(thread.isResolved).toBe(false);
  expect(thread.replyCount).toBe(1);
  const comments = await listComments(t, s.owner, s.assetId, s.thread.id);
  expect(comments.data.map((c) => [c.id, c.body])).toEqual([
    [s.thread.rootComment.id, "Please check this date"],
    [s.answer.id, "The date is confirmed"],
  ]);
  expect((await listThreads(t, s.owner, s.assetId, "?status=all")).data.map((x) => x.id)).toEqual([s.thread.id]);
}

describeContract("docs-comments", (target) => {
  describe("role matrix", () => {
    test("M1: without view access every route is 404: no grant, another organization, a missing asset, another kind", async () => {
      const t = target();
      const s = await seeded(t);
      const ids = idsOf(s);
      const outsider = await person(t, "member", s.owner.orgId);
      const stranger = await person(t, "owner");
      const sheet = await createAsset(t, s.owner, "sheet", "Budget");

      await expectAll(t, outsider, [...reads(s.assetId, ids), ...writes(s.assetId, ids)], "not_found");
      await expectAll(t, stranger, [...reads(s.assetId, ids), ...writes(s.assetId, ids)], "not_found");
      const missing = Bun.randomUUIDv7();
      await expectAll(t, s.owner, [...reads(missing, ids), ...writes(missing, ids)], "not_found");
      await expectAll(t, s.owner, [...reads(sheet.id, ids), ...writes(sheet.id, ids)], "not_found");
      await expectUntouched(t, s);
    });

    test("M2: a viewer gets 403 on every route", async () => {
      const t = target();
      const s = await seeded(t);
      const ids = idsOf(s);
      await expectAll(t, s.viewer, [...reads(s.assetId, ids), ...writes(s.assetId, ids)], "permission_denied");
      await expectUntouched(t, s);
    });

    test("M3: without a session every route is 401", async () => {
      const t = target();
      const s = await seeded(t);
      const ids = idsOf(s);
      await expectAll(t, undefined, [...reads(s.assetId, ids), ...writes(s.assetId, ids)], "unauthenticated");
      await expectUntouched(t, s);
    });

    test("M4: a commenter reads, creates, replies, edits, resolves and deletes only their own, and nothing in the document scope", async () => {
      const t = target();
      const s = await seeded(t);
      const who = s.commenter;
      const root = s.thread.rootComment.id;
      // Another person's thread, to resolve and delete.
      const editors = await createThread(t, s.editor, s.assetId, { body: "Editor's thread" });

      for (const call of reads(s.assetId, idsOf(s)).filter((c) => c.name !== "candidates for the document")) {
        expect(`${call.name}: ${(await send(t, who, call.method, call.path)).status}`).toBe(`${call.name}: 200`);
      }
      await expectAll(t, who, [
        { name: "candidates for the document", method: "GET", path: docsPath(s.assetId, "/mention-candidates?scope=document") },
        { name: "notify mentions", method: "POST", path: docsPath(s.assetId, "/mentions"), body: { userIds: [s.viewer.userId] } },
        { name: "edit another's comment", method: "PATCH", path: docsPath(s.assetId, `/comments/${s.answer.id}`), body: { body: "x" } },
        { name: "delete another's reply", method: "DELETE", path: docsPath(s.assetId, `/comments/${s.answer.id}`) },
        { name: "delete another's thread", method: "DELETE", path: docsPath(s.assetId, `/comments/${editors.rootComment.id}`) },
        { name: "resolve another's thread", method: "PATCH", path: docsPath(s.assetId, `/comment-threads/${editors.id}`), body: { isResolved: true } },
        { name: "reopen another's thread", method: "PATCH", path: docsPath(s.assetId, `/comment-threads/${editors.id}`), body: { isResolved: false } },
      ], "permission_denied");

      const mine = await reply(t, who, s.assetId, s.thread.id, "One more point");
      expect((await send(t, who, "PATCH", docsPath(s.assetId, `/comments/${mine.id}`), { body: "Two more points" })).status).toBe(200);
      expect((await send(t, who, "PATCH", docsPath(s.assetId, `/comments/${root}`), { body: "Please recheck" })).status).toBe(200);
      expect((await setResolved(t, who, s.assetId, s.thread.id, true)).status).toBe(200);
      expect((await setResolved(t, who, s.assetId, s.thread.id, false)).status).toBe(200);
      expect((await send(t, who, "DELETE", docsPath(s.assetId, `/comments/${mine.id}`))).status).toBe(204);
      // Their own thread, with another person's reply in it.
      expect((await send(t, who, "DELETE", docsPath(s.assetId, `/comments/${root}`))).status).toBe(204);
      await expectErrorEnvelope(await getComment(t, s.owner, s.assetId, s.answer.id), "not_found");
    });

    test("M5: an editor and the owner edit only their own comment, delete and resolve any, and use the document scope", async () => {
      const t = target();
      const s = await seeded(t);
      for (const who of [s.editor, s.owner]) {
        const thread = await createThread(t, s.commenter, s.assetId, { body: "Commenter's thread" });
        const theirs = await reply(t, s.commenter, s.assetId, thread.id, "Commenter's reply");
        await expectAll(t, who, [
          { name: "edit another's root", method: "PATCH", path: docsPath(s.assetId, `/comments/${thread.rootComment.id}`), body: { body: "x" } },
          { name: "edit another's reply", method: "PATCH", path: docsPath(s.assetId, `/comments/${theirs.id}`), body: { body: "x" } },
        ], "permission_denied");
        for (const scope of ["comments", "document"]) {
          expect((await send(t, who, "GET", docsPath(s.assetId, `/mention-candidates?scope=${scope}`))).status).toBe(200);
        }
        expect((await send(t, who, "POST", docsPath(s.assetId, "/mentions"), { userIds: [s.viewer.userId] })).status).toBe(204);
        expect((await setResolved(t, who, s.assetId, thread.id, true)).status).toBe(200);
        expect((await setResolved(t, who, s.assetId, thread.id, false)).status).toBe(200);
        expect((await send(t, who, "DELETE", docsPath(s.assetId, `/comments/${theirs.id}`))).status).toBe(204);
        expect((await send(t, who, "DELETE", docsPath(s.assetId, `/comments/${thread.rootComment.id}`))).status).toBe(204);
        await expectErrorEnvelope(await send(t, s.owner, "GET", docsPath(s.assetId, `/comment-threads/${thread.id}`)), "not_found");
      }
    });

    test("M6: the access flags of a thread and its comments follow the caller's role and authorship", async () => {
      const t = target();
      const s = await seeded(t);
      const other = await joinedAs(t, s.owner, s.assetId, "commenter");
      const flags = async (who: Person) => {
        const thread = await getThread(t, who, s.assetId, s.thread.id);
        const comments = (await listComments(t, who, s.assetId, s.thread.id)).data;
        return { thread: thread.access, root: thread.rootComment.access, comments: comments.map((c) => c.access) };
      };
      const none = { canEdit: false, canDelete: false };
      const own = { canEdit: true, canDelete: true };
      const moderate = { canEdit: false, canDelete: true };
      expect(await flags(s.commenter)).toEqual({ thread: { canResolve: true, canDelete: true }, root: own, comments: [own, none] });
      expect(await flags(s.editor)).toEqual({ thread: { canResolve: true, canDelete: true }, root: moderate, comments: [moderate, own] });
      expect(await flags(s.owner)).toEqual({ thread: { canResolve: true, canDelete: true }, root: moderate, comments: [moderate, moderate] });
      expect(await flags(other)).toEqual({ thread: { canResolve: false, canDelete: false }, root: none, comments: [none, none] });
    });

    test("M7: opening a share link gives no document role: every route stays 404", async () => {
      const t = target();
      const s = await seeded(t);
      const opener = await person(t, "member", s.owner.orgId);
      const link = await json<{ token: string }>(
        await api(t, "POST", `/v1/workspace/assets/${s.assetId}/share-links`, { cookie: s.owner.cookie, body: { role: "editor" } }),
        201,
      );
      await json(await api(t, "POST", "/v1/workspace/share-links/open", { cookie: opener.cookie, body: { token: link.token } }), 200);
      const ids = idsOf(s);
      await expectAll(t, opener, [...reads(s.assetId, ids), ...writes(s.assetId, ids)], "not_found");
    });
  });

  describe("order of answers", () => {
    test("O1: a bad path id or a body of another shape is 400 before access", async () => {
      const t = target();
      const s = await seeded(t);
      const outsider = await person(t, "member", s.owner.orgId);
      const ids = idsOf(s);
      const threads = docsPath(s.assetId, "/comment-threads");
      const bad: Call[] = [
        { name: "asset id on a read", method: "GET", path: "/v1/docs/nope/comment-threads" },
        { name: "asset id on a write", method: "POST", path: "/v1/docs/nope/comment-threads", body: threadInput() },
        { name: "thread id on a read", method: "GET", path: `${threads}/nope` },
        { name: "thread id on a write", method: "PATCH", path: `${threads}/nope`, body: { isResolved: true } },
        { name: "comment id on a read", method: "GET", path: docsPath(s.assetId, "/comments/nope") },
        { name: "comment id on a write", method: "DELETE", path: docsPath(s.assetId, "/comments/nope") },
        { name: "empty thread body", method: "POST", path: threads, body: {} },
        { name: "unknown field", method: "POST", path: threads, body: { ...threadInput(), color: "red" } },
        { name: "wrong type", method: "POST", path: threads, body: { ...threadInput(), generation: "1" } },
        { name: "missing anchor end", method: "POST", path: threads, body: { ...threadInput(), anchor: { start: threadInput().anchor.start } } },
        { name: "reply without a body", method: "POST", path: `${threads}/${ids.threadId}/comments`, body: {} },
        { name: "resolve with a string", method: "PATCH", path: `${threads}/${ids.threadId}`, body: { isResolved: "yes" } },
        { name: "edit without a body", method: "PATCH", path: docsPath(s.assetId, `/comments/${ids.commentId}`), body: {} },
        { name: "mentions not a list", method: "POST", path: docsPath(s.assetId, "/mentions"), body: { userIds: "x" } },
      ];
      for (const who of [outsider, s.viewer, s.owner]) await expectAll(t, who, bad, "invalid_request");
      const malformed = await api(t, "POST", threads, { cookie: outsider.cookie, rawBody: "{" });
      await expectErrorEnvelope(malformed, "invalid_request");
      await expectUntouched(t, s);
    });

    test("O2: a trashed document is 404 on a read and 409 asset_trashed on a write, for a viewer too, and 404 without access", async () => {
      const t = target();
      const s = await seeded(t);
      const ids = idsOf(s);
      const outsider = await person(t, "member", s.owner.orgId);
      await trashAsset(t, s.assetId);
      for (const who of [s.viewer, s.commenter, s.owner]) {
        await expectAll(t, who, reads(s.assetId, ids), "not_found");
        await expectAll(t, who, writes(s.assetId, ids), "asset_trashed");
      }
      await expectAll(t, outsider, [...reads(s.assetId, ids), ...writes(s.assetId, ids)], "not_found");
      // The values are judged after the trash.
      await expectAll(t, s.commenter, [
        { name: "empty reply", method: "POST", path: docsPath(s.assetId, `/comment-threads/${ids.threadId}/comments`), body: { body: " " } },
      ], "asset_trashed");
    });

    test("O3: the role before the thread, the thread before ownership, ownership before the values", async () => {
      const t = target();
      const s = await seeded(t);
      const missing = Bun.randomUUIDv7();
      const at = (rest: string) => docsPath(s.assetId, rest);
      await expectAll(t, s.viewer, [
        { name: "viewer, missing thread", method: "POST", path: at(`/comment-threads/${missing}/comments`), body: { body: " " } },
        { name: "viewer, missing comment", method: "PATCH", path: at(`/comments/${missing}`), body: { body: " " } },
        { name: "viewer, bad values", method: "POST", path: at("/comment-threads"), body: threadInput({ body: " ", generation: 0 }) },
      ], "permission_denied");
      await expectAll(t, s.commenter, [
        { name: "missing thread, bad body", method: "POST", path: at(`/comment-threads/${missing}/comments`), body: { body: " " } },
        { name: "missing thread on resolve", method: "PATCH", path: at(`/comment-threads/${missing}`), body: { isResolved: true } },
        { name: "missing comment, bad body", method: "PATCH", path: at(`/comments/${missing}`), body: { body: " " } },
        { name: "missing comment on delete", method: "DELETE", path: at(`/comments/${missing}`) },
      ], "not_found");
      await expectAll(t, s.commenter, [
        { name: "another's comment, bad body", method: "PATCH", path: at(`/comments/${s.answer.id}`), body: { body: " " } },
      ], "permission_denied");
      await expectAll(t, s.commenter, [
        { name: "own comment, bad body", method: "PATCH", path: at(`/comments/${s.thread.rootComment.id}`), body: { body: " " } },
      ], "invalid_request");
      await expectUntouched(t, s);
    });

    test("O4: a thread or comment of another document is 404 on every route that names it", async () => {
      const t = target();
      const s = await seeded(t);
      const other = await anotherDoc(t, s.owner);
      const ids = idsOf(s);
      const named = [...reads(other, ids), ...writes(other, ids)].filter((c) => c.path.includes(ids.threadId) || c.path.includes(ids.commentId));
      expect(named.length).toBe(7);
      await expectAll(t, s.owner, named, "not_found");
      expect((await listThreads(t, s.owner, other, "?status=all")).data).toEqual([]);
      await expectUntouched(t, s);
    });
  });
});
