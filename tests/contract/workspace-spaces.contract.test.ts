// Contract for the W4-2a Spaces: company, team and private visibility, the creation policy, the team
// default Space, and the statuses, codes and shapes of /v1/workspace/spaces and /settings. Written by the
// lead before the build; do not edit to make them pass. Numbers (A1, A2, ...) refer to the W4-2a plan,
// section 8. Both targets: the demo door serves these routes (W4-2w).
import { expect, setDefaultTimeout, test } from "bun:test";

import type { ErrorEnvelope } from "./harness.ts";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { api, createTeam, json, orgWithRoles, person, type Page, type Person, type TeamBody } from "./org-fixtures.ts";
import {
  type Space,
  type SpaceCreationPolicy,
  type SpaceMember,
  type SpaceSettings,
  syncOrgTuples,
} from "./workspace-fixtures.ts";

const SPACES = "/v1/workspace/spaces";
const SETTINGS = "/v1/workspace/settings";

// Each test signs several people in, and every sign-in is one argon2id hash on each side.
setDefaultTimeout(30_000);

function spacePath(id: string, rest = ""): string {
  return `${SPACES}/${id}${rest}`;
}

/** The field pointers of a 400 invalid_request, such as "/visibility". */
function fieldsOf(envelope: ErrorEnvelope): string[] {
  return (envelope.error.errors ?? []).map((error) => error.field);
}

