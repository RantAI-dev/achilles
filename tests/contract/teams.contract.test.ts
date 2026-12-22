// Contract for W1-4 teams: org admins manage teams, a team lead manages only their own team's
// roster, guests see no team at all, and one org never reaches another org's teams. Written by the
// lead before the build; do not edit to make them pass. Behaviour numbers refer to the W1-4 plan.
// W1-8b: setup that has no endpoint goes through target().fixtures, so the suite also runs against the
// demo transport (harness.ts); no assertion changed.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import {
  allPages,
  api,
  auditActions,
  createTeam,
  deactivateInDb,
  invitedPerson,
  json,
  orgWithRoles,
  person,
  type TeamBody,
} from "./org-fixtures.ts";
import { syncOrgTuples } from "./workspace-fixtures.ts";

interface TeamMember {
  userId: string;
  displayName: string;
  email: string;
  isLead: boolean;
  addedAt: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function handle(): string {
  return `h-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
}

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

describeContract("teams", (target) => {
  test("openapi.json documents the team paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining(["/v1/teams", "/v1/teams/{teamId}", "/v1/teams/{teamId}/members", "/v1/teams/{teamId}/members/{userId}"]),
    );
  });

  test("14: an admin creates a team with its lead and members; 201 and audited", async () => {
    const org = await orgWithRoles(target());
    const extra = await person(target(), "member", org.orgId);
    const h = handle();
    const res = await api(target(), "POST", "/v1/teams", {
      cookie: org.admin.cookie,
      body: { handle: h, name: "  Platform  ", description: "Core", leadId: org.member.userId, memberIds: [extra.userId, org.member.userId], autoSpace: true },
    });
    const team = await json<TeamBody>(res, 201);
    expect(Object.keys(team).sort()).toEqual(
      ["autoSpace", "createdAt", "defaultSpaceId", "description", "handle", "id", "leadId", "memberCount", "name", "updatedAt"].sort(),
    );
    expect(team.handle).toBe(h);
    expect(team.name).toBe("Platform");
    expect(team.leadId).toBe(org.member.userId);
    expect(team.autoSpace).toBe(true);
    // W4-2a (A11): autoSpace provisions the team Space on both doors.
    const spaceId = team.defaultSpaceId;
    if (spaceId === null) throw new Error("autoSpace: true gave the team no default Space");
    // The admin is neither lead nor member, so the org tuples must exist before the admin can view the Space.
    await syncOrgTuples(target(), org.orgId);
    const space = await json<{ visibility: string }>(
      await api(target(), "GET", `/v1/workspace/spaces/${spaceId}`, { cookie: org.admin.cookie }),
      200,
    );
    expect(space.visibility).toBe("team");
    expect(team.memberCount).toBe(2);
    expect(team.createdAt).toMatch(ISO);
    expectCamelCaseKeys(team);
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("team.created");
    expect(actions).toContain("permission.granted");

    const defaults = await createTeam(target(), org.owner, { leadId: org.admin.userId });
    expect(defaults.autoSpace).toBe(false);
    expect(defaults.description).toBe("");
    expect(defaults.memberCount).toBe(1);
  });

  test("12, 13: members list and read teams; a guest gets 403; another org's team is 404", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const team = await createTeam(target(), org.owner, { leadId: org.member.userId });
    const foreign = await createTeam(target(), other.owner, { leadId: other.member.userId });
    const listed = await allPages<TeamBody>(target(), org.member.cookie, "/v1/teams");
    expect(listed.map((t) => t.id)).toEqual([team.id]);
    expect((await json<TeamBody>(await api(target(), "GET", `/v1/teams/${team.id}`, { cookie: org.member.cookie }), 200)).id).toBe(team.id);
    await expectErrorEnvelope(await api(target(), "GET", `/v1/teams/${foreign.id}`, { cookie: org.admin.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", "/v1/teams", { cookie: org.guest.cookie }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/teams/${team.id}`, { cookie: org.guest.cookie }), "permission_denied");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/teams/${team.id}/members`, { cookie: org.guest.cookie }), "permission_denied");
  });

  test("14: only owner or admin creates; a handle is unique per org but reusable across orgs", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const h = handle();
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/teams", { cookie: org.member.cookie, body: { handle: h, name: "X", leadId: org.member.userId } }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/teams", { cookie: org.guest.cookie, body: { handle: h, name: "X", leadId: org.member.userId } }),
      "permission_denied",
    );
    await createTeam(target(), org.admin, { leadId: org.member.userId, handle: h });
    await expectErrorEnvelope(
      await api(target(), "POST", "/v1/teams", { cookie: org.admin.cookie, body: { handle: h, name: "Again", leadId: org.member.userId } }),
      "conflict",
    );
    await createTeam(target(), other.admin, { leadId: other.member.userId, handle: h });
  });

  test("14: a handle must already be lowercase and valid", async () => {
    const org = await orgWithRoles(target());
    for (const bad of ["Upper", "-lead", "", "has space", "a".repeat(51)]) {
      const body = await expectErrorEnvelope(
        await api(target(), "POST", "/v1/teams", { cookie: org.admin.cookie, body: { handle: bad, name: "X", leadId: org.member.userId } }),
        "invalid_request",
      );
      expect(body.error.errors?.map((e) => e.field)).toContain("/handle");
    }
  });

  test("15: the lead and members must be non-guest, non-deactivated members of this org", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const gone = await person(target(), "member", org.orgId);
    await deactivateInDb(target(), org.orgId, gone.userId);
    const invited = await invitedPerson(target(), org.orgId);
    const create = (body: Record<string, unknown>) => api(target(), "POST", "/v1/teams", { cookie: org.admin.cookie, body: { handle: handle(), name: "X", ...body } });
    const fields = async (res: Response) => (await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? [];

    expect(await fields(await create({ leadId: org.guest.userId }))).toContain("/leadId");
    expect(await fields(await create({ leadId: other.member.userId }))).toContain("/leadId");
    expect(await fields(await create({ leadId: gone.userId }))).toContain("/leadId");
    expect(await fields(await create({ leadId: Bun.randomUUIDv7() }))).toContain("/leadId");
    expect(await fields(await create({ leadId: org.member.userId, memberIds: [org.admin.userId, org.guest.userId] }))).toContain("/memberIds/1");
    expect(await fields(await create({ leadId: org.member.userId, memberIds: [other.member.userId] }))).toContain("/memberIds/0");
    // An invited member is eligible.
    expect((await create({ leadId: org.member.userId, memberIds: [invited.userId] })).status).toBe(201);
  });

  test("16: an admin updates a team and moves the lead; the old lead stays a member", async () => {
    const org = await orgWithRoles(target());
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId });
    const h = handle();
    const res = await api(target(), "PATCH", `/v1/teams/${team.id}`, {
      cookie: org.admin.cookie,
      body: { handle: h, name: "Renamed", description: "New", leadId: org.admin.userId, autoSpace: true },
    });
    const updated = await json<TeamBody>(res, 200);
    expect(updated).toMatchObject({ handle: h, name: "Renamed", description: "New", leadId: org.admin.userId, autoSpace: true, memberCount: 2 });
    const members = await allPages<TeamMember>(target(), org.member.cookie, `/v1/teams/${team.id}/members`);
    expect(members.find((m) => m.userId === org.admin.userId)?.isLead).toBe(true);
    expect(members.find((m) => m.userId === org.member.userId)?.isLead).toBe(false);
    expect(await auditActions(target(), org.orgId)).toContain("team.updated");
    // The old lead lost the lead powers: adding a member is now refused.
    const extra = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/teams/${team.id}/members`, { cookie: org.member.cookie, body: { userId: extra.userId } }),
      "permission_denied",
    );
    // {} and an unchanged handle are fine.
    expect((await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: {} })).status).toBe(200);
    expect((await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { handle: h } })).status).toBe(200);
  });

  test("16: a team lead cannot change the team itself; explicit nulls are 400", async () => {
    const org = await orgWithRoles(target());
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId });
    for (const body of [{ name: "Mine" }, { handle: handle() }, { leadId: org.admin.userId }, { autoSpace: true }]) {
      await expectErrorEnvelope(await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.member.cookie, body }), "permission_denied");
    }
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/teams/${team.id}`, { cookie: org.member.cookie }), "permission_denied");
    for (const field of ["leadId", "handle", "name", "description", "autoSpace"]) {
      const body = await expectErrorEnvelope(
        await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { [field]: null } }),
        "invalid_request",
      );
      expect(body.error.errors?.map((e) => e.field)).toContain(`/${field}`);
    }
  });

  test("17: an admin deletes a team; it and its lead powers are gone", async () => {
    const org = await orgWithRoles(target());
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId });
    expect((await api(target(), "DELETE", `/v1/teams/${team.id}`, { cookie: org.admin.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", `/v1/teams/${team.id}`, { cookie: org.admin.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/teams/${team.id}`, { cookie: org.admin.cookie }), "not_found");
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("team.deleted");
    expect(actions).toContain("permission.revoked");
  });

  test("19, 20: the lead adds and removes members of their own team only", async () => {
    const org = await orgWithRoles(target());
    const otherLead = await person(target(), "member", org.orgId);
    const newcomer = await person(target(), "member", org.orgId);
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId });
    const otherTeam = await createTeam(target(), org.admin, { leadId: otherLead.userId });

    const added = await api(target(), "POST", `/v1/teams/${team.id}/members`, { cookie: org.member.cookie, body: { userId: newcomer.userId } });
    const member = await json<TeamMember>(added, 201);
    expect(member).toMatchObject({ userId: newcomer.userId, isLead: false });
    expect(member.addedAt).toMatch(ISO);
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/teams/${team.id}/members`, { cookie: org.member.cookie, body: { userId: newcomer.userId } }),
      "conflict",
    );
    // Another team's lead and a plain member get 403.
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/teams/${otherTeam.id}/members`, { cookie: org.member.cookie, body: { userId: newcomer.userId } }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "DELETE", `/v1/teams/${team.id}/members/${newcomer.userId}`, { cookie: otherLead.cookie }),
      "permission_denied",
    );
    expect((await api(target(), "DELETE", `/v1/teams/${team.id}/members/${newcomer.userId}`, { cookie: org.member.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/teams/${team.id}/members/${newcomer.userId}`, { cookie: org.member.cookie }), "not_found");
    // The lead cannot be removed until the lead changes.
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/teams/${team.id}/members/${org.member.userId}`, { cookie: org.admin.cookie }), "conflict");
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("team.member_added");
    expect(actions).toContain("team.member_removed");
  });

  test("19: eligibility is checked before duplicates; guests and other orgs are 400 at /userId", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId, memberIds: [org.admin.userId] });
    await deactivateInDb(target(), org.orgId, org.admin.userId);
    for (const userId of [org.guest.userId, other.member.userId, org.admin.userId]) {
      const body = await expectErrorEnvelope(
        await api(target(), "POST", `/v1/teams/${team.id}/members`, { cookie: org.owner.cookie, body: { userId } }),
        "invalid_request",
      );
      expect(body.error.errors?.map((e) => e.field)).toContain("/userId");
    }
  });

  test("18, 12: deactivated members leave the roster view and the member count", async () => {
    const org = await orgWithRoles(target());
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId, memberIds: [org.admin.userId] });
    expect(team.memberCount).toBe(2);
    await deactivateInDb(target(), org.orgId, org.admin.userId);
    const members = await allPages<TeamMember>(target(), org.member.cookie, `/v1/teams/${team.id}/members`);
    expect(members.map((m) => m.userId)).toEqual([org.member.userId]);
    const again = await json<TeamBody>(await api(target(), "GET", `/v1/teams/${team.id}`, { cookie: org.member.cookie }), 200);
    expect(again.memberCount).toBe(1);
  });

  test("no team route reaches another org's team", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const foreign = await createTeam(target(), other.owner, { leadId: other.member.userId });
    const calls: [string, string, unknown?][] = [
      ["GET", `/v1/teams/${foreign.id}/members`],
      ["PATCH", `/v1/teams/${foreign.id}`, { name: "Mine" }],
      ["DELETE", `/v1/teams/${foreign.id}`],
      ["POST", `/v1/teams/${foreign.id}/members`, { userId: org.member.userId }],
      ["DELETE", `/v1/teams/${foreign.id}/members/${other.member.userId}`],
    ];
    for (const [method, path, body] of calls) {
      await expectErrorEnvelope(await api(target(), method, path, { cookie: org.owner.cookie, body }), "not_found");
    }
    const still = await json<TeamBody>(await api(target(), "GET", `/v1/teams/${foreign.id}`, { cookie: other.member.cookie }), 200);
    expect(still.name).toBe(foreign.name);
    expect(still.memberCount).toBe(1);
  });

  test("a guest gets 403 before a missing team's 404", async () => {
    const org = await orgWithRoles(target());
    const missing = Bun.randomUUIDv7();
    await expectErrorEnvelope(await api(target(), "GET", `/v1/teams/${missing}`, { cookie: org.guest.cookie }), "permission_denied");
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/teams/${missing}/members`, { cookie: org.guest.cookie, body: { userId: org.member.userId } }),
      "permission_denied",
    );
    await expectErrorEnvelope(await api(target(), "GET", `/v1/teams/${missing}`, { cookie: org.member.cookie }), "not_found");
  });

  test("concurrent lead changes leave exactly one lead with lead powers", async () => {
    const org = await orgWithRoles(target());
    const b = await person(target(), "member", org.orgId);
    const c = await person(target(), "member", org.orgId);
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId });
    await Promise.all([
      api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { leadId: b.userId } }),
      api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.owner.cookie, body: { leadId: c.userId } }),
    ]);
    const final = await json<TeamBody>(await api(target(), "GET", `/v1/teams/${team.id}`, { cookie: org.admin.cookie }), 200);
    const loser = final.leadId === b.userId ? c : b;
    expect([b.userId, c.userId]).toContain(final.leadId);
    const newcomer = await person(target(), "member", org.orgId);
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/teams/${team.id}/members`, { cookie: loser.cookie, body: { userId: newcomer.userId } }),
      "permission_denied",
    );
    await expectErrorEnvelope(
      await api(target(), "POST", `/v1/teams/${team.id}/members`, { cookie: org.member.cookie, body: { userId: newcomer.userId } }),
      "permission_denied",
    );
  });

  test("W4-28: an admin links and clears a company default Space; lead, member and guest get 403", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const team = await createTeam(target(), org.owner, { leadId: org.member.userId });
    const company = await json<{ id: string }>(
      await api(target(), "POST", "/v1/workspace/spaces", { cookie: org.owner.cookie, body: { name: "Company handbook", visibility: "company" } }),
      201,
    );
    for (const cookie of [org.member.cookie, org.guest.cookie]) {
      await expectErrorEnvelope(
        await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie, body: { defaultSpaceId: company.id } }),
        "permission_denied",
      );
    }
    const linked = await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { defaultSpaceId: company.id } }),
      200,
    );
    expect(linked.defaultSpaceId).toBe(company.id);
    // Absent leaves it; null clears it.
    const renamed = await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { name: "Renamed" } }),
      200,
    );
    expect(renamed.defaultSpaceId).toBe(company.id);
    const cleared = await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { defaultSpaceId: null } }),
      200,
    );
    expect(cleared.defaultSpaceId).toBeNull();
  });

  test("W4-28: missing, foreign, private and other-team Spaces give the same 400 at /defaultSpaceId", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const other = await orgWithRoles(target());
    await syncOrgTuples(target(), other.orgId);
    const team = await createTeam(target(), org.owner, { leadId: org.member.userId });
    const otherTeam = await createTeam(target(), org.owner, { leadId: org.member.userId });
    const makeSpace = async (cookie: string, body: Record<string, unknown>) =>
      (await json<{ id: string }>(await api(target(), "POST", "/v1/workspace/spaces", { cookie, body }), 201)).id;
    const privateId = await makeSpace(org.owner.cookie, { name: "Mine", visibility: "private", managerIds: [org.owner.userId] });
    const theirsId = await makeSpace(org.owner.cookie, { name: "Theirs", visibility: "team", teamId: otherTeam.id });
    const foreignId = await makeSpace(other.owner.cookie, { name: "Foreign", visibility: "company" });

    const answers: unknown[] = [];
    for (const defaultSpaceId of [Bun.randomUUIDv7(), foreignId, privateId, theirsId, "not-a-uuid"]) {
      const res = await api(target(), "PATCH", `/v1/teams/${team.id}`, {
        cookie: org.admin.cookie,
        body: { defaultSpaceId },
      });
      const body = await expectErrorEnvelope(res, "invalid_request");
      expect(body.error.errors?.map((e) => e.field)).toEqual(["/defaultSpaceId"]);
      answers.push(body.error.errors);
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    const after = await json<TeamBody>(await api(target(), "GET", `/v1/teams/${team.id}`, { cookie: org.admin.cookie }), 200);
    expect(after.defaultSpaceId).toBeNull();
  });

  test("W4-28: null while autoSpace turns on is 400; an id in the same call skips the automatic Space", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const team = await createTeam(target(), org.owner, { leadId: org.member.userId });
    const company = await json<{ id: string }>(
      await api(target(), "POST", "/v1/workspace/spaces", { cookie: org.owner.cookie, body: { name: "Company handbook", visibility: "company" } }),
      201,
    );
    const refused = await expectErrorEnvelope(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { autoSpace: true, defaultSpaceId: null } }),
      "invalid_request",
    );
    expect(refused.error.errors?.map((e) => e.field)).toContain("/defaultSpaceId");

    const linked = await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { autoSpace: true, defaultSpaceId: company.id } }),
      200,
    );
    expect(linked.autoSpace).toBe(true);
    expect(linked.defaultSpaceId).toBe(company.id);
  });

  test("directory teamIds name the caller's teams", async () => {
    const org = await orgWithRoles(target());
    const team = await createTeam(target(), org.admin, { leadId: org.member.userId });
    const entry = await json<{ teamIds: string[] }>(
      await api(target(), "GET", `/v1/contacts/directory/${org.member.userId}`, { cookie: org.admin.cookie }),
      200,
    );
    expect(entry.teamIds).toEqual([team.id]);
  });
});
