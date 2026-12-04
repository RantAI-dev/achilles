// W2-11 acceptance: the admin Chats list, GET /v1/admin/conversations?state=orphaned|archived|dissolved.
// Metadata only, channels of the caller's org only, and orphaned is computed at read time.
// Runs on the server and the demo transport.
// Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";
import { createChannel, INSTANT, openDm, type Page, say } from "./chat-fixtures.ts";
import {
  ADMIN_CONVERSATION_KEYS,
  type AdminConversation,
  adminList,
  adminPage,
  adminPages,
  dissolve,
} from "./chat-w2-dissolve-actions.ts";

setDefaultTimeout(60_000);

describeContract("chat", (target) => {
  const archive = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/archive`, { cookie: who.cookie });
  const leave = (who: Person, id: string) => api(target(), "POST", `/v1/conversations/${id}/leave`, { cookie: who.cookie });
  const deactivate = (admin: Person, who: Person) =>
    api(target(), "POST", `/v1/admin/users/${who.userId}/deactivate`, { cookie: admin.cookie });
  const reactivate = (admin: Person, who: Person) =>
    api(target(), "POST", `/v1/admin/users/${who.userId}/reactivate`, { cookie: admin.cookie });

  test("L1: each state lists the right channels of the caller's org, newest first, as metadata only", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    const solo = await person(target(), "member", org.orgId);

    const live = await createChannel(target(), lead, [org.member.userId]);
    const arch = await createChannel(target(), lead, [org.member.userId]);
    await say(target(), lead, arch.id, "secret body text");
    expect((await archive(lead, arch.id)).status).toBe(204);
    // Its owner is deactivated and only a guest is left: orphaned, not archived.
    const orph = await createChannel(target(), solo, [org.guest.userId]);
    expect((await deactivate(org.admin, solo)).status).toBe(200);
    // Its last member leaves: archived by the system and orphaned.
    const empty = await createChannel(target(), lead, []);
    expect((await leave(lead, empty.id)).status).toBe(204);
    const gone = await createChannel(target(), lead, [org.member.userId]);
    expect((await dissolve(target(), lead, gone.id)).status).toBe(204);
    await json(await openDm(target(), lead, "dm", org.member.userId), 201);
    const other = await orgWithRoles(target());
    const elsewhere = await createChannel(target(), other.member, []);
    expect((await leave(other.member, elsewhere.id)).status).toBe(204);

    const archived = await adminList(target(), org.admin, "archived");
    const orphaned = await adminList(target(), org.owner, "orphaned");
    const dissolved = await adminList(target(), org.admin, "dissolved");
    expect(archived.map((r) => r.id)).toEqual([empty.id, arch.id]);
    expect(orphaned.map((r) => r.id)).toEqual([empty.id, orph.id]);
    expect(dissolved.map((r) => r.id)).toEqual([gone.id]);
    for (const row of [...archived, ...orphaned, ...dissolved]) {
      expect(Object.keys(row).sort()).toEqual(ADMIN_CONVERSATION_KEYS);
      expect(row.id).not.toBe(live.id);
    }
    const raw = await (await adminPage(target(), org.admin, "state=archived")).text();
    expect(raw).not.toContain("secret body text");

    expect(archived.find((r) => r.id === arch.id) as unknown).toEqual({
      id: arch.id,
      name: arch.name,
      state: "archived" as const,
      memberCount: 2,
      ownerId: lead.userId,
      isOrphaned: false,
      createdBy: lead.userId,
      createdAt: arch.createdAt,
      archivedAt: expect.stringMatching(INSTANT),
      archivedBy: lead.userId,
      dissolvedAt: null,
      dissolvedBy: null,
    } satisfies Record<keyof AdminConversation, unknown>);
    expect(archived.find((r) => r.id === empty.id)).toMatchObject({ memberCount: 0, ownerId: null, isOrphaned: true, archivedBy: null });
    expect(orphaned.find((r) => r.id === empty.id)).toMatchObject({ state: "orphaned", isOrphaned: true });
    expect(orphaned.find((r) => r.id === orph.id)).toMatchObject({
      state: "orphaned",
      memberCount: 2,
      ownerId: null,
      isOrphaned: true,
      createdBy: solo.userId,
      archivedAt: null,
      dissolvedAt: null,
    });
    expect(dissolved[0]).toMatchObject({
      state: "dissolved",
      memberCount: 0,
      ownerId: null,
      createdBy: lead.userId,
      archivedBy: lead.userId,
      dissolvedAt: expect.stringMatching(INSTANT),
      dissolvedBy: lead.userId,
    });

    // One row per page walks the same rows in the same order.
    const pages = await adminPages(target(), org.admin, "archived", 1);
    expect(pages.map((p) => p.length)).toEqual([1, 1]);
    expect(pages.flat().map((r) => r.id)).toEqual([empty.id, arch.id]);
    expect((await adminPages(target(), org.admin, "orphaned", 1)).flat().map((r) => r.id)).toEqual([empty.id, orph.id]);

    // Another org's admin sees none of these.
    const theirs = await adminList(target(), other.admin, "archived");
    expect(theirs.map((r) => r.id)).toEqual([elsewhere.id]);
  });

  test("L1b: the list is for org admins, and its query is checked", async () => {
    const org = await orgWithRoles(target());
    const lead = await person(target(), "member", org.orgId);
    for (const name of ["a", "b"]) {
      const room = await createChannel(target(), lead, [], `room ${name} ${Bun.randomUUIDv7().slice(-6)}`);
      expect((await archive(lead, room.id)).status).toBe(204);
    }
    await expectErrorEnvelope(await adminPage(target(), org.member, "state=archived"), "permission_denied");
    await expectErrorEnvelope(await adminPage(target(), org.guest, "state=archived"), "permission_denied");
    await expectErrorEnvelope(await adminPage(target(), lead, "state=orphaned"), "permission_denied");

    await expectErrorEnvelope(await adminPage(target(), org.admin, ""), "invalid_request");
    await expectErrorEnvelope(await adminPage(target(), org.admin, "state=active"), "invalid_request");
    await expectErrorEnvelope(await adminPage(target(), org.admin, "state=dissolved&cursor=garbage"), "invalid_request");
    const first = await json<Page<AdminConversation>>(await adminPage(target(), org.admin, "state=archived&limit=1"), 200);
    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    // A cursor belongs to the state it came from.
    const cursor = encodeURIComponent(first.nextCursor as string);
    await expectErrorEnvelope(await adminPage(target(), org.admin, `state=orphaned&limit=1&cursor=${cursor}`), "invalid_request");
    const second = await json<Page<AdminConversation>>(await adminPage(target(), org.admin, `state=archived&limit=1&cursor=${cursor}`), 200);
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).not.toBe(first.data[0].id);
    // A well-formed cursor that names the nil id is refused like garbage.
    const payload = JSON.parse(Buffer.from(first.nextCursor as string, "base64url").toString());
    const nilCursor = Buffer.from(JSON.stringify({ ...payload, id: "00000000-0000-0000-0000-000000000000" })).toString("base64url");
    await expectErrorEnvelope(await adminPage(target(), org.admin, `state=archived&limit=1&cursor=${nilCursor}`), "invalid_request");
  });

  test("L2: deactivating every eligible member lists the channel as orphaned without a write; reactivating one clears it", async () => {
    const org = await orgWithRoles(target());
    const a = await person(target(), "member", org.orgId);
    const b = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), a, [b.userId, org.guest.userId]);
    const inOrphaned = async () => (await adminList(target(), org.admin, "orphaned")).some((r) => r.id === room.id);
    expect(await inOrphaned()).toBe(false);

    expect((await deactivate(org.admin, a)).status).toBe(200);
    expect(await inOrphaned()).toBe(false);
    expect((await deactivate(org.admin, b)).status).toBe(200);
    expect(await inOrphaned()).toBe(true);
    expect(await target().fixtures.conversationArchive(room.id)).toEqual({ archivedAt: null, archivedBy: null });
    expect(await target().fixtures.conversationDissolve(room.id)).toEqual({ dissolvedAt: null, dissolvedBy: null });
    expect((await adminList(target(), org.admin, "archived")).map((r) => r.id)).not.toContain(room.id);

    expect((await reactivate(org.admin, b)).status).toBe(200);
    expect(await inOrphaned()).toBe(false);
  });
});
