// W2-1 PR3a with W2-2: a real mention and a real buzz become chat_mention and chat_buzz
// notifications in both doors (the W2-2 suite writes these rows by SQL, server only).
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { orgWithRoles } from "./org-fixtures.ts";
import { createChannel, say } from "./chat-fixtures.ts";
import { buzzOk, sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { listAllNotifications, settle, waitForNotifications } from "./notify-fixtures.ts";
import { api } from "./org-fixtures.ts";

setDefaultTimeout(60_000);

describeContract("notifications", (target) => {
  test("N1: a mention and a buzz notify only their recipients, with the message as target", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId]);

    const sent = await sendWithMentions(target(), org.member, room.id, {
      body: "@Admin please review",
      mentionUserIds: [org.admin.userId],
    });
    expect(sent.status).toBe(201);
    const mentioned = (await sent.json()) as { id: string };

    const plain = await say(target(), org.member, room.id, "ship it today");
    await buzzOk(target(), org.member, room.id, plain.id, { recipientIds: [org.admin.userId] });

    const list = await waitForNotifications(target(), org.admin, (l) => l.length === 2);
    expect(list.find((n) => n.kind === "chat_mention")).toMatchObject({
      actorId: org.member.userId,
      target: { type: "message", id: mentioned.id, parentId: room.id },
      preview: "@Admin please review",
    });
    expect(list.find((n) => n.kind === "chat_buzz")).toMatchObject({
      actorId: org.member.userId,
      target: { type: "message", id: plain.id, parentId: room.id },
      preview: "ship it today",
    });

    await settle(target());
    expect(await listAllNotifications(target(), org.owner)).toEqual([]);
    expect(await listAllNotifications(target(), org.member)).toEqual([]);
  });

  test("N2: a group mention notifies the group members in the conversation and hints the rest", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    // The owner belongs to the group but not to the room, so the sender hint counts one member.
    const groupRes = await api(target(), "POST", "/v1/user-groups", {
      cookie: org.owner.cookie,
      body: {
        handle: `eng-${Bun.randomUUIDv7().replaceAll("-", "").slice(-10)}`,
        name: "engineers",
        description: "",
        memberIds: [org.admin.userId, org.owner.userId],
      },
    });
    expect(groupRes.status).toBe(201);
    const group = (await groupRes.json()) as { id: string };

    const sent = await sendWithMentions(target(), org.member, room.id, {
      body: "@engineers ship it today",
      mentionGroupIds: [group.id],
    });
    expect(sent.status).toBe(201);
    const message = (await sent.json()) as {
      id: string;
      mentionGroupIds: string[];
      groupMentionNotices?: { groupId: string; notInConversation: number }[];
    };
    expect(message.mentionGroupIds).toEqual([group.id]);
    expect(message.groupMentionNotices).toEqual([{ groupId: group.id, notInConversation: 1 }]);

    const list = await waitForNotifications(target(), org.admin, (l) => l.length === 1);
    expect(list[0]).toMatchObject({
      kind: "chat_mention",
      actorId: org.member.userId,
      target: { type: "message", id: message.id, parentId: room.id },
      preview: "@engineers ship it today",
    });

    await settle(target());
    expect(await listAllNotifications(target(), org.owner)).toEqual([]);
    expect(await listAllNotifications(target(), org.member)).toEqual([]);
  });
});
