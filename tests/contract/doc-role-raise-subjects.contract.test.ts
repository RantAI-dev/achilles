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
import { createChannel, type Conversation, openDm } from "./chat-fixtures.ts";
import { addMembers, leaveConversation, removeMember } from "./chat-w2-pr3b-actions.ts";
import { assignOwner, dissolve, restore as restoreConversation } from "./chat-w2-dissolve-actions.ts";
import { createThread, docsPath, send, threadInput } from "./doc-comments-fixtures.ts";
import { DOC_SYNC, ROLE, write } from "./doc-sync-doors.ts";
import { type ContractTarget, describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";
import { editSpace } from "./workspace-files-fixtures.ts";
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
async function docWithChatGrant(
  target: ContractTarget,
  creator: Person,
  conversationId: string,
  spaceId?: string,
): Promise<{ assetId: string }> {
  const asset = await oldAsset(target, creator, "doc", TITLE, spaceId);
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

// Server only: `doc-conversation-grants` is not a migrated module, so the demo half never
// registers these. The grant is minted behind the API (SQL on this door), so they hold for a
// document that already exists and carries the chat's grant.
describeContract("doc-conversation-grants", (target) => {
  async function roleOf(who: Person, assetId: string): Promise<string> {
    return (await json<{ access: { role: string } }>(await api(target(), "GET", `${ASSETS}/${assetId}`, { cookie: who.cookie }), 200)).access.role;
  }

  async function expectNoAccess(who: Person, assetId: string): Promise<void> {
    await expectErrorEnvelope(await api(target(), "GET", `${ASSETS}/${assetId}`, { cookie: who.cookie }), "not_found");
  }

  test("a person who joins the chat later reads the document as editor", async () => {
    const { orgId, creator, channel } = await launchRoom(target());
    const joiner = await person(target(), "member", orgId);
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    await expectNoAccess(joiner, assetId);

    expect((await addMembers(target(), creator, channel.id, { userIds: [joiner.userId] })).status).toBeLessThan(300);
    expect(await roleOf(joiner, assetId)).toBe("editor");
  });

  test("leaving the chat takes the document away at once", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    expect(await roleOf(member, assetId)).toBe("editor");

    expect((await leaveConversation(target(), member, channel.id)).status).toBe(204);
    await expectNoAccess(member, assetId);
    await expectErrorEnvelope(
      await send(target(), member, "POST", docsPath(assetId, "/comment-threads"), threadInput()),
      "not_found",
    );
    expect(await roleOf(creator, assetId)).toBe("owner");
  });

  test("being removed from the chat takes the document away at once", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    expect(await roleOf(member, assetId)).toBe("editor");

    expect((await removeMember(target(), creator, channel.id, member.userId)).status).toBe(204);
    await expectNoAccess(member, assetId);
    expect(await roleOf(creator, assetId)).toBe("owner");
  });

  test("the chat being dissolved takes the document away at once", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    expect(await roleOf(member, assetId)).toBe("editor");

    expect((await dissolve(target(), creator, channel.id)).status).toBe(204);
    await expectNoAccess(member, assetId);
    expect(await roleOf(creator, assetId)).toBe("owner");
  });

  test("a dissolved chat restored with a new owner gives that person the document", async () => {
    const { orgId, creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    const admin = await person(target(), "admin", orgId);
    const successor = await person(target(), "member", orgId);
    expect((await dissolve(target(), creator, channel.id)).status).toBe(204);
    expect((await restoreConversation(target(), admin, channel.id)).status).toBe(204);
    expect((await assignOwner(target(), admin, channel.id, { userId: successor.userId })).status).toBe(204);

    expect(await roleOf(successor, assetId)).toBe("editor");
    await expectNoAccess(member, assetId);
  });

  test("archiving the chat changes nothing about access", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    const archived = await api(target(), "POST", `/v1/conversations/${channel.id}/archive`, { cookie: creator.cookie });
    expect(archived.status).toBeLessThan(300);

    expect(await roleOf(member, assetId)).toBe("editor");
    await createThread(target(), member, assetId);
  });

  test("the grant list names the chat to a member of it and to nobody else, and a DM grant has no name", async () => {
    const { orgId, creator, member, channel } = await launchRoom(target(), "Tim rilis seluler");
    const reviewer = await person(target(), "member", orgId);
    // Only people who may share read the list. In a Space that everybody edits, all three may.
    const admin = await person(target(), "admin", orgId);
    await syncOrgTuples(target(), orgId);
    const { id: spaceId } = await editSpace(target(), admin);
    const { assetId } = await docWithChatGrant(target(), creator, channel.id, spaceId);

    const forReader = async (who: Person) => (await grantsOf(target(), who, assetId)).find((g) => g.subject.type === "conversation");
    for (const who of [creator, member]) {
      expect(await forReader(who)).toMatchObject({
        role: "editor",
        subject: { id: channel.id, displayName: "Tim rilis seluler", email: null },
      });
    }
    expect((await forReader(reviewer))?.subject).toMatchObject({ id: channel.id, displayName: null });

    const dm = await json<Conversation>(await openDm(target(), creator, "dm", member.userId), 201);
    const dmDoc = await docWithChatGrant(target(), creator, dm.id);
    const dmGrant = (await grantsOf(target(), creator, dmDoc.assetId)).find((g) => g.subject.type === "conversation");
    expect(dmGrant?.subject).toMatchObject({ type: "conversation", id: dm.id, displayName: null });
  });

  test("leaving the chat closes the member's document socket with 4403", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    const joined = await join(target(), member, assetId);
    try {
      expect(joined.sync.role).toBe("editor");
      expect((await leaveConversation(target(), member, channel.id)).status).toBe(204);
      await joined.socket.expectClose(4403, 3000);
    } finally {
      joined.socket.close();
    }
  });

  test("being removed from the chat closes the member's document socket with 4403", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    const joined = await join(target(), member, assetId);
    try {
      expect(joined.sync.role).toBe("editor");
      expect((await removeMember(target(), creator, channel.id, member.userId)).status).toBe(204);
      await joined.socket.expectClose(4403, 3000);
    } finally {
      joined.socket.close();
    }
  });

  test("dissolving the chat closes the member's document socket with 4403", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { assetId } = await docWithChatGrant(target(), creator, channel.id);
    const joined = await join(target(), member, assetId);
    try {
      expect(joined.sync.role).toBe("editor");
      expect((await dissolve(target(), creator, channel.id)).status).toBe(204);
      await joined.socket.expectClose(4403, 3000);
    } finally {
      joined.socket.close();
    }
  });
});
