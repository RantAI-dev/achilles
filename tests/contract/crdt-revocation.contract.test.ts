// Acceptance for access revocation on an open document socket: when a member loses access, or drops
// below editor, the server closes their socket (4403, after an ERROR frame) within 3 s of the HTTP
// response that took the access away, however it was taken away. Members who keep view access, and
// the other members of the room, stay connected. Numbers in the test names are the brief's cases.
// Written by the test worker before the build; do not edit to make them pass. Server target only.
import { expect, setDefaultTimeout, test } from "bun:test";

import * as Y from "../../apps/web/node_modules/yjs";
import {
  ASSETS,
  appendParagraph,
  CRDT,
  createGroup,
  decodeUpdateFrame,
  deleteGrant,
  editOf,
  GROUPS,
  grantGroup,
  grantWithId,
  join,
  type Joined,
  ownedDoc,
  setGrantRole,
  TAG,
  xmlOf,
} from "./crdt-fixtures.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, person, type Person } from "./org-fixtures.ts";
import type { Asset, Space } from "./workspace-fixtures.ts";

const SPACES = "/v1/workspace/spaces";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

/** `joined` writes `words`; the ACK proves it is still connected and still able to edit. */
async function writeAndAck(joined: Joined, words: string): Promise<void> {
  joined.socket.update(joined.generation, editOf(joined.doc, () => appendParagraph(joined.doc, words)));
  await joined.socket.next(TAG.ACK);
}

/** `editor` writes `words` (ACKed); `receiver` gets the UPDATE and now holds the text. */
async function relay(editor: Joined, receiver: Joined, words: string): Promise<void> {
  await writeAndAck(editor, words);
  const relayed = decodeUpdateFrame((await receiver.socket.next(TAG.UPDATE)).body);
  Y.applyUpdate(receiver.doc, relayed.update);
  expect(xmlOf(receiver.doc)).toContain(words);
}

/** A fresh document ticket for `who` on `assetId` is 404 not_found: they have no access left. */
async function expectNoTicket(t: ContractTarget, who: Person, assetId: string): Promise<void> {
  await expectErrorEnvelope(await api(t, "POST", `${CRDT}/${assetId}/ws-ticket`, { cookie: who.cookie }), "not_found");
}

/** Removes `who` from a user group as `caller` (204). */
async function removeGroupMember(t: ContractTarget, caller: Person, groupId: string, who: Person): Promise<void> {
  const res = await api(t, "DELETE", `${GROUPS}/${groupId}/members/${who.userId}`, { cookie: caller.cookie });
  expect(res.status).toBe(204);
}

/**
 * Joins one more viewer and returns a step that deletes its grant and waits for its 4403. Revocations are
 * handled in order, so after that step the server has also handled every revocation made before it: a
 * member that is still connected then was kept on purpose, not only not reached yet.
 */
async function witness(t: ContractTarget, owner: Person, assetId: string): Promise<() => Promise<void>> {
  const who = await person(t, "member", owner.orgId);
  const grantId = await grantWithId(t, owner, assetId, who, "viewer");
  const joined = await join(t, who, assetId);
  return async () => {
    await deleteGrant(t, owner, assetId, grantId);
    await joined.socket.expectClose(4403, 3000);
  };
}

