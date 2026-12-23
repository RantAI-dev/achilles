// Docs comments: the notification rows of mentions and replies, what happens to them after a delete, a
// revoke and a trash, duplication, and the live frame on the document socket. Written before the build; do
// not edit to make them pass. Numbers (N) are rows of this file.
import { describe, expect, setDefaultTimeout, test } from "bun:test";

import {
  cast,
  createThread,
  deleteComment,
  docsPath,
  editComment,
  getThread,
  listThreads,
  notifyMentions,
  reply,
  send,
  setResolved,
} from "./doc-comments-fixtures.ts";
import {
  appendParagraph,
  ASSETS,
  deleteGrant,
  type DocSocket,
  editOf,
  fromUtf8,
  type GrantRole,
  grantWithId,
  join,
  setGrantRole,
  TAG,
} from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import { type Notification, nextNotificationEvent, settle, unreadCount, waitForNotifications } from "./notify-fixtures.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { connect } from "./ws-fixtures.ts";

setDefaultTimeout(60_000);

/** The `0x07` COMMENTS server frame. */
const COMMENTS = 0x07;

const docsRows = (list: Notification[]) => list.filter((n) => n.source === "docs");

/** Waits until `who` has at least `count` docs rows and returns them. */
async function docsNotifications(t: ContractTarget, who: Person, count: number): Promise<Notification[]> {
  return docsRows(await waitForNotifications(t, who, (list) => docsRows(list).length >= count));
}

/** `kind commentId` of every docs row, sorted. */
const summary = (rows: Notification[]) => rows.map((n) => `${n.kind} ${n.target?.id}`).sort();

/**
 * A signed-in member granted `role` without the share notification, so the unread badge of this person
 * counts comment rows only.
 */
async function quietly(t: ContractTarget, owner: Person, assetId: string, role: GrantRole): Promise<{ who: Person; grantId: string }> {
  const who = await person(t, "member", owner.orgId);
  return { who, grantId: await quietGrant(t, owner, assetId, who, role) };
}

async function quietGrant(t: ContractTarget, owner: Person, assetId: string, who: Person, role: GrantRole): Promise<string> {
  const body = { email: who.email, role, notify: false };
  const res = await api(t, "POST", `${ASSETS}/${assetId}/grants`, { cookie: owner.cookie, body });
  return (await json<{ id: string }>(res, 201)).id;
}

const restricted = { isRestricted: true, preview: null, target: null, actorId: null, isRead: false };

