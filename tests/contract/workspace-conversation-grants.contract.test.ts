// Access through a chat's grant on a document that already exists: joining, leaving, being
// removed, dissolution, restoration with a new owner, archiving, and the grant list itself.
import { expect, setDefaultTimeout, test } from "bun:test";

import { createChannel, type Conversation, openDm } from "./chat-fixtures.ts";
import { addMembers, leaveConversation, removeMember } from "./chat-w2-pr3b-actions.ts";
import { assignOwner, dissolve, restore as restoreConversation } from "./chat-w2-dissolve-actions.ts";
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
});
