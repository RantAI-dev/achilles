// Contract for W2-8 resend invite: POST /v1/admin/users/{userId}/resend-invite. Written by the lead
// before the build; do not edit to make them pass. Runs against the server and the demo transport.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { PASSWORD } from "./fixtures.ts";
import { describeContract, expectErrorEnvelope } from "./harness.ts";
import { api, auditActions, invitedPerson, json, orgWithRoles, person } from "./org-fixtures.ts";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

function randomToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function resend(target: Parameters<typeof api>[0], userId: string, cookie?: string): Promise<Response> {
  return api(target, "POST", `/v1/admin/users/${userId}/resend-invite`, cookie === undefined ? {} : { cookie });
}

describeContract("admin", (target) => {
  test("openapi.json documents the resend path", () => {
    expect(Object.keys(openapi.paths)).toContain("/v1/admin/users/{userId}/resend-invite");
  });

  test("resend needs a session", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    await expectErrorEnvelope(await resend(target(), invited.userId), "unauthenticated");
  });

  test("an owner resends: 204, every earlier invite link stops working, audited, still invited", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const old = randomToken();
    await target().fixtures.setAuthToken(invited.userId, "invite", old);

    const res = await resend(target(), invited.userId, org.owner.cookie);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");

    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/auth/invites/accept", { body: { token: old, password: PASSWORD } }),
      "invalid_request",
    );
    expect(await auditActions(target(), org.orgId)).toContain("member.invite_resent");

    const users = await json<{ data: { id: string; status: string }[] }>(
      await api(target(), "GET", "/v1/admin/users", { cookie: org.owner.cookie }),
      200,
    );
    expect(users.data.find((u) => u.id === invited.userId)?.status).toBe("invited");
  });

  test("an admin resends to an invited member and an invited guest", async () => {
    const org = await orgWithRoles(target());
    const member = await invitedPerson(target(), org.orgId, "member");
    const guest = await invitedPerson(target(), org.orgId, "guest");
    expect((await resend(target(), member.userId, org.admin.cookie)).status).toBe(204);
    expect((await resend(target(), guest.userId, org.admin.cookie)).status).toBe(204);
  });

  test("members and guests are forbidden; an admin cannot resend to an invited owner or admin; an owner can", async () => {
    const org = await orgWithRoles(target());
    const invitedMember = await invitedPerson(target(), org.orgId, "member");
    await expectErrorEnvelope(await resend(target(), invitedMember.userId, org.member.cookie), "permission_denied");
    await expectErrorEnvelope(await resend(target(), invitedMember.userId, org.guest.cookie), "permission_denied");

    const invitedOwner = await invitedPerson(target(), org.orgId, "owner");
    const invitedAdmin = await invitedPerson(target(), org.orgId, "admin");
    await expectErrorEnvelope(await resend(target(), invitedOwner.userId, org.admin.cookie), "permission_denied");
    await expectErrorEnvelope(await resend(target(), invitedAdmin.userId, org.admin.cookie), "permission_denied");
    expect((await resend(target(), invitedOwner.userId, org.owner.cookie)).status).toBe(204);
    expect((await resend(target(), invitedAdmin.userId, org.owner.cookie)).status).toBe(204);
  });

  test("an active or a deactivated target is invite_not_pending", async () => {
    const org = await orgWithRoles(target());
    await expectErrorEnvelope(await resend(target(), org.member.userId, org.owner.cookie), "invite_not_pending");

    const invited = await invitedPerson(target(), org.orgId);
    await json(await api(target(), "POST", `/v1/admin/users/${invited.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    await expectErrorEnvelope(await resend(target(), invited.userId, org.owner.cookie), "invite_not_pending");

    await json(await api(target(), "POST", `/v1/admin/users/${org.guest.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    await expectErrorEnvelope(await resend(target(), org.guest.userId, org.owner.cookie), "invite_not_pending");
  });

  test("the caller themselves is invite_not_pending, never a resend", async () => {
    const org = await orgWithRoles(target());
    await expectErrorEnvelope(await resend(target(), org.owner.userId, org.owner.cookie), "invite_not_pending");
  });

  test("another org's invited user and an unknown id are not_found; a malformed id is invalid_request", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const elsewhere = await invitedPerson(target(), other.orgId);
    await expectErrorEnvelope(await resend(target(), elsewhere.userId, org.owner.cookie), "not_found");
    await expectErrorEnvelope(await resend(target(), Bun.randomUUIDv7(), org.owner.cookie), "not_found");
    await expectErrorEnvelope(await resend(target(), "not-a-uuid", org.owner.cookie), "invalid_request");
  });

  test("an invited user who also belongs to another org is permission_denied", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const elsewhere = await target().fixtures.createOrg();
    await target().fixtures.addMembership(elsewhere, invited.userId, "member");
    await expectErrorEnvelope(await resend(target(), invited.userId, org.owner.cookie), "permission_denied");
  });

  test("three resends per user per window; the fourth is rate_limited with Retry-After and is not audited", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    for (let i = 0; i < 3; i += 1) {
      expect((await resend(target(), invited.userId, org.owner.cookie)).status).toBe(204);
    }
    const limited = await resend(target(), invited.userId, org.admin.cookie);
    const retryAfter = Number(limited.headers.get("retry-after"));
    await expectErrorEnvelope(limited, "rate_limited");
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(15 * 60);
    const actions = await auditActions(target(), org.orgId);
    expect(actions.filter((a) => a === "member.invite_resent")).toHaveLength(3);

    // The limit is per target user: another invited user in the same org still gets one.
    const second = await invitedPerson(target(), org.orgId);
    expect((await resend(target(), second.userId, org.owner.cookie)).status).toBe(204);
  });

  test("a refused resend leaves the earlier link working", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const token = randomToken();
    await target().fixtures.setAuthToken(invited.userId, "invite", token);
    await expectErrorEnvelope(await resend(target(), invited.userId, org.member.cookie), "permission_denied");
    const accepted = await api(target(), "POST", "/v1/auth/invites/accept", { body: { token, password: PASSWORD } });
    expect(accepted.status).toBe(200);
    // Once accepted, the person is active and a resend is refused.
    await expectErrorEnvelope(await resend(target(), invited.userId, org.owner.cookie), "invite_not_pending");
  });

  test("a person signed in as admin of one org still cannot reach a second org's users", async () => {
    const org = await orgWithRoles(target());
    const stranger = await person(target(), "owner");
    const invited = await invitedPerson(target(), org.orgId);
    await expectErrorEnvelope(await resend(target(), invited.userId, stranger.cookie), "not_found");
  });
});
