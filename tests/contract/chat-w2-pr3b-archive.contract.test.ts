// W2-1 PR3b with W2-10: an archived group refuses the PR3b write paths (new card, card action, add to
// an external group) with 409 conversation_archived, after the 400s, the 404 and a replay. Runs on
// the server and the demo transport. Written before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Conversation, createChannel, key, type Message } from "./chat-fixtures.ts";
import {
  addMembers,
  cardAction,
  closePoll,
  connectContacts,
  createExternalGroup,
  pollBody,
  pollOk,
  postCard,
  vote,
  voteCount,
} from "./chat-w2-pr3b-actions.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  const archive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
  const unarchive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/unarchive`, { cookie: who.cookie });

  test("X1: an archived group refuses a new card with 409; a replay of a card sent before the archive still answers", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const k = key();
    const first = await json<Message>(await postCard(target(), org.member, room.id, pollBody("Before", ["A", "B"]), k), 201);

    expect((await archive(org.member, room.id)).status).toBe(204);
    await expectErrorEnvelope(await postCard(target(), org.member, room.id, pollBody("After", ["A", "B"])), "conversation_archived");
    // A 400 still comes first.
    expect((await postCard(target(), org.member, room.id, pollBody("Bad", ["A"]))).status).toBe(400);
    const replay = await json<Message>(await postCard(target(), org.member, room.id, pollBody("Before", ["A", "B"]), k), 201);
    expect(replay.id).toBe(first.id);

    expect((await unarchive(org.member, room.id)).status).toBe(204);
    expect((await postCard(target(), org.member, room.id, pollBody("Again", ["A", "B"]))).status).toBe(201);
  });

  test("X2: an archived group refuses a vote and a close with 409 and the card stays as it was", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const card = await pollOk(target(), org.member, room.id, "Pick", ["A", "B"]);

    expect((await archive(org.member, room.id)).status).toBe(204);
    await expectErrorEnvelope(await vote(target(), org.admin, room.id, card, "A"), "conversation_archived");
    await expectErrorEnvelope(await closePoll(target(), org.member, room.id, card.id), "conversation_archived");
    // The archive check runs before the handler: a non-author close is 409, not the handler's 403.
    await expectErrorEnvelope(await closePoll(target(), org.admin, room.id, card.id), "conversation_archived");
    // An unknown action is still a 400 before the archive check.
    expect((await cardAction(target(), org.admin, room.id, card.id, { actionId: "nope" })).status).toBe(400);

    expect((await unarchive(org.member, room.id)).status).toBe(204);
    const voted = await json<Message>(await vote(target(), org.admin, room.id, card, "A"), 200);
    // The refused vote and close left no trace: this is the first change.
    expect(voted.rev).toBe(card.rev + 1);
    expect(voteCount(voted, "A")).toBe("1");
  });

  test("X3: an archived external group refuses an add with 409, after the 400 for a bad id", async () => {
    const org = await orgWithRoles(target());
    const contact = await person(target(), "member", await target().fixtures.createOrg());
    const colleague = await person(target(), "member", org.orgId);
    await connectContacts(target(), org.member, contact);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [contact.userId]), 201);

    expect((await archive(org.member, room.id)).status).toBe(204);
    expect((await addMembers(target(), org.member, room.id, { userIds: ["not-a-uuid"] })).status).toBe(400);
    await expectErrorEnvelope(await addMembers(target(), org.member, room.id, { userIds: [colleague.userId] }), "conversation_archived");

    expect((await unarchive(org.member, room.id)).status).toBe(204);
    expect((await addMembers(target(), org.member, room.id, { userIds: [colleague.userId] })).status).toBe(200);
  });
});
