// What happens to a connected member when access, the generation or the session changes, on the
// server, the demo and the client's fake room. The item numbers are those of the plan.
import { expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import {
  appendParagraph,
  decodeAck,
  decodeSync,
  docOfState,
  editOf,
  fromUtf8,
  type GrantRole,
  nextAwareness,
  TAG,
  xmlOf,
} from "./crdt-fixtures.ts";
import {
  authed,
  COMMENTS,
  EMPTY_UPDATE,
  enter,
  forEveryDoor,
  refused,
  ROLE,
  signedIn,
  type SyncDoc,
  type SyncDoor,
  tags,
  write,
} from "./doc-sync-doors.ts";

setDefaultTimeout(30_000);

/** The role byte of the next ROLE frame. */
const toldRole = async (socket: { next(tag: number): Promise<{ body: Uint8Array }> }) => [...(await socket.next(ROLE)).body];

const joinAs = async (door: SyncDoor, doc: SyncDoc, role: GrantRole) => {
  const who = await door.member(doc, role);
  return { who, ...(await enter(door, who, doc)) };
};

/**
 * Removes a second member and waits for their close. The server handles changes of access in order,
 * so whatever it did about an earlier change has happened by then.
 */
async function afterARecheck(door: SyncDoor, doc: SyncDoc): Promise<void> {
  const witness = await joinAs(door, doc, "viewer");
  await door.setRole(witness.who, doc, null);
  await refused(witness.socket, 4403, "permission_denied");
}

forEveryDoor(({ door: open }) => {
  // Item 26.
  for (const [was, becomes] of [
    ["viewer", null],
    ["commenter", null],
    ["editor", null],
    ["editor", "commenter"],
    ["editor", "viewer"],
  ] as const) {
    test(`a connected ${was} whose role becomes ${becomes ?? "nothing"} is closed within 3 seconds`, async () => {
      const door = open();
      const doc = await door.doc();
      const bystander = await enter(door, doc.owner, doc);
      const member = await joinAs(door, doc, was);
      await door.setRole(member.who, doc, becomes);
      await refused(member.socket, 4403, "permission_denied", 3000);
      const after = await write(bystander, "The others carry on");
      expect(after.seq).toBeGreaterThan(0);
    });
  }

  test("a commenter lowered to viewer stays connected, is shown as a viewer and gets no comment hint", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const member = await joinAs(door, doc, "commenter");
    await door.setRole(member.who, doc, "viewer");
    await afterARecheck(door, doc);
    expect(await toldRole(member.socket)).toEqual([0]);
    member.socket.awareness({ cursor: "title" });
    expect(await nextAwareness(writer.socket)).toMatchObject({ userId: member.who.userId, role: "viewer" });
    const thread = await door.thread(doc);
    const hint = await writer.socket.next(COMMENTS);
    expect(JSON.parse(fromUtf8(hint.body))).toEqual({ threadId: thread.id, change: "created" });
    await write(writer, "Still readable");
    await member.socket.next(TAG.UPDATE);
    expect(tags(member.socket)).toEqual([TAG.SYNC, ROLE, TAG.UPDATE]);
  });

  // A raise removes no permission, so no `permission.revoked` row asks for a recheck: the grant
  // request asks for one itself, and the open socket takes the new role.
  test("a viewer raised to editor stays connected, is told, and may write on the same socket", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const member = await joinAs(door, doc, "viewer");
    await door.setRole(member.who, doc, "editor");
    expect(await toldRole(member.socket)).toEqual([2]);
    await write(writer, "Draft is ready");
    await member.socket.next(TAG.UPDATE);
    await write(member, "Now I can edit");
    expect(tags(member.socket)).toEqual([TAG.SYNC, ROLE, TAG.UPDATE, TAG.ACK]);
    expect(xmlOf(docOfState((await door.state(doc)).update))).toContain("Now I can edit");
    expect((await enter(door, member.who, doc)).sync.role).toBe("editor");
  });

  test("a viewer raised to commenter is told, and still may not write", async () => {
    const door = open();
    const doc = await door.doc();
    const member = await joinAs(door, doc, "viewer");
    await door.setRole(member.who, doc, "commenter");
    expect(await toldRole(member.socket)).toEqual([1]);
    member.socket.update(member.generation, editOf(member.doc, () => appendParagraph(member.doc, "Too early")));
    await refused(member.socket, 4403, "permission_denied");
    expect(xmlOf(docOfState((await door.state(doc)).update))).toBe("");
  });

  // The raise reached the open socket, so lowering the person again takes an editor's place from it.
  // Without the wait the server may see only the last role.
  test("a viewer raised to editor and lowered again is closed", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const member = await joinAs(door, doc, "viewer");
    await door.setRole(member.who, doc, "editor");
    expect(await toldRole(member.socket)).toEqual([2]);
    await door.setRole(member.who, doc, "viewer");
    await refused(member.socket, 4403, "permission_denied");
    expect((await write(writer, "The others carry on")).seq).toBeGreaterThan(0);
  });

  // Item 27.
  test("a restore closes every member as a conflict, and only the new generation is taken", async () => {
    const door = open();
    const doc = await door.doc();
    const author = await enter(door, doc.owner, doc);
    await write(author, "The agreed plan");
    const before = (await door.state(doc)).generation;
    const restore = await door.checkpoint(doc);
    await write(author, "A change to take back");
    const members = [author, await joinAs(door, doc, "editor"), await joinAs(door, doc, "viewer")];
    await restore();
    for (const member of members) await refused(member.socket, 4409, "conflict");

    const stored = await door.state(doc);
    expect(stored.generation).toBeGreaterThan(before);
    expect(xmlOf(docOfState(stored.update))).toBe("<paragraph>The agreed plan</paragraph>");

    const old = await door.open(doc);
    old.auth(await door.ticket(doc.owner, doc));
    old.hello(before, Y.encodeStateVector(new Y.Doc()));
    await refused(old, 4409, "conflict");
    const fresh = await enter(door, doc.owner, doc);
    expect(fresh.generation).toBe(stored.generation);
    expect(xmlOf(fresh.doc)).toBe("<paragraph>The agreed plan</paragraph>");
  });

  test("a change that names the old generation after a restore is refused as a conflict and not stored", async () => {
    const door = open();
    const doc = await door.doc();
    const author = await enter(door, doc.owner, doc);
    await write(author, "The agreed plan");
    const restore = await door.checkpoint(doc);
    await restore();
    const fresh = await enter(door, doc.owner, doc);
    expect(fresh.generation).toBeGreaterThan(author.generation);
    fresh.socket.update(author.generation, editOf(fresh.doc, () => appendParagraph(fresh.doc, "Too late")));
    await refused(fresh.socket, 4409, "conflict");
    expect(tags(fresh.socket)).toEqual([TAG.SYNC, TAG.ERROR]);
    expect(xmlOf(docOfState((await door.state(doc)).update))).toBe("<paragraph>The agreed plan</paragraph>");
  });

  test("after a restore an empty change is acknowledged with sequence 0, and the first change with 1", async () => {
    const door = open();
    const doc = await door.doc();
    const author = await enter(door, doc.owner, doc);
    await write(author, "The agreed plan");
    const restore = await door.checkpoint(doc);
    await write(author, "A change to take back");
    await restore();
    const fresh = await enter(door, doc.owner, doc);
    fresh.socket.update(fresh.generation, EMPTY_UPDATE);
    expect(decodeAck((await fresh.socket.next(TAG.ACK)).body)).toEqual({ generation: fresh.generation, seq: 0 });
    expect((await write(fresh, "A new start")).seq).toBe(1);
  });

  test("a socket that signed in and sent no HELLO stays open through a restore", async () => {
    const door = open();
    const doc = await door.doc();
    const member = await enter(door, doc.owner, doc);
    await write(member, "The agreed plan");
    const restore = await door.checkpoint(doc);
    const waiting = await authed(door, doc.owner, doc);
    await signedIn(door, doc);
    await restore();
    await refused(member.socket, 4409, "conflict");
    const { generation } = await door.state(doc);
    expect(generation).toBeGreaterThan(member.generation);
    waiting.hello(generation, Y.encodeStateVector(new Y.Doc()));
    expect(decodeSync((await waiting.next(TAG.SYNC)).body).generation).toBe(generation);
    expect(tags(waiting)).toEqual([TAG.SYNC]);
  });

  test("an editor lowered to viewer between sign-in and HELLO joins as a viewer", async () => {
    const door = open();
    const doc = await door.doc();
    const who = await door.member(doc, "editor");
    const waiting = await authed(door, who, doc);
    await signedIn(door, doc);
    await door.setRole(who, doc, "viewer");
    await afterARecheck(door, doc);
    waiting.hello((await door.state(doc)).generation, Y.encodeStateVector(new Y.Doc()));
    expect(decodeSync((await waiting.next(TAG.SYNC)).body).role).toBe("viewer");
    expect(tags(waiting)).toEqual([TAG.SYNC]);
  });

  for (const becomes of [null, "viewer"] as const) {
    test(`an editor with a presence whose role becomes ${becomes ?? "nothing"} leaves as the editor they were`, async () => {
      const door = open();
      const doc = await door.doc();
      const peer = await enter(door, doc.owner, doc);
      const member = await joinAs(door, doc, "editor");
      member.socket.awareness({ cursor: "title" });
      const seen = await nextAwareness(peer.socket);
      await door.setRole(member.who, doc, becomes);
      await refused(member.socket, 4403, "permission_denied");
      expect(await nextAwareness(peer.socket)).toEqual({ ...seen, role: "editor", state: null });
      expect(tags(peer.socket)).toEqual([TAG.SYNC, TAG.AWARENESS, TAG.AWARENESS]);
    });
  }

  // Item 28.
  test("ending a session closes its document sockets as unauthenticated, and nobody else's", async () => {
    const door = open();
    const doc = await door.doc();
    const other = await enter(door, doc.owner, doc);
    const writer = await joinAs(door, doc, "editor");
    const second = await enter(door, writer.who, doc);
    await door.endSession(writer.who);
    await refused(writer.socket, 4401, "unauthenticated");
    await refused(second.socket, 4401, "unauthenticated");
    await write(other, "The owner is still here");
    expect(tags(other.socket)).toEqual([TAG.SYNC, TAG.ACK]);
  });
});