describeContract("crdt-revocation", (target) => {
  test("1: deleting an editor's grant closes that editor 4403 within 3 s; the other editor stays and is ACKed", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const gone = await person(t, "member", owner.orgId);
    const goneGrant = await grantWithId(t, owner, asset.id, gone, "editor");
    const staying = await person(t, "member", owner.orgId);
    await grantWithId(t, owner, asset.id, staying, "editor");
    const goneJoined = await join(t, gone, asset.id);
    const stayingJoined = await join(t, staying, asset.id);

    await deleteGrant(t, owner, asset.id, goneGrant);
    await goneJoined.socket.expectClose(4403, 3000);

    await writeAndAck(stayingJoined, "still editing");
    stayingJoined.socket.close();
  });

  test("2: changing an editor's grant to viewer closes 4403 within 3 s; a new ticket joins again as viewer", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const who = await person(t, "member", owner.orgId);
    const grantId = await grantWithId(t, owner, asset.id, who, "editor");
    const joined = await join(t, who, asset.id);
    expect(joined.sync.role).toBe("editor");

    await setGrantRole(t, owner, asset.id, grantId, "viewer");
    await joined.socket.expectClose(4403, 3000);

    // join asks for a fresh ticket first (201) and reads the state as a viewer.
    const rejoined = await join(t, who, asset.id);
    expect(rejoined.sync.role).toBe("viewer");
    rejoined.socket.close();
  });

  test("3: deleting a viewer's grant closes 4403 within 3 s, and a new ticket is 404 not_found", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const who = await person(t, "member", owner.orgId);
    const grantId = await grantWithId(t, owner, asset.id, who, "viewer");
    const joined = await join(t, who, asset.id);

    await deleteGrant(t, owner, asset.id, grantId);
    await joined.socket.expectClose(4403, 3000);
    await expectNoTicket(t, who, asset.id);
  });

  test("4: losing a commenter grant while keeping viewer access through a group grant stays connected", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const commenter = await person(t, "member", owner.orgId);
    const groupId = await createGroup(t, owner, [commenter.userId]);
    await grantGroup(t, owner, asset.id, groupId, "viewer");
    const commenterGrant = await grantWithId(t, owner, asset.id, commenter, "commenter");
    const editorWho = await person(t, "member", owner.orgId);
    await grantWithId(t, owner, asset.id, editorWho, "editor");
    const editor = await join(t, editorWho, asset.id);
    const joined = await join(t, commenter, asset.id);
    expect(joined.sync.role).toBe("commenter");
    const revocationsHandled = await witness(t, owner, asset.id);

    await deleteGrant(t, owner, asset.id, commenterGrant);
    await revocationsHandled();
    // Still connected is proved by the editor's next update reaching it, not by a wait.
    await relay(editor, joined, "after the downgrade");
    editor.socket.close();
    joined.socket.close();
  });

  test("5: removing the only editor through a user group from the group closes 4403 within 3 s; the other group editor stays", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const gone = await person(t, "member", owner.orgId);
    const staying = await person(t, "member", owner.orgId);
    const groupId = await createGroup(t, owner, [gone.userId, staying.userId]);
    await grantGroup(t, owner, asset.id, groupId, "editor");
    const goneJoined = await join(t, gone, asset.id);
    const stayingJoined = await join(t, staying, asset.id);

    await removeGroupMember(t, owner, groupId, gone);
    await goneJoined.socket.expectClose(4403, 3000);
    await expectNoTicket(t, gone, asset.id);

    await writeAndAck(stayingJoined, "group editor remains");
    stayingJoined.socket.close();
  });

  test("6: deleting the group's grant closes every member who had access only through it 4403 within 3 s", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const gone = await person(t, "member", owner.orgId);
    const alsoGone = await person(t, "member", owner.orgId);
    const groupId = await createGroup(t, owner, [gone.userId, alsoGone.userId]);
    const groupGrant = await grantGroup(t, owner, asset.id, groupId, "editor");
    const goneJoined = await join(t, gone, asset.id);
    const alsoGoneJoined = await join(t, alsoGone, asset.id);

    await deleteGrant(t, owner, asset.id, groupGrant);
    await Promise.all([goneJoined.socket.expectClose(4403, 3000), alsoGoneJoined.socket.expectClose(4403, 3000)]);
    await expectNoTicket(t, gone, asset.id);
  });

  test("7: removing a person from the private Space closes their socket on the Space document 4403; their socket on their own-grant document stays", async () => {
    const t = target();
    const { owner, asset: otherDoc } = await ownedDoc(t);
    const who = await person(t, "member", owner.orgId);
    const space = await json<Space>(
      await api(t, "POST", SPACES, {
        cookie: owner.cookie,
        body: {
          name: "Board prep",
          visibility: "private",
          defaultAccess: "view",
          managerIds: [owner.userId],
          memberIds: [who.userId],
        },
      }),
      201,
    );
    const spaceDoc = await json<Asset>(
      await api(t, "POST", ASSETS, { cookie: owner.cookie, body: { kind: "doc", title: "Space plan", spaceId: space.id } }),
      201,
    );
    await grantWithId(t, owner, otherDoc.id, who, "viewer");
    const editorWho = await person(t, "member", owner.orgId);
    await grantWithId(t, owner, otherDoc.id, editorWho, "editor");
    const spaceJoined = await join(t, who, spaceDoc.id);
    expect(spaceJoined.sync.role).toBe("viewer");
    const otherJoined = await join(t, who, otherDoc.id);
    const editor = await join(t, editorWho, otherDoc.id);

    const removed = await api(t, "DELETE", `${SPACES}/${space.id}/members/${who.userId}`, { cookie: owner.cookie });
    expect(removed.status).toBe(204);
    await spaceJoined.socket.expectClose(4403, 3000);
    await expectNoTicket(t, who, spaceDoc.id);

    await relay(editor, otherJoined, "other document lives");
    editor.socket.close();
    otherJoined.socket.close();
  });

  test("8: a viewer given the editor role stays connected", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const who = await person(t, "member", owner.orgId);
    const grantId = await grantWithId(t, owner, asset.id, who, "viewer");
    const editorWho = await person(t, "member", owner.orgId);
    await grantWithId(t, owner, asset.id, editorWho, "editor");
    const editor = await join(t, editorWho, asset.id);
    const joined = await join(t, who, asset.id);
    expect(joined.sync.role).toBe("viewer");
    const revocationsHandled = await witness(t, owner, asset.id);

    await setGrantRole(t, owner, asset.id, grantId, "editor");
    await revocationsHandled();
    // Still connected is proved by the editor's next update reaching it, not by a wait.
    await relay(editor, joined, "promoted and present");
    editor.socket.close();
    joined.socket.close();
  });

  test("9: a revocation in one organization does not touch a room of another organization", async () => {
    const t = target();
    const { owner: firstOwner, asset: firstAsset } = await ownedDoc(t);
    const gone = await person(t, "member", firstOwner.orgId);
    const goneGrant = await grantWithId(t, firstOwner, firstAsset.id, gone, "editor");
    const goneJoined = await join(t, gone, firstAsset.id);

    const { owner: secondOwner, asset: secondAsset } = await ownedDoc(t);
    const editorWho = await person(t, "member", secondOwner.orgId);
    await grantWithId(t, secondOwner, secondAsset.id, editorWho, "editor");
    const editor = await join(t, editorWho, secondAsset.id);
    const ownerJoined = await join(t, secondOwner, secondAsset.id);

    await deleteGrant(t, firstOwner, firstAsset.id, goneGrant);
    await goneJoined.socket.expectClose(4403, 3000);

    await relay(editor, ownerJoined, "other organization edits");
    editor.socket.close();
    ownerJoined.socket.close();
  });
});