describeContract("docs.comments", (target) => {
  describe("notifications", () => {
    test("N1: a mention in a new thread notifies the person once, never the author", async () => {
      const t = target();
      const c = await cast(t);
      const { who: mentioned } = await quietly(t, c.owner, c.assetId, "editor");
      const thread = await createThread(t, c.commenter, c.assetId, {
        body: "Can you confirm the date?",
        mentionUserIds: [mentioned.userId, c.commenter.userId],
      });

      const [row] = await docsNotifications(t, mentioned, 1);
      expect(row).toMatchObject({
        source: "docs",
        kind: "docs_comment_mention",
        actorId: c.commenter.userId,
        target: { type: "doc_comment", id: thread.rootComment.id, parentId: c.assetId },
        preview: "Can you confirm the date?",
        count: 1,
        isRestricted: false,
      });
      await settle(t);
      for (const who of [c.commenter, c.owner, c.viewer]) {
        expect(docsRows(await waitForNotifications(t, who, () => true))).toEqual([]);
      }
      expect(await unreadCount(t, mentioned)).toBe(1);
    });

    test("N2: a reply notifies everyone who wrote or was mentioned before, one row each, and a mention wins", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId, { mentionUserIds: [c.owner.userId] });
      const r1 = await reply(t, c.editor, c.assetId, thread.id, "First reply");
      const r2 = await reply(t, c.commenter, c.assetId, thread.id, "Second reply", [c.editor.userId]);
      const r3 = await reply(t, c.owner, c.assetId, thread.id, "Third reply");

      const commenter = await docsNotifications(t, c.commenter, 2);
      expect(summary(commenter)).toEqual([`docs_comment_reply ${r1.id}`, `docs_comment_reply ${r3.id}`].sort());
      const editor = await docsNotifications(t, c.editor, 2);
      expect(summary(editor)).toEqual([`docs_comment_mention ${r2.id}`, `docs_comment_reply ${r3.id}`].sort());
      const owner = await docsNotifications(t, c.owner, 3);
      expect(summary(owner)).toEqual(
        [`docs_comment_mention ${thread.rootComment.id}`, `docs_comment_reply ${r1.id}`, `docs_comment_reply ${r2.id}`].sort(),
      );
      expect(commenter.find((n) => n.target?.id === r1.id)).toMatchObject({
        actorId: c.editor.userId,
        target: { type: "doc_comment", id: r1.id, parentId: c.assetId },
        preview: "First reply",
        count: 1,
      });
    });

    test("N3: a participant who may no longer comment hears nothing of a later reply", async () => {
      const t = target();
      const c = await cast(t);
      const leaver = await person(t, "member", c.owner.orgId);
      const grantId = await grantWithId(t, c.owner, c.assetId, leaver, "commenter");
      const thread = await createThread(t, leaver, c.assetId);
      await setGrantRole(t, c.owner, c.assetId, grantId, "viewer");
      await reply(t, c.editor, c.assetId, thread.id, "After the change", [c.commenter.userId]);

      // The commenter's row is from the same reply, so it bounds the wait.
      await docsNotifications(t, c.commenter, 1);
      await settle(t);
      expect(docsRows(await waitForNotifications(t, leaver, () => true))).toEqual([]);
    });

    test("N4: an edit notifies only the people it newly mentions", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId, { mentionUserIds: [c.editor.userId] });
      const id = thread.rootComment.id;
      expect(
        (await editComment(t, c.commenter, c.assetId, id, { body: "Now both of you", mentionUserIds: [c.editor.userId, c.owner.userId] })).status,
      ).toBe(200);
      expect((await editComment(t, c.commenter, c.assetId, id, { body: "A typo fixed" })).status).toBe(200);

      const [owner] = await docsNotifications(t, c.owner, 1);
      expect(owner).toMatchObject({ kind: "docs_comment_mention", actorId: c.commenter.userId, target: { id } });
      // A later reply bounds the wait for anything the edits wrote.
      const after = await reply(t, c.owner, c.assetId, thread.id, "Seen");
      const editor = await waitForNotifications(t, c.editor, (list) => list.some((n) => n.target?.id === after.id));
      expect(summary(docsRows(editor))).toEqual([`docs_comment_mention ${id}`, `docs_comment_reply ${after.id}`].sort());
      expect(docsRows(await waitForNotifications(t, c.owner, () => true)).length).toBe(1);
    });

    test("N5: a body mention points at the document and groups by actor while unread", async () => {
      const t = target();
      const c = await cast(t);
      expect((await notifyMentions(t, c.editor, c.assetId, [c.viewer.userId, c.editor.userId])).status).toBe(204);
      const [first] = await docsNotifications(t, c.viewer, 1);
      expect(first).toMatchObject({
        source: "docs",
        kind: "docs_mention",
        actorId: c.editor.userId,
        target: { type: "asset", id: c.assetId, parentId: null },
        preview: "Launch plan",
        count: 1,
      });

      const renamed = await api(t, "PATCH", `${ASSETS}/${c.assetId}`, { cookie: c.owner.cookie, body: { title: "Launch plan v2" } });
      expect(renamed.status).toBe(200);
      expect((await notifyMentions(t, c.editor, c.assetId, [c.viewer.userId])).status).toBe(204);
      const grouped = docsRows(await waitForNotifications(t, c.viewer, (list) => list.some((n) => n.count === 2)));
      expect(grouped.length).toBe(1);
      expect(grouped[0]).toMatchObject({ id: first.id, count: 2, preview: "Launch plan v2" });
      expect(Date.parse(grouped[0].occurredAt)).toBeGreaterThanOrEqual(Date.parse(first.occurredAt));

      expect((await notifyMentions(t, c.owner, c.assetId, [c.viewer.userId])).status).toBe(204);
      const two = await docsNotifications(t, c.viewer, 2);
      expect(two.map((n) => [n.actorId, n.count]).sort()).toEqual(
        [[c.editor.userId, 2], [c.owner.userId, 1]].sort(),
      );
      await settle(t);
      expect(docsRows(await waitForNotifications(t, c.editor, () => true))).toEqual([]);
    });

    test("N6: deleting a reply restricts its row and recounts the badge", async () => {
      const t = target();
      const c = await cast(t);
      const { who: author } = await quietly(t, c.owner, c.assetId, "commenter");
      const thread = await createThread(t, author, c.assetId);
      const answer = await reply(t, c.editor, c.assetId, thread.id, "A reply to take back");
      const [row] = await docsNotifications(t, author, 1);
      expect(await unreadCount(t, author)).toBe(1);
      const socket = await connect(t, author);

      expect((await deleteComment(t, c.editor, c.assetId, answer.id)).status).toBe(204);
      const event = await nextNotificationEvent(socket, "notification.restricted");
      expect(event.data.unreadCount).toBe(0);
      expect(await unreadCount(t, author)).toBe(0);
      const after = (await waitForNotifications(t, author, () => true)).find((n) => n.id === row.id);
      expect(after).toMatchObject(restricted);
      socket.close();
    });

    test("N7: deleting the root restricts the rows of every comment, also for a person an edit no longer mentions", async () => {
      const t = target();
      const c = await cast(t);
      const { who: named } = await quietly(t, c.owner, c.assetId, "commenter");
      const thread = await createThread(t, c.commenter, c.assetId, { mentionUserIds: [named.userId] });
      const answer = await reply(t, c.commenter, c.assetId, thread.id, "And you", [c.owner.userId]);
      expect(
        (await editComment(t, c.commenter, c.assetId, thread.rootComment.id, { body: "Nobody", mentionUserIds: [] })).status,
      ).toBe(200);
      // The person named in the root: that mention and the reply. The owner: the reply's mention.
      const namedRows = await docsNotifications(t, named, 2);
      const [ownerRow] = await docsNotifications(t, c.owner, 1);
      expect(ownerRow.target?.id).toBe(answer.id);
      const sockets = [await connect(t, named), await connect(t, c.owner)];

      expect((await deleteComment(t, c.commenter, c.assetId, thread.rootComment.id)).status).toBe(204);
      for (const socket of sockets) {
        expect((await nextNotificationEvent(socket, "notification.restricted")).data.unreadCount).toBe(0);
        socket.close();
      }
      for (const [who, rows] of [[named, namedRows], [c.owner, [ownerRow]]] as const) {
        expect(await unreadCount(t, who)).toBe(0);
        const now = await waitForNotifications(t, who, () => true);
        for (const row of rows) expect(now.find((n) => n.id === row.id)).toMatchObject(restricted);
      }
    });

    test("N8: losing the role or trashing the document turns the rows restricted", async () => {
      const t = target();
      const c = await cast(t);
      const { who: reader, grantId } = await quietly(t, c.owner, c.assetId, "commenter");
      await createThread(t, c.editor, c.assetId, { mentionUserIds: [reader.userId] });
      expect((await notifyMentions(t, c.editor, c.assetId, [reader.userId])).status).toBe(204);
      const rows = await docsNotifications(t, reader, 2);
      const comment = rows.find((n) => n.kind === "docs_comment_mention")!.id;
      const body = rows.find((n) => n.kind === "docs_mention")!.id;
      const visibility = async () => {
        const list = await waitForNotifications(t, reader, () => true);
        return {
          comment: list.find((n) => n.id === comment)?.isRestricted,
          body: list.find((n) => n.id === body)?.isRestricted,
          unread: await unreadCount(t, reader),
        };
      };

      expect(await visibility()).toEqual({ comment: false, body: false, unread: 2 });
      await setGrantRole(t, c.owner, c.assetId, grantId, "viewer");
      expect(await visibility()).toEqual({ comment: true, body: false, unread: 1 });
      await deleteGrant(t, c.owner, c.assetId, grantId);
      expect(await visibility()).toEqual({ comment: true, body: true, unread: 0 });
      await quietGrant(t, c.owner, c.assetId, reader, "commenter");
      expect(await visibility()).toEqual({ comment: false, body: false, unread: 2 });

      expect((await api(t, "POST", `${ASSETS}/${c.assetId}/trash`, { cookie: c.owner.cookie })).status).toBe(200);
      expect(await visibility()).toEqual({ comment: true, body: true, unread: 0 });
    });
  });

  describe("duplicate and live frame", () => {
    test("N9: a duplicate of the document has no comments", async () => {
      const t = target();
      const c = await cast(t);
      const thread = await createThread(t, c.commenter, c.assetId);
      await reply(t, c.editor, c.assetId, thread.id);
      const copy = await json<{ id: string }>(
        await api(t, "POST", `${ASSETS}/${c.assetId}/duplicate`, { cookie: c.owner.cookie, body: {} }),
        201,
      );
      expect((await listThreads(t, c.owner, copy.id, "?status=all")).data).toEqual([]);
      expect((await send(t, c.owner, "GET", docsPath(copy.id, `/comments/${thread.rootComment.id}`))).status).toBe(404);
      expect((await getThread(t, c.owner, c.assetId, thread.id)).replyCount).toBe(1);
    });

    test("N10 (server): frame 0x07 reaches commenters and editors with no text, and never a viewer", async () => {
      const t = target();
      // The demo transport has no document socket.
      if (t.name !== "server") return;
      const c = await cast(t);
      const editor = await join(t, c.editor, c.assetId);
      const commenter = await join(t, c.commenter, c.assetId);
      const viewer = await join(t, c.viewer, c.assetId);
      const members: DocSocket[] = [editor.socket, commenter.socket];

      const expectHint = async (threadId: string, ...changes: string[]) => {
        for (const socket of members) {
          const hint = JSON.parse(fromUtf8((await socket.next(COMMENTS)).body)) as Record<string, string>;
          expect(Object.keys(hint).sort()).toEqual(["change", "threadId"]);
          expect(hint.threadId).toBe(threadId);
          expect(changes).toContain(hint.change);
        }
      };

      const thread = await createThread(t, c.commenter, c.assetId);
      await expectHint(thread.id, "created");
      const answer = await reply(t, c.editor, c.assetId, thread.id);
      await expectHint(thread.id, "created", "updated");
      expect((await setResolved(t, c.editor, c.assetId, thread.id, true)).status).toBe(200);
      await expectHint(thread.id, "updated");
      expect((await editComment(t, c.editor, c.assetId, answer.id, { body: "Edited" })).status).toBe(200);
      await expectHint(thread.id, "updated");
      expect((await deleteComment(t, c.editor, c.assetId, answer.id)).status).toBe(204);
      await expectHint(thread.id, "deleted", "updated");
      expect((await deleteComment(t, c.commenter, c.assetId, thread.rootComment.id)).status).toBe(204);
      await expectHint(thread.id, "deleted");

      // A later edit of the document reaches the viewer, after every hint would have.
      editor.socket.update(editor.generation, editOf(editor.doc, () => appendParagraph(editor.doc, "after the comments")));
      await viewer.socket.next(TAG.UPDATE);
      expect(viewer.socket.history.filter((frame) => frame.tag === COMMENTS)).toEqual([]);
      for (const joined of [editor, commenter, viewer]) joined.socket.close();
    });
  });
});
