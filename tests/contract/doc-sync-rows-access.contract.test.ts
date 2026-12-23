// What happens to a connected member when access, the generation or the session changes, on the
// server, the demo and the client's fake room. The item numbers are those of the plan.
import { expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import { appendParagraph, docOfState, editOf, type GrantRole, TAG, xmlOf } from "./crdt-fixtures.ts";
import { enter, forEveryDoor, refused, type SyncDoc, type SyncDoor, tags, write } from "./doc-sync-doors.ts";

setDefaultTimeout(30_000);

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

  test("a commenter lowered to viewer stays connected", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const member = await joinAs(door, doc, "commenter");
    await door.setRole(member.who, doc, "viewer");
    await afterARecheck(door, doc);
    await write(writer, "Still readable");
    await member.socket.next(TAG.UPDATE);
    expect(tags(member.socket)).toEqual([TAG.SYNC, TAG.UPDATE]);
  });

  // A raise removes no permission, so no recheck runs for it: the open socket keeps the old role
  // until the periodic revalidation, and the person is an editor from the next join.
  test("a viewer raised to editor stays connected, and may write after joining again", async () => {
    const door = open();
    const doc = await door.doc();
    const writer = await enter(door, doc.owner, doc);
    const member = await joinAs(door, doc, "viewer");
    await door.setRole(member.who, doc, "editor");
    await afterARecheck(door, doc);
    await write(writer, "Draft is ready");
    await member.socket.next(TAG.UPDATE);
    expect(tags(member.socket)).toEqual([TAG.SYNC, TAG.UPDATE]);
    const again = await enter(door, member.who, doc);
    expect(again.sync.role).toBe("editor");
    await write(again, "Now I can edit");
    expect(xmlOf(docOfState((await door.state(doc)).update))).toContain("Now I can edit");
  });

  test("a viewer raised to editor is still a viewer on the socket that was open", async () => {
    const door = open();
    const doc = await door.doc();
    const member = await joinAs(door, doc, "viewer");
    await door.setRole(member.who, doc, "editor");
    member.socket.update(member.generation, editOf(member.doc, () => appendParagraph(member.doc, "Too early")));
    await refused(member.socket, 4403, "permission_denied");
    expect(xmlOf(docOfState((await door.state(doc)).update))).toBe("");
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

  test("a change of the old generation sent after a restore is not stored", async () => {
    const door = open();
    const doc = await door.doc();
    const author = await enter(door, doc.owner, doc);
    await write(author, "The agreed plan");
    const restore = await door.checkpoint(doc);
    await restore();
    author.socket.update(author.generation, editOf(author.doc, () => appendParagraph(author.doc, "Too late")));
    await refused(author.socket, 4409, "conflict");
    expect(xmlOf(docOfState((await door.state(doc)).update))).not.toContain("Too late");
  });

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
