// W2-12 review fixes: a group mention is dropped (plain text, no hint, no notification) when the
// sender cannot see the group, and the request is validated and replayed by the ids the client sent.
// Runs on the server and the demo transport. Assertions use status and error code, not message text.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, deactivateInDb, invitedPerson, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, key, messagesPage, type Message, type Page, say, send } from "./chat-fixtures.ts";
import { listAllNotifications, settle } from "./notify-fixtures.ts";

setDefaultTimeout(60_000);

interface SentMessage extends Message {
  mentionGroupIds: string[];
  groupMentionNotices?: { groupId: string; notInConversation: number }[];
}

async function createGroup(
  target: Parameters<typeof api>[0],
  owner: Person,
  memberIds: string[],
): Promise<string> {
  const res = await api(target, "POST", "/v1/user-groups", {
    cookie: owner.cookie,
    body: {
      handle: `grp-${Bun.randomUUIDv7().replaceAll("-", "").slice(-10)}`,
      name: "reviewers",
      description: "",
      memberIds,
    },
  });
  return (await json<{ id: string }>(res, 201)).id;
}

/** Field and code pairs of an invalid_request response, sorted for a stable comparison. */
async function fieldCodes(res: Response): Promise<string[]> {
  const body = await expectErrorEnvelope(res, "invalid_request");
  return (body.error.errors ?? []).map((e) => `${e.field} ${e.code}`).sort();
}

