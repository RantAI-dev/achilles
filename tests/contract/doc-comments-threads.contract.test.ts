// Docs comments: replies and reopening, resolve, edit, delete and idempotent replay. Written before the
// build; do not edit to make them pass. Numbers (T) are rows of this file.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  anchorFor,
  anotherDoc,
  cast,
  type Comment,
  createThread,
  docsPath,
  editComment,
  deleteComment,
  fieldsOf,
  getComment,
  getThread,
  joinedAs,
  listComments,
  listThreads,
  notifyMentions,
  reply,
  send,
  setResolved,
  type Thread,
  threadInput,
} from "./doc-comments-fixtures.ts";
import { deleteGrant, grantWithId, ownedDoc } from "./crdt-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { auditRows, json, person } from "./org-fixtures.ts";
import { waitForNotifications } from "./notify-fixtures.ts";

setDefaultTimeout(60_000);

const key = () => `k-${Bun.randomUUIDv7()}`;

describeContract("docs-comments", (target) => {
  describe("threads", () => {
    test("T1: a reply counts and reopens a resolved thread", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId);
      expect((await setResolved(t, c.commenter, c.assetId, thread.id, true)).status).toBe(200);

      const answer = await reply(t, c.editor, c.assetId, thread.id, "  Not quite yet  ");
      expect(answer).toMatchObject({ threadId: thread.id, body: "Not quite yet", mentions: [], editedAt: null });
      const now = await getThread(t, c.owner, c.assetId, thread.id);
      expect(now).toMatchObject({ isResolved: false, resolvedAt: null, resolvedBy: null, replyCount: 1, lastReplyAt: answer.createdAt });
      expect(now.rootComment.id).toBe(thread.rootComment.id);
      expect((await listThreads(t, c.owner, c.assetId)).data.map((x) => x.id)).toEqual([thread.id]);
    });

    test("T2: resolve and reopen are idempotent, and the first resolve keeps its time and person", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId);

      const first = await json<Thread>(await setResolved(t, c.commenter, c.assetId, thread.id, true), 200);
      expect(first.isResolved).toBe(true);
      expect(first.resolvedBy).toEqual({ id: c.commenter.userId, displayName: "Contract User" });
      expect(first.resolvedAt).not.toBeNull();

      await Bun.sleep(20);
      const again = await json<Thread>(await setResolved(t, c.editor, c.assetId, thread.id, true), 200);
      expect(again.resolvedAt).toBe(first.resolvedAt);
      expect(again.resolvedBy).toEqual(first.resolvedBy);

      for (let i = 0; i < 2; i++) {
        const open = await json<Thread>(await setResolved(t, c.editor, c.assetId, thread.id, false), 200);
        expect(open).toMatchObject({ isResolved: false, resolvedAt: null, resolvedBy: null });
      }
      const later = await json<Thread>(await setResolved(t, c.editor, c.assetId, thread.id, true), 200);
      expect(later.resolvedBy?.id).toBe(c.editor.userId);
    });

    test("T3: an edit replaces body and mentions and sets editedAt; a missing mention list keeps the stored one", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId, { mentionUserIds: [c.editor.userId] });
      const root = thread.rootComment;

      const edited = await json<Comment>(
        await editComment(t, c.commenter, c.assetId, root.id, { body: " Moved to Friday ", mentionUserIds: [c.owner.userId] }),
        200,
      );
      expect(edited.body).toBe("Moved to Friday");
      expect(edited.mentions.map((m) => m.id)).toEqual([c.owner.userId]);
      expect(edited.editedAt).not.toBeNull();
      expect(edited.createdAt).toBe(root.createdAt);
      expect(Date.parse(edited.updatedAt)).toBeGreaterThanOrEqual(Date.parse(root.updatedAt));

      const kept = await json<Comment>(await editComment(t, c.commenter, c.assetId, root.id, { body: "Moved to Monday" }), 200);
      expect(kept.mentions.map((m) => m.id)).toEqual([c.owner.userId]);
      const cleared = await json<Comment>(
        await editComment(t, c.commenter, c.assetId, root.id, { body: "Moved", mentionUserIds: [] }),
        200,
      );
      expect(cleared.mentions).toEqual([]);
      expect((await getThread(t, c.owner, c.assetId, thread.id)).rootComment.body).toBe("Moved");
    });

    test("T4: a stored mention of a person who lost access is not judged again; a new one is", async () => {
      const t = target();
      const c = await cast(t);
      const leaver = await person(t, "member", c.owner.orgId);
      const other = await person(t, "member", c.owner.orgId);
      const grantId = await grantWithId(t, c.owner, c.assetId, leaver, "commenter");
      const thread = await createThread(t, c.commenter, c.assetId, { mentionUserIds: [leaver.userId] });
      await deleteGrant(t, c.owner, c.assetId, grantId);
      const id = thread.rootComment.id;

      expect((await editComment(t, c.commenter, c.assetId, id, { body: "Without a list" })).status).toBe(200);
      const same = await json<Comment>(
        await editComment(t, c.commenter, c.assetId, id, { body: "With the list", mentionUserIds: [leaver.userId] }),
        200,
      );
      expect(same.mentions.map((m) => m.id)).toEqual([leaver.userId]);
      const res = await editComment(t, c.commenter, c.assetId, id, { body: "x", mentionUserIds: [leaver.userId, other.userId] });
      expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["/mentionUserIds"]);
      expect((await getThread(t, c.owner, c.assetId, thread.id)).rootComment.body).toBe("With the list");
    });

    test("T5: deleting a reply removes it, deleting the root removes the thread, and each is audited once", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId);
      const first = await reply(t, c.editor, c.assetId, thread.id, "First");
      const second = await reply(t, c.commenter, c.assetId, thread.id, "Second");
      const kept = await createThread(t, c.commenter, c.assetId, { body: "Another point" });
      const deletes = async () =>
        (await auditRows(t, c.owner.orgId)).map((r) => r.action).filter((a) => a.startsWith("docs.comment"));

      expect((await deleteComment(t, c.editor, c.assetId, first.id)).status).toBe(204);
      await expectErrorEnvelope(await getComment(t, c.owner, c.assetId, first.id), "not_found");
      await expectErrorEnvelope(await deleteComment(t, c.editor, c.assetId, first.id), "not_found");
      const after = await getThread(t, c.owner, c.assetId, thread.id);
      expect(after.replyCount).toBe(1);
      expect(after.lastReplyAt).toBe(second.createdAt);
      expect(await deletes()).toEqual(["docs.comment_deleted"]);

      expect((await deleteComment(t, c.commenter, c.assetId, thread.rootComment.id)).status).toBe(204);
      for (const res of [
        await send(t, c.owner, "GET", docsPath(c.assetId, `/comment-threads/${thread.id}`)),
        await send(t, c.owner, "GET", docsPath(c.assetId, `/comment-threads/${thread.id}/comments`)),
        await getComment(t, c.owner, c.assetId, thread.rootComment.id),
        await getComment(t, c.owner, c.assetId, second.id),
        await send(t, c.commenter, "POST", docsPath(c.assetId, `/comment-threads/${thread.id}/comments`), { body: "Late" }),
      ]) {
        await expectErrorEnvelope(res, "not_found");
      }
      expect((await listThreads(t, c.owner, c.assetId, "?status=all")).data.map((x) => x.id)).toEqual([kept.id]);
      expect(await deletes()).toEqual(["docs.comment_deleted", "docs.comment_thread_deleted"]);
    });
  });

  describe("idempotency", () => {
    test("T6: a replayed thread create answers the thread as it is now and reopens nothing", async () => {
      const t = target();
      const c = await cast(t);
      const k = key();
      const input = threadInput({ mentionUserIds: [c.editor.userId, c.owner.userId] });
      const post = (body = input) => send(t, c.commenter, "POST", docsPath(c.assetId, "/comment-threads"), body, k);

      const thread = await json<Thread>(await post(), 201);
      await reply(t, c.editor, c.assetId, thread.id);
      expect((await setResolved(t, c.editor, c.assetId, thread.id, true)).status).toBe(200);

      // The same request: a trimmed body and the mentions in another order, one of them twice.
      const replay = await json<Thread>(
        await post({ ...input, body: `  ${input.body}\n`, mentionUserIds: [c.owner.userId, c.editor.userId, c.owner.userId] }),
        201,
      );
      expect(replay).toMatchObject({ id: thread.id, isResolved: true, replyCount: 1 });
      expect((await listThreads(t, c.owner, c.assetId, "?status=all")).data.map((x) => x.id)).toEqual([thread.id]);
      // The editor hears of the mention once. The owner's later mention bounds the wait.
      expect((await notifyMentions(t, c.owner, c.assetId, [c.editor.userId])).status).toBe(204);
      const rows = await waitForNotifications(t, c.editor, (list) => list.some((n) => n.kind === "docs_mention"));
      expect(rows.filter((n) => n.kind === "docs_comment_mention").length).toBe(1);
    });

    test("T7: the same key with any other part of a thread request is 409 and writes nothing", async () => {
      const t = target();
      const c = await cast(t);
      const k = key();
      const input = threadInput({ mentionUserIds: [c.editor.userId] });
      const path = docsPath(c.assetId, "/comment-threads");
      const thread = await json<Thread>(await send(t, c.commenter, "POST", path, input, k), 201);
      const others = [
        { ...input, body: "Something else" },
        { ...input, quotedText: "plan" },
        { ...input, generation: 2 },
        { ...input, anchor: anchorFor("The launch plan is ready", 5, 10) },
        { ...input, anchor: anchorFor("The launch plan is ready", 4, 11) },
        { ...input, mentionUserIds: [] },
      ];
      for (const other of others) await expectErrorEnvelope(await send(t, c.commenter, "POST", path, other, k), "conflict");

      const second = await anotherDoc(t, c.owner);
      const mine = key();
      await json(await send(t, c.owner, "POST", docsPath(c.assetId, "/comment-threads"), threadInput(), mine), 201);
      await expectErrorEnvelope(await send(t, c.owner, "POST", docsPath(second, "/comment-threads"), threadInput(), mine), "conflict");
      expect((await listThreads(t, c.owner, second, "?status=all")).data).toEqual([]);
      expect((await listThreads(t, c.owner, c.assetId, "?status=all")).data.length).toBe(2);

      // Keys belong to the person who sent them.
      const theirs = await json<Thread>(await send(t, c.editor, "POST", path, input, k), 201);
      expect(theirs.id).not.toBe(thread.id);
    });

    test("T8: a replayed reply stays in its thread, keeps a later resolve and refuses another thread or body", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId);
      const other = await createThread(t, c.commenter, c.assetId, { body: "Another point" });
      const k = key();
      const post = (threadId: string, body: string) =>
        send(t, c.editor, "POST", docsPath(c.assetId, `/comment-threads/${threadId}/comments`), { body }, k);

      const first = await json<Comment>(await post(thread.id, "Done"), 201);
      expect((await setResolved(t, c.editor, c.assetId, thread.id, true)).status).toBe(200);
      expect((await json<Comment>(await post(thread.id, " Done "), 201)).id).toBe(first.id);
      expect((await getThread(t, c.owner, c.assetId, thread.id))).toMatchObject({ isResolved: true, replyCount: 1 });

      await expectErrorEnvelope(await post(thread.id, "Not done"), "conflict");
      await expectErrorEnvelope(await post(other.id, "Done"), "conflict");
      expect((await getThread(t, c.owner, c.assetId, other.id)).replyCount).toBe(0);
      expect((await listComments(t, c.owner, c.assetId, thread.id)).data.length).toBe(2);
    });

    test("T9: a replay of something deleted since is 404, and access is judged before the key", async () => {
      const t = target();
      const c = await cast(t);
      const threadKey = key();
      const replyKey = key();
      const path = docsPath(c.assetId, "/comment-threads");
      const leaver = await person(t, "member", c.owner.orgId);
      const grantId = await grantWithId(t, c.owner, c.assetId, leaver, "commenter");

      const thread = await json<Thread>(await send(t, c.commenter, "POST", path, threadInput(), threadKey), 201);
      const replies = docsPath(c.assetId, `/comment-threads/${thread.id}/comments`);
      const answer = await json<Comment>(await send(t, c.commenter, "POST", replies, { body: "Done" }, replyKey), 201);
      expect((await deleteComment(t, c.commenter, c.assetId, answer.id)).status).toBe(204);
      await expectErrorEnvelope(await send(t, c.commenter, "POST", replies, { body: "Done" }, replyKey), "not_found");
      expect((await deleteComment(t, c.commenter, c.assetId, thread.rootComment.id)).status).toBe(204);
      await expectErrorEnvelope(await send(t, c.commenter, "POST", path, threadInput(), threadKey), "not_found");
      expect((await listThreads(t, c.owner, c.assetId, "?status=all")).data).toEqual([]);

      const theirKey = key();
      await json(await send(t, leaver, "POST", path, threadInput(), theirKey), 201);
      await deleteGrant(t, c.owner, c.assetId, grantId);
      await expectErrorEnvelope(await send(t, leaver, "POST", path, threadInput(), theirKey), "not_found");
    });

    test("T10: POST /mentions replays as 204, and the key with other people or another document is 409", async () => {
      const t = target();
      const c = await cast(t);
      const k = key();
      expect((await notifyMentions(t, c.editor, c.assetId, [c.viewer.userId, c.commenter.userId], k)).status).toBe(204);
      const replay = await notifyMentions(t, c.editor, c.assetId, [c.commenter.userId, c.viewer.userId, c.viewer.userId], k);
      expect(replay.status).toBe(204);
      await expectErrorEnvelope(await notifyMentions(t, c.editor, c.assetId, [c.viewer.userId], k), "conflict");
      // One key on two documents.
      const second = await anotherDoc(t, c.owner);
      const mine = key();
      expect((await notifyMentions(t, c.owner, c.assetId, [c.viewer.userId], mine)).status).toBe(204);
      await expectErrorEnvelope(await notifyMentions(t, c.owner, second, [c.viewer.userId], mine), "conflict");

      // One unread row per actor: the replays added nothing. The owner's later mention bounds the wait.
      const rows = await waitForNotifications(t, c.viewer, (list) =>
        list.some((n) => n.kind === "docs_mention" && n.actorId === c.owner.userId),
      );
      const fromEditor = rows.filter((n) => n.kind === "docs_mention" && n.actorId === c.editor.userId);
      expect(fromEditor.map((n) => n.count)).toEqual([1]);
    });

    test("T11: a key of the wrong form is 400 on Idempotency-Key on all three routes, and nothing is written", async () => {
      const t = target();
      const { owner, asset } = await ownedDoc(t);
      const mate = await joinedAs(t, owner, asset.id, "commenter");
      const thread = await createThread(t, owner, asset.id);
      for (const bad of ["sys.bad", "has space", "k".repeat(129)]) {
        const calls = [
          send(t, owner, "POST", docsPath(asset.id, "/comment-threads"), threadInput(), bad),
          send(t, owner, "POST", docsPath(asset.id, `/comment-threads/${thread.id}/comments`), { body: "x" }, bad),
          notifyMentions(t, owner, asset.id, [mate.userId], bad),
        ];
        for (const res of await Promise.all(calls)) {
          expect(fieldsOf(await expectErrorEnvelope(res, "invalid_request"))).toEqual(["Idempotency-Key"]);
        }
      }
      expect((await listThreads(t, owner, asset.id, "?status=all")).data.map((x) => x.replyCount)).toEqual([0]);
    });
  });
});
