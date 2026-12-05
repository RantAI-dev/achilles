// W2-21 acceptance (staging QA item 7): read receipts count only members who can see a message. The
// roster carries each member's history cut as `hiddenThroughSeq` (`null` without a cut), so the
// client leaves a newcomer out of the receipt of every message at or below their cut, even though
// their `lastReadSeq` starts at that cut. Runs on the server and the demo transport.
import { expect, setDefaultTimeout, test } from "bun:test";

import { readState } from "../../apps/web/src/modules/chat/state/messageGroups.ts";
import type { Member } from "../../apps/web/src/api/clients/chat.ts";
import { describeContract } from "./harness.ts";
import { api, json, type Person } from "./org-fixtures.ts";
import { type Page, say } from "./chat-fixtures.ts";
import { cutRoom, setHistoryOk } from "./chat-w2-history-actions.ts";

setDefaultTimeout(120_000);

describeContract("chat", (target) => {
  const roster = async (who: Person, id: string) =>
    (await json<Page<Member>>(await api(target(), "GET", `/v1/conversations/${id}/members?limit=100`, { cookie: who.cookie }), 200)).data;

  test("R1: the roster names each member's cut, and the newcomer is not a reader of the history they cannot see", async () => {
    const { owner, member, joiner, room, old, cut } = await cutRoom(target(), { oldCount: 2 });
    const members = await roster(owner, room.id);
    const byId = new Map(members.map((m) => [m.userId, m]));
    expect(byId.get(joiner.userId)).toMatchObject({ hiddenThroughSeq: cut, lastReadSeq: cut });
    expect(byId.get(owner.userId)?.hiddenThroughSeq).toBeNull();
    expect(byId.get(member.userId)?.hiddenThroughSeq).toBeNull();
    // The member's view of the same roster carries the same cuts.
    expect((await roster(member, room.id)).find((m) => m.userId === joiner.userId)?.hiddenThroughSeq).toBe(cut);

    // An old message nobody else has read: "Read by 0 of 1", not "1 of 2" (the staging bug).
    expect(readState(old[0], "channel", members)).toEqual({ readers: 0, total: 1 });

    // A message after the join counts the newcomer.
    const fresh = await say(target(), owner, room.id, "after the join");
    expect(readState(fresh, "channel", await roster(owner, room.id))).toEqual({ readers: 0, total: 2 });
  });

  test("R2: turning the setting on lifts every cut on the roster", async () => {
    const { owner, joiner, room, old } = await cutRoom(target(), { oldCount: 1 });
    await setHistoryOk(target(), owner, room.id, true);
    const members = await roster(owner, room.id);
    expect(members.every((m) => m.hiddenThroughSeq === null)).toBe(true);
    expect(members.find((m) => m.userId === joiner.userId)).toBeTruthy();
    expect(readState(old[0], "channel", members).total).toBe(2);
  });
});