describeContract("chat", (target) => {
  test("G1: a group from another org, a deleted group and a guest sender each send as plain text with no notice and no notification", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.guest.userId]);

    const foreignGroup = await createGroup(target(), other.owner, [other.admin.userId]);
    const deletedGroup = await createGroup(target(), org.owner, [org.admin.userId]);
    const del = await api(target(), "DELETE", `/v1/user-groups/${deletedGroup}`, { cookie: org.owner.cookie });
    expect(del.status).toBeLessThan(300);
    const visibleToGuestGroup = await createGroup(target(), org.owner, [org.admin.userId]);

    const cases: { who: Person; groupId: string; body: string }[] = [
      { who: org.member, groupId: foreignGroup, body: "@reviewers foreign" },
      { who: org.member, groupId: deletedGroup, body: "@reviewers deleted" },
      { who: org.guest, groupId: visibleToGuestGroup, body: "@reviewers from a guest" },
    ];
    for (const c of cases) {
      const res = await send(target(), c.who, room.id, { body: c.body, mentionGroupIds: [c.groupId] });
      expect(res.status).toBe(201);
      const msg = (await res.json()) as SentMessage;
      expect(msg.mentionGroupIds).toEqual([]);
      expect(msg.groupMentionNotices ?? []).toEqual([]);
    }

    await settle(target());
    expect(await listAllNotifications(target(), org.admin)).toEqual([]);
    expect(await listAllNotifications(target(), other.admin)).toEqual([]);
  });

  test("G2: more than ten groups is too_many on /mentionGroupIds, and a malformed id is invalid on its index", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);

    const tooMany = await send(target(), org.member, room.id, {
      body: "crowd",
      mentionGroupIds: Array.from({ length: 11 }, () => Bun.randomUUIDv7()),
    });
    expect(await fieldCodes(tooMany)).toEqual(["/mentionGroupIds too_many"]);

    const badIndex = await send(target(), org.member, room.id, {
      body: "bad item",
      mentionGroupIds: [Bun.randomUUIDv7(), "not-a-uuid"],
    });
    expect(await fieldCodes(badIndex)).toEqual(["/mentionGroupIds/1 invalid"]);

    const wrongType = await send(target(), org.member, room.id, { body: "wrong", mentionGroupIds: "x" });
    expect(await fieldCodes(wrongType)).toEqual(["/mentionGroupIds invalid"]);
  });

  test("G3: a replay after the group is deleted returns the first response, not a conflict", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const group = await createGroup(target(), org.owner, [org.admin.userId]);
    const idempotencyKey = key();
    const body = { body: "@reviewers ship it", mentionGroupIds: [group] };

    const first = await send(target(), org.member, room.id, body, idempotencyKey);
    expect(first.status).toBe(201);
    const firstMsg = (await first.json()) as SentMessage;
    expect(firstMsg.mentionGroupIds).toEqual([group]);

    const del = await api(target(), "DELETE", `/v1/user-groups/${group}`, { cookie: org.owner.cookie });
    expect(del.status).toBeLessThan(300);

    const replay = await send(target(), org.member, room.id, body, idempotencyKey);
    expect(replay.status).toBe(201);
    const replayMsg = (await replay.json()) as SentMessage;
    expect(replayMsg.id).toBe(firstMsg.id);
    expect(replayMsg.mentionGroupIds).toEqual([group]);
  });

  test("G5: a repeated mentionGroupIds entry is 400 duplicate on its index and nothing is stored", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const group = await createGroup(target(), org.owner, [org.admin.userId]);

    const dup = await send(target(), org.member, room.id, {
      body: "@reviewers twice",
      mentionGroupIds: [group, Bun.randomUUIDv7(), group],
    });
    expect(await fieldCodes(dup)).toEqual(["/mentionGroupIds/2 duplicate"]);

    // The rejected send wrote no message: the list is empty, and only the later send appears.
    const listed = await messagesPage(target(), org.member, room.id);
    expect(listed.status).toBe(200);
    const page = (await listed.json()) as Page<Message>;
    expect(page.data).toEqual([]);
    const after = await say(target(), org.member, room.id, "after the rejected send");
    const afterPage = (await (await messagesPage(target(), org.member, room.id)).json()) as Page<Message>;
    expect(afterPage.data.map((m) => m.id)).toEqual([after.id]);
  });

  test("G6: a replay returns the first response's groupMentionNotices, on both doors", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const outsider = await person(target(), "member", org.orgId);
    const group = await createGroup(target(), org.owner, [org.admin.userId, outsider.userId]);
    const idempotencyKey = key();
    const body = { body: "@reviewers standup", mentionGroupIds: [group] };

    const first = await send(target(), org.member, room.id, body, idempotencyKey);
    expect(first.status).toBe(201);
    const firstMsg = (await first.json()) as SentMessage;
    expect(firstMsg.groupMentionNotices).toEqual([{ groupId: group, notInConversation: 1 }]);

    const replay = await send(target(), org.member, room.id, body, idempotencyKey);
    expect(replay.status).toBe(201);
    const replayMsg = (await replay.json()) as SentMessage;
    expect(replayMsg.id).toBe(firstMsg.id);
    expect(replayMsg.groupMentionNotices).toEqual([{ groupId: group, notInConversation: 1 }]);
  });

  test("G7: an invited or deactivated group member is not counted in the hint", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const active = await person(target(), "member", org.orgId);
    const invited = await invitedPerson(target(), org.orgId, "member");
    const deactivated = await person(target(), "member", org.orgId);
    const group = await createGroup(target(), org.owner, [
      org.admin.userId,
      active.userId,
      invited.userId,
      deactivated.userId,
    ]);
    await deactivateInDb(target(), org.orgId, deactivated.userId);

    const res = await send(target(), org.member, room.id, { body: "@reviewers who is here", mentionGroupIds: [group] });
    expect(res.status).toBe(201);
    const msg = (await res.json()) as SentMessage;
    // Only the active member outside the room is counted; the invited and deactivated ones are not.
    expect(msg.groupMentionNotices).toEqual([{ groupId: group, notInConversation: 1 }]);
  });

  test("G4: the same key with a different group list is still a conflict", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const first = await createGroup(target(), org.owner, [org.admin.userId]);
    const second = await createGroup(target(), org.owner, [org.admin.userId]);
    const idempotencyKey = key();

    const sent = await send(target(), org.member, room.id, { body: "@reviewers", mentionGroupIds: [first] }, idempotencyKey);
    expect(sent.status).toBe(201);
    const other = await send(target(), org.member, room.id, { body: "@reviewers", mentionGroupIds: [second] }, idempotencyKey);
    expect(other.status).toBe(409);
    await expectErrorEnvelope(other, "conflict");
  });
});
