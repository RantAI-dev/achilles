// W2-1 PR3a with W2-2: a real mention and a real buzz become chat_mention and chat_buzz
// notifications in both doors (the W2-2 suite writes these rows by SQL, server only).
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract } from "./harness.ts";
import { orgWithRoles } from "./org-fixtures.ts";
import { createChannel, say } from "./chat-fixtures.ts";
import { buzzOk, sendWithMentions } from "./chat-w2-buzz-actions.ts";
import { listAllNotifications, settle, waitForNotifications } from "./notify-fixtures.ts";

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
});