describeContract("workspace-spaces", (target) => {
  async function createSpace(caller: Person, body: Record<string, unknown>): Promise<Space> {
    return json<Space>(await api(target(), "POST", SPACES, { cookie: caller.cookie, body }), 201);
  }

  async function getSpace(caller: Person, id: string): Promise<Space> {
    return json<Space>(await api(target(), "GET", spacePath(id), { cookie: caller.cookie }), 200);
  }

  async function membersOf(caller: Person, id: string): Promise<SpaceMember[]> {
    const page = await json<Page<SpaceMember>>(await api(target(), "GET", spacePath(id, "/members"), { cookie: caller.cookie }), 200);
    return page.data;
  }

  async function setPolicy(owner: Person, spaceCreationPolicy: SpaceCreationPolicy): Promise<void> {
    await json<SpaceSettings>(await api(target(), "PATCH", SETTINGS, { cookie: owner.cookie, body: { spaceCreationPolicy } }), 200);
  }

  test("A1: a company Space: members view it, guests do not, managers manage, and defaultAccess alone grants edit", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const space = await createSpace(org.owner, { name: "Company handbook", visibility: "company" });
    expect(space.defaultAccess).toBe("view");
    expect(space.teamId).toBeNull();
    expectCamelCaseKeys(space);

    expect((await getSpace(org.member, space.id)).access).toEqual({ role: "viewer", canManage: false, canCreateAssets: false });
    await expectErrorEnvelope(await api(target(), "GET", spacePath(space.id), { cookie: org.guest.cookie }), "not_found");
    expect((await getSpace(org.owner, space.id)).access.canManage).toBe(true);
    expect((await getSpace(org.admin, space.id)).access.canManage).toBe(true);
    await expectErrorEnvelope(
      await api(target(), "PATCH", spacePath(space.id), { cookie: org.member.cookie, body: { name: "Mine" } }),
      "permission_denied",
    );

    const flipped = await json<Space>(
      await api(target(), "PATCH", spacePath(space.id), { cookie: org.owner.cookie, body: { defaultAccess: "edit" } }),
      200,
    );
    expect(flipped.defaultAccess).toBe("edit");
    expect((await getSpace(org.member, space.id)).access).toEqual({ role: "editor", canManage: false, canCreateAssets: true });
    // The flip wrote no member row: a company Space keeps no member rows (rule 9).
    expect((await membersOf(org.owner, space.id)).map((member) => member.userId)).not.toContain(org.member.userId);
  });

  test("A2: a team Space follows the team's members and lead; a lead change moves manage rights with no Space write", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const lead = await person(target(), "member", org.orgId);
    const teamMate = await person(target(), "member", org.orgId);
    const outsider = await person(target(), "member", org.orgId);
    const team: TeamBody = await createTeam(target(), org.owner, {
      leadId: lead.userId,
      memberIds: [lead.userId, teamMate.userId],
      autoSpace: true,
    });
    const spaceId = team.defaultSpaceId;
    if (spaceId === null) throw new Error("autoSpace: true gave the team no default Space");

    const space = await getSpace(teamMate, spaceId);
    expect(space.visibility).toBe("team");
    expect(space.teamId).toBe(team.id);
    expect(space.access.canManage).toBe(false);
    expect((await getSpace(lead, spaceId)).access.canManage).toBe(true);
    expect((await getSpace(org.admin, spaceId)).access.canManage).toBe(true);
    await expectErrorEnvelope(await api(target(), "GET", spacePath(spaceId), { cookie: outsider.cookie }), "not_found");

    const before = await getSpace(org.owner, spaceId);
    await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { leadId: teamMate.userId } }),
      200,
    );
    expect((await getSpace(teamMate, spaceId)).access.canManage).toBe(true);
    expect((await getSpace(lead, spaceId)).access.canManage).toBe(false);
    // The lead change rewrote tuples and wrote nothing on the Space itself.
    expect((await getSpace(org.owner, spaceId)).updatedAt).toBe(before.updatedAt);
  });

  test("A3: a private Space is hidden from an org admin who is not listed, and its last manager cannot leave", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const listed = await person(target(), "member", org.orgId);
    const space = await createSpace(org.owner, {
      name: "Board prep",
      visibility: "private",
      managerIds: [org.owner.userId],
      memberIds: [listed.userId],
    });
    expect(space.access.canManage).toBe(true);
    expect((await getSpace(listed, space.id)).visibility).toBe("private");

    await expectErrorEnvelope(await api(target(), "GET", spacePath(space.id), { cookie: org.admin.cookie }), "not_found");
    await expectErrorEnvelope(
      await api(target(), "PATCH", spacePath(space.id), { cookie: org.admin.cookie, body: { name: "Taken" } }),
      "not_found",
    );
    const adminList = await json<Page<Space>>(await api(target(), "GET", SPACES, { cookie: org.admin.cookie }), 200);
    expect(adminList.data.map((listedSpace) => listedSpace.id)).not.toContain(space.id);
    await expectErrorEnvelope(
      await api(target(), "GET", `/v1/workspace/assets?view=space&spaceId=${space.id}`, { cookie: org.admin.cookie }),
      "not_found",
    );

    // The last manager cannot be removed or demoted (rule 10).
    await expectErrorEnvelope(
      await api(target(), "DELETE", spacePath(space.id, `/members/${org.owner.userId}`), { cookie: org.owner.cookie }),
      "conflict",
    );
    await expectErrorEnvelope(
      await api(target(), "PUT", spacePath(space.id, `/members/${org.owner.userId}`), {
        cookie: org.owner.cookie,
        body: { role: "member" },
      }),
      "conflict",
    );
  });

  test("A10: the creation policy decides who creates a Space, for each caller role", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const lead = await person(target(), "member", org.orgId);
    await createTeam(target(), org.owner, { leadId: lead.userId, memberIds: [lead.userId] });
    const callers: Record<"owner" | "admin" | "lead" | "member" | "guest", Person> = {
      owner: org.owner,
      admin: org.admin,
      lead,
      member: org.member,
      guest: org.guest,
    };
    const expected: Record<SpaceCreationPolicy, Record<keyof typeof callers, 201 | 403>> = {
      admins_only: { owner: 201, admin: 201, lead: 403, member: 403, guest: 403 },
      admins_and_leads: { owner: 201, admin: 201, lead: 201, member: 403, guest: 403 },
      all_members: { owner: 201, admin: 201, lead: 201, member: 201, guest: 403 },
    };

    for (const policy of Object.keys(expected) as SpaceCreationPolicy[]) {
      await setPolicy(org.owner, policy);
      for (const role of Object.keys(callers) as (keyof typeof callers)[]) {
        const res = await api(target(), "POST", SPACES, {
          cookie: callers[role].cookie,
          body: { name: `${policy} ${role}`, visibility: "private" },
        });
        if (expected[policy][role] === 201) await json<Space>(res, 201);
        else await expectErrorEnvelope(res, "permission_denied");
      }
    }
  });

  test("A11: PATCH autoSpace false to true creates the team Space, true to false deletes nothing, and a team Space refuses visibility and teamId changes", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const lead = await person(target(), "member", org.orgId);
    const team = await createTeam(target(), org.owner, { leadId: lead.userId });
    expect(team.defaultSpaceId).toBeNull();

    const on = await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { autoSpace: true } }),
      200,
    );
    expect(on.autoSpace).toBe(true);
    const spaceId = on.defaultSpaceId;
    if (spaceId === null) throw new Error("autoSpace false to true created no team Space");
    expect((await getSpace(org.owner, spaceId)).visibility).toBe("team");

    const off = await json<TeamBody>(
      await api(target(), "PATCH", `/v1/teams/${team.id}`, { cookie: org.admin.cookie, body: { autoSpace: false } }),
      200,
    );
    expect(off.autoSpace).toBe(false);
    expect((await getSpace(org.owner, spaceId)).id).toBe(spaceId);

    await expectErrorEnvelope(
      await api(target(), "PATCH", spacePath(spaceId), { cookie: org.owner.cookie, body: { visibility: "company" } }),
      "conflict",
    );
    const otherTeam = await createTeam(target(), org.owner, { leadId: lead.userId });
    await expectErrorEnvelope(
      await api(target(), "PATCH", spacePath(spaceId), { cookie: org.owner.cookie, body: { teamId: otherTeam.id } }),
      "conflict",
    );
  });

  test("A16 (Spaces): statuses, codes, camelCase keys, list shape, 404 for anything unseen, guest rules", async () => {
    const org = await orgWithRoles(target());
    await syncOrgTuples(target(), org.orgId);
    const hidden = await createSpace(org.owner, { name: "Hidden", visibility: "private", managerIds: [org.owner.userId] });
    const company = await createSpace(org.owner, { name: "Shared", visibility: "company" });

    // A bad field is a 400 invalid_request that names the field.
    const badVisibility = await api(target(), "POST", SPACES, {
      cookie: org.owner.cookie,
      body: { name: "Bad", visibility: "sometimes" },
    });
    expect(fieldsOf(await expectErrorEnvelope(badVisibility, "invalid_request"))).toContain("/visibility");
    await expectErrorEnvelope(await api(target(), "GET", `${SPACES}?sort=createdAt`, { cookie: org.owner.cookie }), "invalid_request");

    // Anything the caller cannot view is 404, never 403.
    await expectErrorEnvelope(await api(target(), "GET", spacePath(hidden.id), { cookie: org.member.cookie }), "not_found");
    await expectErrorEnvelope(
      await api(target(), "PATCH", spacePath(hidden.id), { cookie: org.member.cookie, body: { name: "Mine" } }),
      "not_found",
    );

    // A guest lists 200 with no Space, even though a company Space exists.
    const guestList = await json<Page<Space>>(await api(target(), "GET", SPACES, { cookie: org.guest.cookie }), 200);
    expect(guestList.data).toEqual([]);
    expect(guestList.nextCursor).toBeNull();
    await expectErrorEnvelope(await api(target(), "GET", SETTINGS, { cookie: org.guest.cookie }), "permission_denied");

    const ownerList = await json<Page<Space>>(await api(target(), "GET", SPACES, { cookie: org.owner.cookie }), 200);
    expect(Object.keys(ownerList).sort()).toEqual(["data", "nextCursor"]);
    expectCamelCaseKeys(ownerList);
    expect(Object.keys(company).sort()).toEqual(
      ["access", "createdAt", "defaultAccess", "description", "icon", "id", "isTeamDefault", "name", "teamId", "updatedAt", "visibility"].sort(),
    );

    // Settings: the default policy, the caller's own flag, an unknown policy, and a member who cannot change it.
    expect(await json<SpaceSettings>(await api(target(), "GET", SETTINGS, { cookie: org.member.cookie }), 200)).toEqual({
      spaceCreationPolicy: "admins_and_leads",
      canCreateSpace: false,
    });
    const unknownPolicy = await api(target(), "PATCH", SETTINGS, {
      cookie: org.owner.cookie,
      body: { spaceCreationPolicy: "anyone" },
    });
    expect(fieldsOf(await expectErrorEnvelope(unknownPolicy, "invalid_request"))).toContain("/spaceCreationPolicy");
    await expectErrorEnvelope(
      await api(target(), "PATCH", SETTINGS, { cookie: org.member.cookie, body: { spaceCreationPolicy: "all_members" } }),
      "permission_denied",
    );
  });
});
