// Acceptance: a Doc created from a chat. Written before the build; do not edit to make the suite pass.
import { expect, test } from "bun:test";

import { dissolve, assignOwner, restore } from "./chat-w2-dissolve-actions.ts";
import { addMembers, cardAction, createExternalGroup, leaveConversation, removeMember } from "./chat-w2-pr3b-actions.ts";
import { type Conversation, createChannel, externalPair, key, type Message, openDm } from "./chat-fixtures.ts";
import { join, setGrantRole, deleteGrant } from "./crdt-fixtures.ts";
import { createThread, send, threadInput, docsPath } from "./doc-comments-fixtures.ts";
import {
  ASSETS,
  createDoc,
  docCards,
  expectNoAccess,
  getAsset,
  grantsOf,
  launchRoom,
  type Room,
  roleOf,
  TITLE,
} from "./doc-from-chat-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, auditActions, deactivateInDb, json, person } from "./org-fixtures.ts";
import { editSpace } from "./workspace-files-fixtures.ts";
import { type Asset, syncOrgTuples } from "./workspace-fixtures.ts";

describeContract("workspace-sharing", (target) => {
  test("a member creates a Doc: it is theirs in My Drive and the other member edits and comments", async () => {
    const { orgId, creator, member, channel } = await launchRoom(target());
    const made = await createDoc(target(), creator, channel.id);

    expect(made).toMatchObject({ membersWithAccess: 1, membersWithoutAccess: 0 });
    expect(made.asset).toMatchObject({ kind: "doc", title: TITLE, space: null, owner: { id: creator.userId } });
    expect(made.asset.access.role).toBe("owner");
    expect(await roleOf(target(), member, made.asset.id)).toBe("editor");
    await createThread(target(), member, made.asset.id);
    expect(await auditActions(target(), orgId)).toContain("workspace.asset_shared");
  });

  test("a person who joins the chat later gets Editor", async () => {
    const { orgId, creator, channel } = await launchRoom(target());
    const { asset } = await createDoc(target(), creator, channel.id);
    const joiner = await person(target(), "member", orgId);
    await expectNoAccess(target(), joiner, asset.id);

    expect((await addMembers(target(), creator, channel.id, { userIds: [joiner.userId] })).status).toBeLessThan(300);
    expect(await roleOf(target(), joiner, asset.id)).toBe("editor");
  });

  const departures: Record<string, (room: Room) => Promise<Response>> = {
    "leaving the chat": ({ member, channel }) => leaveConversation(target(), member, channel.id),
    "being removed from the chat": ({ creator, member, channel }) =>
      removeMember(target(), creator, channel.id, member.userId),
    "the chat being dissolved": ({ creator, channel }) => dissolve(target(), creator, channel.id),
  };
  for (const [name, depart] of Object.entries(departures)) {
    test(`${name} takes the Doc away at once`, async () => {
      const room = await launchRoom(target());
      const { asset } = await createDoc(target(), room.creator, room.channel.id);
      expect(await roleOf(target(), room.member, asset.id)).toBe("editor");

      expect((await depart(room)).status).toBe(204);
      await expectNoAccess(target(), room.member, asset.id);
      const comment = await send(target(), room.member, "POST", docsPath(asset.id, "/comment-threads"), threadInput());
      await expectErrorEnvelope(comment, "not_found");
      expect(await roleOf(target(), room.creator, asset.id)).toBe("owner");
    });
  }

  test("a dissolved chat restored with a new owner gives that person the Doc", async () => {
    const { orgId, creator, member, channel } = await launchRoom(target());
    const { asset } = await createDoc(target(), creator, channel.id);
    const admin = await person(target(), "admin", orgId);
    const successor = await person(target(), "member", orgId);
    expect((await dissolve(target(), creator, channel.id)).status).toBe(204);
    expect((await restore(target(), admin, channel.id)).status).toBe(204);
    expect((await assignOwner(target(), admin, channel.id, { userId: successor.userId })).status).toBe(204);

    expect(await roleOf(target(), successor, asset.id)).toBe("editor");
    await expectNoAccess(target(), member, asset.id);
  });

  test("archiving the chat changes nothing about access", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { asset } = await createDoc(target(), creator, channel.id);
    const archived = await api(target(), "POST", `/v1/conversations/${channel.id}/archive`, { cookie: creator.cookie });
    expect(archived.status).toBeLessThan(300);

    expect(await roleOf(target(), member, asset.id)).toBe("editor");
    await createThread(target(), member, asset.id);
  });

  test("guests and deactivated people are not counted in, and a guest gets 404", async () => {
    const { orgId, creator, member } = await launchRoom(target());
    const guest = await person(target(), "guest", orgId);
    const gone = await person(target(), "member", orgId);
    const channel = await createChannel(target(), creator, [member.userId, guest.userId, gone.userId]);
    await deactivateInDb(target(), orgId, gone.userId);

    const made = await createDoc(target(), creator, channel.id);
    expect(made).toMatchObject({ membersWithAccess: 1, membersWithoutAccess: 1 });
    await expectNoAccess(target(), guest, made.asset.id);
  });

  test("people of another organization in an external group are counted out and get 404", async () => {
    const [host, outsider] = await externalPair(target());
    const colleague = await person(target(), "member", host.orgId);
    const res = await createExternalGroup(target(), host, [colleague.userId, outsider.userId]);
    const group = await json<Conversation>(res, 201);

    const made = await createDoc(target(), host, group.id);
    expect(made).toMatchObject({ membersWithAccess: 1, membersWithoutAccess: 1 });
    expect(await roleOf(target(), colleague, made.asset.id)).toBe("editor");
    await expectNoAccess(target(), outsider, made.asset.id);
  });

  test("a direct message makes a Doc for the two people, and its grant has no name", async () => {
    const { creator, member } = await launchRoom(target());
    const dm = await json<Conversation>(await openDm(target(), creator, "dm", member.userId), 201);

    const made = await createDoc(target(), creator, dm.id);
    expect(made).toMatchObject({ membersWithAccess: 1, membersWithoutAccess: 0 });
    expect(await roleOf(target(), member, made.asset.id)).toBe("editor");
    const [only] = await grantsOf(target(), creator, made.asset.id);
    expect(only.subject).toMatchObject({ type: "conversation", id: dm.id, displayName: null });
  });

  test("the chat gets one card that opens the Doc, and no client can post that card type", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { asset } = await createDoc(target(), creator, channel.id);

    const cards = await docCards(target(), member, channel.id);
    expect(cards.length).toBe(1);
    const card = cards[0].card;
    expect(cards[0].senderId).toBe(creator.userId);
    expect(card?.title).toBe(TITLE);
    expect(card?.text).toContain("Contract User");
    expect(card?.actions.map((a) => [a.id, a.value])).toEqual([["open", { assetId: asset.id }]]);

    const acted = await cardAction(target(), member, channel.id, cards[0].id, { actionId: "open", value: { assetId: asset.id } });
    expect(acted.status).toBe(200);
    const after = await docCards(target(), member, channel.id);
    expect(after.map((m: Message) => [m.id, m.rev])).toEqual([[cards[0].id, cards[0].rev]]);

    const body = { cardType: "docs.document", input: { assetId: asset.id } };
    const forged = await send(target(), member, "POST", `/v1/conversations/${channel.id}/cards`, body, key());
    await expectErrorEnvelope(forged, "invalid_request");
  });

  test("the grant list names the chat to a member of it and to nobody else", async () => {
    const { orgId, creator, member, channel } = await launchRoom(target(), "Tim rilis seluler");
    const { asset } = await createDoc(target(), creator, channel.id);
    const reviewer = await person(target(), "member", orgId);
    // Only people who may share read the list. In a Space that everybody edits, all three may.
    const admin = await person(target(), "admin", orgId);
    await syncOrgTuples(target(), orgId);
    const { id: spaceId } = await editSpace(target(), admin);
    const move = { cookie: creator.cookie, body: { spaceId } };
    await json(await api(target(), "POST", `${ASSETS}/${asset.id}/move`, move), 200);

    const forReader = async (who: typeof creator) =>
      (await grantsOf(target(), who, asset.id)).find((g) => g.subject.type === "conversation");
    for (const who of [creator, member]) {
      expect(await forReader(who)).toMatchObject({
        role: "editor",
        subject: { id: channel.id, displayName: "Tim rilis seluler", email: null },
      });
    }
    expect((await forReader(reviewer))?.subject).toMatchObject({ id: channel.id, displayName: null });
  });

  test("the owner lowers and then removes the chat's role", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const { asset } = await createDoc(target(), creator, channel.id);
    const [chatGrant] = await grantsOf(target(), creator, asset.id);

    await setGrantRole(target(), creator, asset.id, chatGrant.id, "commenter");
    expect(await roleOf(target(), member, asset.id)).toBe("commenter");
    await deleteGrant(target(), creator, asset.id, chatGrant.id);
    await expectNoAccess(target(), member, asset.id);
    expect(await grantsOf(target(), creator, asset.id)).toEqual([]);
    const own = await json<Asset>(await getAsset(target(), creator, asset.id), 200);
    expect(own.access.role).toBe("owner");
    expect((await api(target(), "GET", `${ASSETS}/${asset.id}`, { cookie: creator.cookie })).status).toBe(200);
  });
});

// Server only: the demo transport has no document socket.
describeContract("crdt-revocation", (target) => {
  const departures: Record<string, (room: Room) => Promise<Response>> = {
    leaves: ({ member, channel }) => leaveConversation(target(), member, channel.id),
    "is removed": ({ creator, member, channel }) => removeMember(target(), creator, channel.id, member.userId),
    "loses the chat to dissolving": ({ creator, channel }) => dissolve(target(), creator, channel.id),
  };
  for (const [name, depart] of Object.entries(departures)) {
    test(`an open document socket of a member who ${name} closes with 4403`, async () => {
      const room = await launchRoom(target());
      const { asset } = await createDoc(target(), room.creator, room.channel.id);
      const theirs = await join(target(), room.member, asset.id);
      const own = await join(target(), room.creator, asset.id);
      try {
        expect((await depart(room)).status).toBe(204);
        await theirs.socket.expectClose(4403, 3000);
        await expect(own.socket.closedWithin(500)).rejects.toThrow("still open");
      } finally {
        theirs.socket.close();
        own.socket.close();
      }
    });
  }
});
