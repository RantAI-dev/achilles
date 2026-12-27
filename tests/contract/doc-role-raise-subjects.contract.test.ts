// A grant to a user group, a chat or a guest, raised while the document is open, on the server and the
// demo. doc-sync-rows-access.contract.test.ts has the row for a member's own grant.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";

import {
  createGroup,
  type DocSocket,
  grantGroup,
  grantWithId,
  join,
  ownedDoc,
  setGrantRole,
} from "./crdt-fixtures.ts";
import { createDoc, grantsOf, launchRoom } from "./doc-from-chat-fixtures.ts";
import { DOC_SYNC, ROLE, write } from "./doc-sync-doors.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import { type Person, person } from "./org-fixtures.ts";

setDefaultTimeout(30_000);

describeContract(DOC_SYNC, (target) => {
  const opened: DocSocket[] = [];
  afterEach(async () => {
    const sockets = opened.splice(0);
    for (const socket of sockets) socket.close();
    await Promise.all(sockets.map((socket) => socket.closedWithin()));
  });

  /** `who` joins as a viewer, then the grant is raised: the same socket is told and may write. */
  async function raiseWhileOpen(t: ContractTarget, owner: Person, assetId: string, grantId: string, who: Person) {
    const joined = await join(t, who, assetId);
    opened.push(joined.socket);
    expect(joined.sync.role).toBe("viewer");
    await setGrantRole(t, owner, assetId, grantId, "editor");
    expect([...(await joined.socket.next(ROLE, 3000)).body]).toEqual([2]);
    expect((await write(joined, "Budget figures are in")).seq).toBeGreaterThan(0);
  }

  test("a member who sees the document through a user group is told of the group's raise", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const member = await person(t, "member", owner.orgId);
    const groupId = await createGroup(t, owner, [member.userId]);
    const grantId = await grantGroup(t, owner, asset.id, groupId, "viewer");
    await raiseWhileOpen(t, owner, asset.id, grantId, member);
  });

  test("a member who sees the document through a chat is told of the chat's raise", async () => {
    const t = target();
    const { creator, member, channel } = await launchRoom(t);
    const { asset } = await createDoc(t, creator, channel.id);
    const grant = (await grantsOf(t, creator, asset.id)).find((one) => one.subject.type === "conversation");
    if (!grant) throw new Error("the chat holds no grant on its document");
    await setGrantRole(t, creator, asset.id, grant.id, "viewer");
    await raiseWhileOpen(t, creator, asset.id, grant.id, member);
  });

  test("a guest with a grant by email is told of the raise", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const guest = await person(t, "guest", owner.orgId);
    const grantId = await grantWithId(t, owner, asset.id, guest, "viewer");
    await raiseWhileOpen(t, owner, asset.id, grantId, guest);
  });
});
