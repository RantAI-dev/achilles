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
import { createChannel, type Conversation } from "./chat-fixtures.ts";
import { DOC_SYNC, ROLE, write } from "./doc-sync-doors.ts";
import { type ContractTarget, describeContract } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { grantConversation, oldAsset, syncOrgTuples } from "./workspace-fixtures.ts";

const TITLE = "Rencana peluncuran Q1";
const ASSETS = "/v1/workspace/assets";

interface GrantRow {
  id: string;
  subject: { type: string; id: string; displayName: string | null; email: string | null };
  role: string;
}

/** A channel of one new org, owned by `creator`, with one other member. */
async function launchRoom(
  target: ContractTarget,
  name?: string,
): Promise<{ orgId: string; creator: Person; member: Person; channel: Conversation }> {
  const orgId = await target.fixtures.createOrg();
  const creator = await person(target, "member", orgId);
  const member = await person(target, "member", orgId);
  await syncOrgTuples(target, orgId);
  return { orgId, creator, member, channel: await createChannel(target, creator, [member.userId], name) };
}

/** An existing Doc carrying the chat's Editor grant, as a chat-created Doc leaves it. */
async function docWithChatGrant(target: ContractTarget, creator: Person, conversationId: string): Promise<{ assetId: string }> {
  const asset = await oldAsset(target, creator, "doc", TITLE);
  await grantConversation(target, creator.orgId, asset.id, conversationId, "editor", creator.userId);
  return { assetId: asset.id };
}

async function grantsOf(target: ContractTarget, who: Person, assetId: string): Promise<GrantRow[]> {
  const res = await api(target, "GET", `${ASSETS}/${assetId}/grants`, { cookie: who.cookie });
  return (await json<{ data: GrantRow[] }>(res, 200)).data;
}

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
    const { assetId } = await docWithChatGrant(t, creator, channel.id);
    const grant = (await grantsOf(t, creator, assetId)).find((one) => one.subject.type === "conversation");
    if (!grant) throw new Error("the chat holds no grant on its document");
    await setGrantRole(t, creator, assetId, grant.id, "viewer");
    await raiseWhileOpen(t, creator, assetId, grant.id, member);
  });

  test("a guest with a grant by email is told of the raise", async () => {
    const t = target();
    const { owner, asset } = await ownedDoc(t);
    const guest = await person(t, "guest", owner.orgId);
    const grantId = await grantWithId(t, owner, asset.id, guest, "viewer");
    await raiseWhileOpen(t, owner, asset.id, grantId, guest);
  });
});
