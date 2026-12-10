// Idempotent group create: POST /v1/conversations with kind "channel" takes an optional
// Idempotency-Key header. The same key and body from the same creator returns the first group; it never
// makes a second one. The same key with another body is 409 conflict (docs/conventions.md). Written by the lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { json, orgWithRoles, type Person } from "./org-fixtures.ts";
import { type Conversation, fields, key, listAll } from "./chat-fixtures.ts";
import type { ContractTarget } from "./harness.ts";
import { freshIp, WEB_ORIGIN } from "./fixtures.ts";

setDefaultTimeout(30_000);

function createGroup(target: ContractTarget, who: Person, body: unknown, idempotencyKey: string | null): Promise<Response> {
  const headers: Record<string, string> = {
    "x-forwarded-for": freshIp(),
    origin: WEB_ORIGIN,
    cookie: `achilles_session=${who.cookie}`,
    "content-type": "application/json",
  };
  if (idempotencyKey !== null) headers["idempotency-key"] = idempotencyKey;
  return target.fetch("/v1/conversations", { method: "POST", headers, body: JSON.stringify(body) });
}

describeContract("chat", (target) => {
  test("group create: the same key twice from the same creator returns one conversation", async () => {
    const org = await orgWithRoles(target());
    const body = { kind: "channel", name: "Quarterly planning", memberIds: [org.admin.userId] };
    const k = key();
    const first = await json<Conversation>(await createGroup(target(), org.member, body, k), 201);
    const again = await json<Conversation>(await createGroup(target(), org.member, body, k), 201);
    expect(again.id).toBe(first.id);
    expect(again.name).toBe("Quarterly planning");
    const named = (await listAll(target(), org.member)).filter((c) => c.name === "Quarterly planning");
    expect(named.map((c) => c.id)).toEqual([first.id]);
  });

  test("group create: two concurrent requests with one key make one conversation", async () => {
    const org = await orgWithRoles(target());
    const body = { kind: "channel", name: "Vendor onboarding", memberIds: [org.admin.userId] };
    const k = key();
    const [a, b] = await Promise.all([
      createGroup(target(), org.member, body, k),
      createGroup(target(), org.member, body, k),
    ]);
    const one = await json<Conversation>(a, 201);
    const two = await json<Conversation>(b, 201);
    expect(two.id).toBe(one.id);
    const named = (await listAll(target(), org.member)).filter((c) => c.name === "Vendor onboarding");
    expect(named).toHaveLength(1);
  });

  test("group create: a different key, a different creator, or no key makes a new conversation", async () => {
    const org = await orgWithRoles(target());
    const body = { kind: "channel", name: "Design review", memberIds: [org.admin.userId, org.member.userId] };
    const k = key();
    const first = await json<Conversation>(await createGroup(target(), org.member, body, k), 201);
    const otherKey = await json<Conversation>(await createGroup(target(), org.member, body, key()), 201);
    const otherCreator = await json<Conversation>(await createGroup(target(), org.owner, body, k), 201);
    const noKey1 = await json<Conversation>(await createGroup(target(), org.member, body, null), 201);
    const noKey2 = await json<Conversation>(await createGroup(target(), org.member, body, null), 201);
    const ids = new Set([first.id, otherKey.id, otherCreator.id, noKey1.id, noKey2.id]);
    expect(ids.size).toBe(5);
  });

  test("group create: the same key with another body is a conflict and makes nothing", async () => {
    const org = await orgWithRoles(target());
    const k = key();
    const body = { kind: "channel", name: "Hiring loop", memberIds: [org.admin.userId] };
    const first = await json<Conversation>(await createGroup(target(), org.member, body, k), 201);
    await expectErrorEnvelope(await createGroup(target(), org.member, { ...body, name: "Hiring loop 2026" }, k), "conflict");
    await expectErrorEnvelope(await createGroup(target(), org.member, { ...body, memberIds: [org.owner.userId] }, k), "conflict");
    const again = await json<Conversation>(await createGroup(target(), org.member, body, k), 201);
    expect(again.id).toBe(first.id);
    const mine = (await listAll(target(), org.member)).filter((c) => c.name?.startsWith("Hiring loop"));
    expect(mine.map((c) => c.id)).toEqual([first.id]);
  });

  test("group create: a malformed Idempotency-Key is a field error", async () => {
    const org = await orgWithRoles(target());
    const body = { kind: "channel", name: "Ops", memberIds: [] };
    expect(await fields(await createGroup(target(), org.member, body, "bad key!"))).toContain("Idempotency-Key");
    expect(await fields(await createGroup(target(), org.member, body, "x".repeat(129)))).toContain("Idempotency-Key");
  });
});
