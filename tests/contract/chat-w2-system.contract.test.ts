// W2-1 acceptance (PR3b): `system` messages written by the external-group routes (behaviours S1-S3).
// Runs on the server and the demo transport. The name-order check is server-only because it renames
// users with SQL, which the demo fixtures cannot do.
import { expect, setDefaultTimeout, test } from "bun:test";

import { REACTION_SET } from "../../apps/web/src/modules/chat/reactionSet.ts";
import { describeContract, expectErrorEnvelope, type ContractTarget } from "./harness.ts";
import { json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { type Conversation, getConversation, rows } from "./chat-fixtures.ts";
import { pin, react, reply } from "./chat-w2-actions.ts";
import { buzz } from "./chat-w2-buzz-actions.ts";
import {
  addMembers,
  connectContacts,
  createExternalGroup,
  displayNameOf,
  expectFieldSet,
  leaveConversation,
  removeMember,
  systemMessages,
} from "./chat-w2-pr3b-actions.ts";

setDefaultTimeout(120_000);

/** A new person in another org who is an accepted contact of `host`. */
async function contactOf(target: ContractTarget, host: Person): Promise<Person> {
  const contact = await person(target, "member", await target.fixtures.createOrg());
  await connectContacts(target, host, contact);
  return contact;
}

describeContract("chat", (target) => {
  test("S1: a system body names one or two users, then 'and N others' for more", async () => {
    const org = await orgWithRoles(target());
    const first = await contactOf(target(), org.member);
    const second = await contactOf(target(), org.member);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, []), 201);

    // The fixtures give every user the same display name, so the two names in each body match.
    const actor = await displayNameOf(target(), org.member, room.id, org.member.userId);
    expect((await addMembers(target(), org.member, room.id, { userIds: [first.userId, second.userId] })).status).toBe(200);
    const peer = await displayNameOf(target(), org.member, room.id, first.userId);
    expect((await systemMessages(target(), org.member, room.id)).at(-1)?.body).toBe(`${actor} added ${peer} and ${peer}.`);

    expect((await removeMember(target(), org.member, room.id, second.userId)).status).toBe(204);
    expect((await systemMessages(target(), org.member, room.id)).at(-1)?.body).toBe(`${actor} removed ${peer}.`);

    const crowd: Person[] = [];
    for (let i = 0; i < 5; i++) crowd.push(await contactOf(target(), org.member));
    expect((await addMembers(target(), org.member, room.id, { userIds: crowd.map((p) => p.userId) })).status).toBe(200);
    const crowded = (await systemMessages(target(), org.member, room.id)).at(-1);
    expect(crowded?.system?.userIds.length).toBe(5);
    expect(crowded?.body).toMatch(new RegExp(`^${actor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} added .+ and 2 others\\.$`));
  });

  test("S1 (server): names are sorted by lower case and then by id, and removal and leave use the same rule", async () => {
    if (target().name !== "server") return;
    const org = await orgWithRoles(target());
    await rows("UPDATE users SET display_name = $2 WHERE id = $1", org.member.userId, "Alex Morgan");
    const zed = await contactOf(target(), org.member);
    const amy = await contactOf(target(), org.member);
    await rows("UPDATE users SET display_name = $2 WHERE id = $1", zed.userId, "Zed");
    await rows("UPDATE users SET display_name = $2 WHERE id = $1", amy.userId, "amy");
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, []), 201);

    // "amy" sorts before "Zed" only when the sort ignores case.
    expect((await addMembers(target(), org.member, room.id, { userIds: [zed.userId, amy.userId] })).status).toBe(200);
    expect((await systemMessages(target(), org.member, room.id)).at(-1)?.body).toBe("Alex Morgan added amy and Zed.");

    expect((await removeMember(target(), org.member, room.id, zed.userId)).status).toBe(204);
    expect((await systemMessages(target(), org.member, room.id)).at(-1)?.body).toBe("Alex Morgan removed Zed.");

    expect((await leaveConversation(target(), amy, room.id)).status).toBe(204);
    expect((await systemMessages(target(), org.member, room.id)).at(-1)?.body).toBe("amy left.");
  });

  test("S2: a system message is unread for everyone but its actor, and can be lastMessage", async () => {
    const org = await orgWithRoles(target());
    const contact = await contactOf(target(), org.member);
    const colleague = await person(target(), "member", contact.orgId);
    const room = await json<Conversation>(
      await createExternalGroup(target(), org.member, [contact.userId, org.admin.userId]),
      201,
    );

    expect((await addMembers(target(), contact, room.id, { userIds: [colleague.userId] })).status).toBe(200);

    expect((await getConversation(target(), org.member, room.id)).unreadCount).toBe(1);
    expect((await getConversation(target(), org.admin, room.id)).unreadCount).toBe(1);
    expect((await getConversation(target(), contact, room.id)).unreadCount).toBe(0);
    const last = (await getConversation(target(), org.member, room.id)).lastMessage;
    expect(last).toMatchObject({ kind: "system" });
    expect(last?.body).toMatch(/ added /);
  });

  test("S3: a system message refuses a reaction, a pin, a reply and a buzz by its actor (409) or others (403, 400)", async () => {
    const org = await orgWithRoles(target());
    const actor = await contactOf(target(), org.member);
    const colleague = await person(target(), "member", actor.orgId);
    const room = await json<Conversation>(await createExternalGroup(target(), org.member, [actor.userId]), 201);
    expect((await addMembers(target(), actor, room.id, { userIds: [colleague.userId] })).status).toBe(200);
    const sys = (await systemMessages(target(), org.member, room.id)).at(-1);
    if (!sys) throw new Error("no system message was written");

    await expectErrorEnvelope(await react(target(), org.member, room.id, sys.id, REACTION_SET[0]), "conflict");
    await expectErrorEnvelope(await pin(target(), org.member, room.id, sys.id), "conflict");
    await expectFieldSet(await reply(target(), org.member, room.id, sys.id, "a reply to a system line"), ["/threadRootId"]);

    await expectErrorEnvelope(await buzz(target(), actor, room.id, sys.id, { recipientIds: [org.member.userId] }), "conflict");
    await expectErrorEnvelope(await buzz(target(), org.member, room.id, sys.id, { recipientIds: [actor.userId] }), "permission_denied");
  });
});
