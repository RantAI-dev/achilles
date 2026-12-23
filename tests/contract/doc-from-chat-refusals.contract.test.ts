// Acceptance: the refusals and the Idempotency-Key of a Doc created from a chat. Written before the
// build; do not edit to make the suite pass.
import { expect, test } from "bun:test";

import { addMembers, createExternalGroup } from "./chat-w2-pr3b-actions.ts";
import { type Conversation, createChannel, externalPair, fields, key, openDm } from "./chat-fixtures.ts";
import { ASSETS, createDoc, docCards, launchRoom, postDoc, type Room, TITLE } from "./doc-from-chat-fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, type Person, person } from "./org-fixtures.ts";

const BAD_BODY = { title: "", extra: true };
const BAD_KEY = "sys.retry";

describeContract("workspace-sharing", (target) => {
  async function refused(who: Person | undefined, id: string, body: unknown, code: Parameters<typeof expectErrorEnvelope>[1]) {
    await expectErrorEnvelope(await postDoc(target(), who, id, body), code);
  }

  test("no session, a stranger and a guest are refused before the body is read", async () => {
    const { orgId, creator, channel } = await launchRoom(target());
    const stranger = await person(target(), "member", orgId);
    const guest = await person(target(), "guest", orgId);
    expect((await addMembers(target(), creator, channel.id, { userIds: [guest.userId] })).status).toBeLessThan(300);

    await refused(undefined, channel.id, BAD_BODY, "unauthenticated");
    await refused(stranger, channel.id, BAD_BODY, "not_found");
    await refused(creator, Bun.randomUUIDv7(), BAD_BODY, "not_found");
    await refused(guest, channel.id, BAD_BODY, "permission_denied");
    await refused(guest, channel.id, { title: TITLE }, "permission_denied");
    expect(await docCards(target(), creator, channel.id)).toEqual([]);
  });

  test("a bad key and a bad body are reported together", async () => {
    const { creator, channel } = await launchRoom(target());
    const res = await postDoc(target(), creator, channel.id, { title: "" }, BAD_KEY);
    expect((await fields(res)).sort()).toEqual(["/title", "Idempotency-Key"]);
  });

  test("a title is required, at most 255 characters, and the only field", async () => {
    const { creator, channel } = await launchRoom(target());
    const bodies = [{}, { title: "" }, { title: "   " }, { title: "x".repeat(256) }, { title: 7 }, { title: TITLE, spaceId: null }];
    for (const body of bodies) await refused(creator, channel.id, body, "invalid_request");
    expect(await docCards(target(), creator, channel.id)).toEqual([]);
  });

  test("a chat another organization hosts is a conflict, after the body is judged", async () => {
    const [host, outsider] = await externalPair(target());
    const dm = await json<Conversation>(await openDm(target(), host, "ext_dm", outsider.userId), 201);
    const group = await json<Conversation>(await createExternalGroup(target(), host, [outsider.userId]), 201);

    await refused(host, dm.id, BAD_BODY, "invalid_request");
    for (const [who, id] of [[host, dm.id], [outsider, dm.id], [outsider, group.id]] as const) {
      await refused(who, id, { title: TITLE }, "conflict");
    }
    expect((await createDoc(target(), host, group.id)).membersWithAccess).toBe(0);
  });

  test("an archived chat refuses the create, after the body is judged", async () => {
    const { creator, channel } = await launchRoom(target());
    await archive(creator, channel.id);

    await refused(creator, channel.id, BAD_BODY, "invalid_request");
    await refused(creator, channel.id, { title: TITLE }, "conversation_archived");
    expect(await docCards(target(), creator, channel.id)).toEqual([]);
  });

  async function archive(who: Person, id: string): Promise<void> {
    const res = await api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
    expect(res.status).toBeLessThan(300);
  }

  test("a replay answers 201 with the same Doc, one card and the counts of that moment", async () => {
    const { orgId, creator, channel }: Room = await launchRoom(target());
    const once = key();
    const first = await createDoc(target(), creator, channel.id, TITLE, once);
    const joiner = await person(target(), "member", orgId);
    expect((await addMembers(target(), creator, channel.id, { userIds: [joiner.userId] })).status).toBeLessThan(300);

    const again = await createDoc(target(), creator, channel.id, TITLE, once);
    expect(again.asset.id).toBe(first.asset.id);
    expect([first.membersWithAccess, again.membersWithAccess]).toEqual([1, 2]);
    expect((await docCards(target(), creator, channel.id)).length).toBe(1);

    await archive(creator, channel.id);
    expect((await createDoc(target(), creator, channel.id, TITLE, once)).asset.id).toBe(first.asset.id);
  });

  test("the same key with another title or another chat is a conflict", async () => {
    const { creator, member, channel } = await launchRoom(target());
    const other = await createChannel(target(), creator, [member.userId]);
    const once = key();
    await createDoc(target(), creator, channel.id, TITLE, once);

    await expectErrorEnvelope(await postDoc(target(), creator, channel.id, { title: "Anggaran kuartal" }, once), "conflict");
    await expectErrorEnvelope(await postDoc(target(), creator, other.id, { title: TITLE }, once), "conflict");
    expect((await docCards(target(), creator, channel.id)).length).toBe(1);
    expect(await docCards(target(), creator, other.id)).toEqual([]);
  });

  test("a replay of a Doc that is gone is 404", async () => {
    const { creator, channel } = await launchRoom(target());
    const once = key();
    const { asset } = await createDoc(target(), creator, channel.id, TITLE, once);
    const trashed = await api(target(), "POST", `${ASSETS}/${asset.id}/trash`, { cookie: creator.cookie });
    expect(trashed.status).toBe(200);
    expect((await api(target(), "DELETE", `${ASSETS}/${asset.id}`, { cookie: creator.cookie })).status).toBe(204);

    await expectErrorEnvelope(await postDoc(target(), creator, channel.id, { title: TITLE }, once), "not_found");
  });
});
