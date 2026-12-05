// W1-7 acceptance: conversations (channel, dm, ext_dm), listing, rosters and tenancy. Numbers in test
// names are the plan's endpoints (E1-E7) and decisions (D3, D14). Written by the lead before the
// build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, deactivateInDb, json, orgWithRoles, person } from "./org-fixtures.ts";
import {
  CONVERSATION_KEYS,
  type Conversation,
  createChannel,
  externalPair,
  fields,
  getConversation,
  INSTANT,
  listAll,
  type Member,
  openDm,
  type Page,
  say,
} from "./chat-fixtures.ts";

// Every test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

const NIL = "00000000-0000-0000-0000-000000000000";

describeContract("chat", (target) => {
  const create = (cookie: string, body: unknown) => api(target(), "POST", "/v1/conversations", { cookie, body });
  const members = async (cookie: string, id: string, query = "limit=200") =>
    json<Page<Member>>(await api(target(), "GET", `/v1/conversations/${id}/members?${query}`, { cookie }), 200);

  test("openapi.json documents the chat paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining([
        "/v1/conversations",
        "/v1/conversations/{id}",
        "/v1/conversations/{id}/members",
        "/v1/conversations/{id}/messages",
        "/v1/conversations/{id}/read",
        "/v1/conversations/{id}/attachments/{blobId}/download",
      ]),
    );
  });

  test("D12: /v1/auth/me lists chat among the capabilities", async () => {
    const me = await person(target(), "member");
    const body = await json<{ capabilities: string[] }>(await api(target(), "GET", "/v1/auth/me", { cookie: me.cookie }), 200);
    expect(body.capabilities).toContain("chat");
  });

  test("E2: a member creates a channel; the answer is the full Conversation shape", async () => {
    const org = await orgWithRoles(target());
    const res = await create(org.member.cookie, {
      kind: "channel",
      name: "  launch room  ",
      memberIds: [org.admin.userId, org.admin.userId, org.member.userId, org.guest.userId],
    });
    const room = await json<Conversation>(res, 201);
    expect(Object.keys(room).sort()).toEqual(CONVERSATION_KEYS);
    expectCamelCaseKeys(room);
    expect(room).toMatchObject({
      kind: "channel",
      name: "launch room",
      description: "",
      peer: null,
      hasExternalGuests: true,
      memberCount: 3,
      lastSeq: 0,
      lastReadSeq: 0,
      unreadCount: 0,
      lastMessageAt: null,
    });
    expect(room.createdAt).toMatch(INSTANT);
    expect(room.updatedAt).toMatch(INSTANT);
    const roster = await members(org.member.cookie, room.id);
    expect(roster.data.map((m) => m.userId).sort()).toEqual([org.admin.userId, org.member.userId, org.guest.userId].sort());
    const plain = await createChannel(target(), org.owner, [org.member.userId]);
    expect(plain.hasExternalGuests).toBe(false);
  });

  test("E2: channel input is validated field by field", async () => {
    const org = await orgWithRoles(target());
    const other = await person(target(), "member");
    const gone = await person(target(), "member", org.orgId);
    await deactivateInDb(target(), org.orgId, gone.userId);
    const channel = (extra: Record<string, unknown>) => create(org.member.cookie, { kind: "channel", name: "ok", ...extra });
    expect(await fields(await channel({ name: "   " }))).toContain("/name");
    expect(await fields(await channel({ name: "x".repeat(81) }))).toContain("/name");
    expect(await fields(await channel({ name: "bad\u0000name" }))).toContain("/name");
    expect(await fields(await channel({ description: "d".repeat(501) }))).toContain("/description");
    expect(await fields(await channel({ description: "line\u0007" }))).toContain("/description");
    expect(await fields(await channel({ memberIds: [org.admin.userId, other.userId] }))).toContain("/memberIds/1");
    expect(await fields(await channel({ memberIds: [gone.userId] }))).toContain("/memberIds/0");
    expect(await fields(await channel({ memberIds: [Bun.randomUUIDv7()] }))).toContain("/memberIds/0");
    expect(await fields(await channel({ memberIds: Array.from({ length: 500 }, () => Bun.randomUUIDv7()) }))).toContain("/memberIds");
    await expectErrorEnvelope(await channel({ isPrivate: true }), "invalid_request");
    await expectErrorEnvelope(await create(org.member.cookie, { kind: "group", name: "x" }), "invalid_request");
    const ok = await json<Conversation>(await channel({ name: "x".repeat(80), description: "d".repeat(500) }), 201);
    expect(ok.memberCount).toBe(1);
  });

  test("E3: a dm is created once per pair; the second call from either side answers 200 with the same id", async () => {
    const org = await orgWithRoles(target());
    const first = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    expect(first).toMatchObject({ kind: "dm", name: null, description: "", memberCount: 2, lastSeq: 0 });
    expect(first.peer).toEqual({ userId: org.admin.userId, displayName: expect.any(String) });
    const again = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 200);
    expect(again.id).toBe(first.id);
    const mirror = await json<Conversation>(await openDm(target(), org.admin, "dm", org.member.userId), 200);
    expect(mirror.id).toBe(first.id);
    expect(mirror.peer?.userId).toBe(org.member.userId);
  });

  test("E3: concurrent dm creation for one pair makes exactly one conversation", async () => {
    const org = await orgWithRoles(target());
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        i % 2 === 0 ? openDm(target(), org.member, "dm", org.owner.userId) : openDm(target(), org.owner, "dm", org.member.userId),
      ),
    );
    const statuses = answers.map((r) => r.status);
    expect(statuses.filter((s) => s === 201).length).toBe(1);
    expect(statuses.filter((s) => s === 200).length).toBe(7);
    const ids = new Set(await Promise.all(answers.map(async (r) => ((await r.json()) as Conversation).id)));
    expect(ids.size).toBe(1);
  });

  test("E3: dm targets are checked: self, malformed, nil, other org, deactivated", async () => {
    const org = await orgWithRoles(target());
    const other = await person(target(), "member");
    const gone = await person(target(), "member", org.orgId);
    await deactivateInDb(target(), org.orgId, gone.userId);
    expect(await fields(await openDm(target(), org.member, "dm", org.member.userId))).toContain("/userId");
    expect(await fields(await openDm(target(), org.member, "dm", "not-a-uuid"))).toContain("/userId");
    expect(await fields(await create(org.member.cookie, { kind: "dm" }))).toContain("/userId");
    await expectErrorEnvelope(await openDm(target(), org.member, "dm", NIL), "not_found");
    await expectErrorEnvelope(await openDm(target(), org.member, "dm", other.userId), "not_found");
    await expectErrorEnvelope(await openDm(target(), org.member, "dm", gone.userId), "not_found");
    await expectErrorEnvelope(await openDm(target(), org.member, "dm", Bun.randomUUIDv7()), "not_found");
  });

  test("E4, D3: an ext_dm needs an accepted contact; both sides reach the same conversation", async () => {
    const [a, b] = await externalPair(target());
    const made = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    expect(made).toMatchObject({ kind: "ext_dm", name: null, memberCount: 2, peer: { userId: b.userId } });
    const back = await json<Conversation>(await openDm(target(), b, "ext_dm", a.userId), 200);
    expect(back.id).toBe(made.id);
    expect(back.peer?.userId).toBe(a.userId);
    expect((await listAll(target(), a)).map((c) => c.id)).toContain(made.id);
    expect((await listAll(target(), b)).map((c) => c.id)).toContain(made.id);
    const roster = await members(a.cookie, made.id);
    const peer = roster.data.find((m) => m.userId === b.userId);
    expect(peer).toMatchObject({ isExternal: true, isGuest: false, isActive: true });
    expect(roster.data.find((m) => m.userId === a.userId)).toMatchObject({ isExternal: false });
  });

  test("E4: no contact, a pending request, or a same-org target is 404", async () => {
    const a = await person(target(), "member", await target().fixtures.createOrg());
    const b = await person(target(), "member", await target().fixtures.createOrg());
    await expectErrorEnvelope(await openDm(target(), a, "ext_dm", b.userId), "not_found");
    const asked = await api(target(), "POST", "/v1/contacts/external", { cookie: a.cookie, body: { email: b.email } });
    expect(asked.status).toBe(202);
    await expectErrorEnvelope(await openDm(target(), a, "ext_dm", b.userId), "not_found");
    await expectErrorEnvelope(await openDm(target(), b, "ext_dm", a.userId), "not_found");
    const colleague = await person(target(), "member", a.orgId);
    await expectErrorEnvelope(await openDm(target(), a, "ext_dm", colleague.userId), "not_found");
    expect(await fields(await openDm(target(), a, "ext_dm", "nope"))).toContain("/userId");
  });

  test("E1: the list holds only the caller's conversations, newest activity first, and pages without gaps", async () => {
    const org = await orgWithRoles(target());
    const quiet = await createChannel(target(), org.member, [org.admin.userId]);
    const older = await createChannel(target(), org.member, []);
    const newer = await createChannel(target(), org.member, []);
    await createChannel(target(), org.admin, []);
    await say(target(), org.member, older.id, "first");
    await say(target(), org.member, newer.id, "second");
    const all = await listAll(target(), org.member);
    expect(all.map((c) => c.id)).toEqual([newer.id, older.id, quiet.id]);
    for (const c of all) expect(Object.keys(c).sort()).toEqual(CONVERSATION_KEYS);
    const paged = await listAll(target(), org.member, 1);
    expect(paged.map((c) => c.id)).toEqual(all.map((c) => c.id));
    const adminIds = (await listAll(target(), org.admin)).map((c) => c.id);
    expect(adminIds.length).toBe(2);
    expect(adminIds).toContain(quiet.id);
    expect(adminIds).not.toContain(older.id);
    expect((await listAll(target(), org.owner)).map((c) => c.id)).toEqual([]);
  });

  test("E1: limit and cursor are validated", async () => {
    const me = await person(target(), "member");
    const list = (query: string) => api(target(), "GET", `/v1/conversations?${query}`, { cookie: me.cookie });
    await expectErrorEnvelope(await list("limit=0"), "invalid_request");
    await expectErrorEnvelope(await list("limit=abc"), "invalid_request");
    expect(await fields(await list("cursor=%%%"))).toContain("cursor");
    expect(await fields(await list("cursor=bm90LWEtY3Vyc29y"))).toContain("cursor");
    const big = await json<Page<Conversation>>(await list("limit=5000"), 200);
    expect(big.nextCursor).toBeNull();
  });

  test("E5, D14: unknown, nil, other-org and not-joined conversations all answer the same 404; a malformed id is 400", async () => {
    const org = await orgWithRoles(target());
    const outsider = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, []);
    const notJoined = await person(target(), "member", org.orgId);
    const get = (cookie: string, id: string) => api(target(), "GET", `/v1/conversations/${id}`, { cookie });
    expect(await fields(await get(org.member.cookie, "not-a-uuid"))).toContain("id");
    for (const [cookie, id] of [
      [org.member.cookie, Bun.randomUUIDv7()],
      [org.member.cookie, NIL],
      [outsider.owner.cookie, room.id],
      [notJoined.cookie, room.id],
      [org.owner.cookie, room.id],
    ]) {
      await expectErrorEnvelope(await get(cookie, id), "not_found");
      await expectErrorEnvelope(await api(target(), "GET", `/v1/conversations/${id}/members`, { cookie }), "not_found");
    }
    expect((await getConversation(target(), org.member, room.id)).id).toBe(room.id);
  });

  test("E6: the roster lists every member, deactivated ones too, sorted by name, with a cursor bound to the conversation", async () => {
    const org = await orgWithRoles(target());
    const extra = await person(target(), "member", org.orgId);
    const room = await createChannel(target(), org.member, [org.admin.userId, org.owner.userId, extra.userId, org.guest.userId]);
    await deactivateInDb(target(), org.orgId, extra.userId);
    const all = await members(org.member.cookie, room.id);
    expect(all.data.length).toBe(5);
    for (const m of all.data) {
      expect(Object.keys(m).sort()).toEqual(["displayName", "hiddenThroughSeq", "isActive", "isExternal", "isGuest", "lastReadSeq", "role", "userId"]);
      expect(m.isExternal).toBe(false);
    }
    expect(all.data.find((m) => m.userId === extra.userId)?.isActive).toBe(false);
    expect(all.data.find((m) => m.userId === org.guest.userId)?.isGuest).toBe(true);
    const names = all.data.map((m) => m.displayName.toLowerCase());
    expect(names).toEqual([...names].sort());
    const first = await members(org.member.cookie, room.id, "limit=2");
    expect(first.data.length).toBe(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await members(org.member.cookie, room.id, `limit=2&cursor=${encodeURIComponent(first.nextCursor ?? "")}`);
    expect(second.data[0].userId).toBe(all.data[2].userId);
    const elsewhere = await createChannel(target(), org.member, []);
    const wrong = await api(target(), "GET", `/v1/conversations/${elsewhere.id}/members?cursor=${encodeURIComponent(first.nextCursor ?? "")}`, {
      cookie: org.member.cookie,
    });
    expect(await fields(wrong)).toContain("cursor");
  });

  test("E7: adding members grows the roster; existing ids are ignored; dm and ext_dm refuse with 409", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, [org.admin.userId]);
    const add = (cookie: string, id: string, userIds: unknown) =>
      api(target(), "POST", `/v1/conversations/${id}/members`, { cookie, body: { userIds } });
    const grown = await json<Conversation>(await add(org.admin.cookie, room.id, [org.owner.userId, org.admin.userId]), 200);
    expect(grown.memberCount).toBe(3);
    expect((await listAll(target(), org.owner)).map((c) => c.id)).toContain(room.id);
    const other = await person(target(), "member");
    expect(await fields(await add(org.member.cookie, room.id, [org.guest.userId, other.userId]))).toContain("/userIds/1");
    expect(await fields(await add(org.member.cookie, room.id, []))).toContain("/userIds");
    expect(await fields(await add(org.member.cookie, room.id, Array.from({ length: 101 }, () => Bun.randomUUIDv7())))).toContain("/userIds");
    const outsider = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(await add(outsider.cookie, room.id, [outsider.userId]), "not_found");
    const dm = await json<Conversation>(await openDm(target(), org.member, "dm", org.admin.userId), 201);
    await expectErrorEnvelope(await add(org.member.cookie, dm.id, [org.owner.userId]), "conflict");
    const [a, b] = await externalPair(target());
    const ext = await json<Conversation>(await openDm(target(), a, "ext_dm", b.userId), 201);
    await expectErrorEnvelope(await add(a.cookie, ext.id, [b.userId]), "conflict");
  });

  test("E7: concurrent adds of overlapping ids all succeed and leave one roster row per person", async () => {
    const org = await orgWithRoles(target());
    const room = await createChannel(target(), org.member, []);
    const ids = [org.admin.userId, org.owner.userId, org.guest.userId];
    const answers = await Promise.all(
      [ids, [...ids].reverse(), ids.slice(1), [ids[2], ids[0]]].map((userIds) =>
        api(target(), "POST", `/v1/conversations/${room.id}/members`, { cookie: org.member.cookie, body: { userIds } }),
      ),
    );
    for (const res of answers) expect(res.status).toBe(200);
    expect((await members(org.member.cookie, room.id)).data.length).toBe(4);
  });
});
