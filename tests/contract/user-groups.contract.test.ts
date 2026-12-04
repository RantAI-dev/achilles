// Contract for W2-7 user groups: org admins keep groups that span departments, members list them and
// resolve them to their active members (for @mention and bulk access), guests see none of it, and
// one org never reaches another org's groups. Written by the lead before the build; do not edit to
// make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, invitedPerson, json, orgWithRoles, type Page, person, type Person } from "./org-fixtures.ts";

interface UserGroup {
  id: string;
  handle: string;
  name: string;
  description: string;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

interface DirectoryEntry {
  id: string;
  displayName: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function handle(): string {
  return `g-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
}

setDefaultTimeout(30_000);

describeContract("contacts.groups", (target) => {
  async function create(caller: Person, body: Record<string, unknown> = {}): Promise<UserGroup> {
    const request = { handle: handle(), name: "Launch crew", ...body };
    return json<UserGroup>(await api(target(), "POST", "/v1/user-groups", { cookie: caller.cookie, body: request }), 201);
  }

  async function resolve(caller: Person, groupId: string): Promise<string[]> {
    return (await allPages<DirectoryEntry>(target(), caller.cookie, `/v1/user-groups/${groupId}/members`)).map((e) => e.id);
  }

  async function fieldsOf(res: Response): Promise<string[]> {
    return (await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? [];
  }

  const sorted = (ids: string[]) => [...ids].sort();

  test("openapi.json documents the user group paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(
      expect.arrayContaining(["/v1/user-groups", "/v1/user-groups/{groupId}", "/v1/user-groups/{groupId}/members", "/v1/user-groups/{groupId}/members/{userId}"]),
    );
  });

  test("an admin creates a group across departments; 201, exact shape, trimmed fields, audited", async () => {
    const org = await orgWithRoles(target());
    const h = handle();
    const res = await api(target(), "POST", "/v1/user-groups", {
      cookie: org.admin.cookie,
      body: { handle: h, name: "  Q4 Launch  ", description: "Cross-team", memberIds: [org.member.userId, org.owner.userId] },
    });
    const group = await json<UserGroup>(res, 201);
    expect(Object.keys(group).sort()).toEqual(["createdAt", "description", "handle", "id", "memberCount", "name", "updatedAt"]);
    expect(group.handle).toBe(h);
    expect(group.name).toBe("Q4 Launch");
    expect(group.description).toBe("Cross-team");
    expect(group.memberCount).toBe(2);
    expect(group.createdAt).toMatch(ISO);
    expectCamelCaseKeys(group);
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("user_group.created");
    expect(actions).toContain("permission.granted");

    const bare = await create(org.owner);
    expect(bare.description).toBe("");
    expect(bare.memberCount).toBe(0);
  });

  test("members list and read groups of their org only; pages carry a nextCursor", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const a = await create(org.admin);
    const b = await create(org.admin);
    const foreign = await create(other.admin);
    const rows = await allPages<UserGroup>(target(), org.member.cookie, "/v1/user-groups");
    expect(sorted(rows.map((g) => g.id))).toEqual(sorted([a.id, b.id]));
    const first = await json<Page<UserGroup>>(await api(target(), "GET", "/v1/user-groups?limit=1", { cookie: org.member.cookie }), 200);
    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const one = await json<UserGroup>(await api(target(), "GET", `/v1/user-groups/${a.id}`, { cookie: org.member.cookie }), 200);
    expect(one.id).toBe(a.id);
    for (const path of [`/v1/user-groups/${foreign.id}`, `/v1/user-groups/${foreign.id}/members`, `/v1/user-groups/${Bun.randomUUIDv7()}`]) {
      await expectErrorEnvelope(await api(target(), "GET", path, { cookie: org.member.cookie }), "not_found");
    }
    await expectErrorEnvelope(await api(target(), "GET", "/v1/user-groups/not-a-uuid", { cookie: org.member.cookie }), "invalid_request");
  });

  test("guests get 403 on every group route; members get 403 on writes; no session is 401", async () => {
    const org = await orgWithRoles(target());
    const group = await create(org.admin, { memberIds: [org.member.userId] });
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/v1/user-groups"],
      ["GET", `/v1/user-groups/${group.id}`],
      ["GET", `/v1/user-groups/${group.id}/members`],
      ["POST", "/v1/user-groups", { handle: handle(), name: "x" }],
      ["PATCH", `/v1/user-groups/${group.id}`, { name: "y" }],
      ["DELETE", `/v1/user-groups/${group.id}`],
      ["POST", `/v1/user-groups/${group.id}/members`, { userId: org.admin.userId }],
      ["DELETE", `/v1/user-groups/${group.id}/members/${org.member.userId}`],
    ];
    for (const [method, path, body] of routes) {
      await expectErrorEnvelope(await api(target(), method, path, { cookie: org.guest.cookie, body }), "permission_denied");
      await expectErrorEnvelope(await api(target(), method, path, { body }), "unauthenticated");
    }
    for (const [method, path, body] of routes.slice(3)) {
      await expectErrorEnvelope(await api(target(), method, path, { cookie: org.member.cookie, body }), "permission_denied");
    }
  });

  test("bad input is 400 on the field; a taken handle is 409 in the same org only", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const gone = await person(target(), "member", org.orgId);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    const post = (body: Record<string, unknown>) => api(target(), "POST", "/v1/user-groups", { cookie: org.admin.cookie, body: { handle: handle(), name: "n", ...body } });
    expect(await fieldsOf(await post({ handle: "Bad Handle" }))).toContain("/handle");
    expect(await fieldsOf(await post({ handle: "@q4" }))).toContain("/handle");
    expect(await fieldsOf(await post({ name: "  " }))).toContain("/name");
    expect(await fieldsOf(await post({ name: "x".repeat(121) }))).toContain("/name");
    expect(await fieldsOf(await post({ description: "x".repeat(501) }))).toContain("/description");
    expect(await fieldsOf(await post({ memberIds: [org.member.userId, org.guest.userId] }))).toContain("/memberIds/1");
    expect(await fieldsOf(await post({ memberIds: [other.member.userId] }))).toContain("/memberIds/0");
    expect(await fieldsOf(await post({ memberIds: [gone.userId] }))).toContain("/memberIds/0");
    expect(await fieldsOf(await post({ memberIds: [Bun.randomUUIDv7()] }))).toContain("/memberIds/0");
    await expectErrorEnvelope(await post({ colour: "red" }), "invalid_request");

    const taken = await create(org.admin);
    await expectErrorEnvelope(await post({ handle: taken.handle }), "conflict");
    await create(other.admin, { handle: taken.handle });
    for (const field of ["handle", "name", "description"]) {
      const res = await api(target(), "PATCH", `/v1/user-groups/${taken.id}`, { cookie: org.admin.cookie, body: { [field]: null } });
      expect(await fieldsOf(res)).toContain(`/${field}`);
    }
  });

  test("a team's handle does not block a group handle", async () => {
    const org = await orgWithRoles(target());
    const h = handle();
    await json(await api(target(), "POST", "/v1/teams", { cookie: org.admin.cookie, body: { handle: h, name: "Team", leadId: org.member.userId } }), 201);
    expect((await create(org.admin, { handle: h })).handle).toBe(h);
  });

  test("an admin updates handle, name and description; a taken handle is 409; audited", async () => {
    const org = await orgWithRoles(target());
    const a = await create(org.admin);
    const b = await create(org.admin);
    const h = handle();
    const updated = await json<UserGroup>(
      await api(target(), "PATCH", `/v1/user-groups/${a.id}`, { cookie: org.admin.cookie, body: { handle: h, name: " Renamed ", description: "New" } }),
      200,
    );
    expect(updated.handle).toBe(h);
    expect(updated.name).toBe("Renamed");
    expect(updated.description).toBe("New");
    await expectErrorEnvelope(await api(target(), "PATCH", `/v1/user-groups/${b.id}`, { cookie: org.admin.cookie, body: { handle: h } }), "conflict");
    expect(await auditActions(target(), org.orgId)).toContain("user_group.updated");
  });

  test("resolve returns active members in id order and leaves out invited and deactivated ones", async () => {
    const org = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const gone = await person(target(), "member", org.orgId);
    const group = await create(org.admin, { memberIds: [org.member.userId, org.owner.userId, invited.userId, gone.userId] });
    expect(group.memberCount).toBe(4);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/deactivate`, { cookie: org.owner.cookie }), 200);

    const ids = await resolve(org.member, group.id);
    expect(ids).toEqual(sorted([org.member.userId, org.owner.userId]));
    const page = await json<Page<Record<string, unknown>>>(await api(target(), "GET", `/v1/user-groups/${group.id}/members?limit=1`, { cookie: org.member.cookie }), 200);
    expect(page.data).toHaveLength(1);
    expect(page.nextCursor).not.toBeNull();
    expect(Object.keys(page.data[0])).toEqual(expect.arrayContaining(["id", "displayName", "email", "role", "departmentId", "jobTitle", "timeZone", "workingHours"]));
    const read = await json<UserGroup>(await api(target(), "GET", `/v1/user-groups/${group.id}`, { cookie: org.member.cookie }), 200);
    expect(read.memberCount).toBe(3);
  });

  test("an admin adds and removes members; repeats are 409 and 404; ineligible users are 400", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const group = await create(org.admin);
    const add = (userId: string) => api(target(), "POST", `/v1/user-groups/${group.id}/members`, { cookie: org.admin.cookie, body: { userId } });
    const remove = (userId: string) => api(target(), "DELETE", `/v1/user-groups/${group.id}/members/${userId}`, { cookie: org.admin.cookie });

    const added = await json<DirectoryEntry>(await add(org.member.userId), 201);
    expect(added.id).toBe(org.member.userId);
    await expectErrorEnvelope(await add(org.member.userId), "conflict");
    expect(await fieldsOf(await add(org.guest.userId))).toContain("/userId");
    expect(await fieldsOf(await add(other.member.userId))).toContain("/userId");
    expect(await fieldsOf(await add("not-a-uuid"))).toContain("/userId");
    expect(await resolve(org.member, group.id)).toEqual([org.member.userId]);

    expect((await remove(org.member.userId)).status).toBe(204);
    await expectErrorEnvelope(await remove(org.member.userId), "not_found");
    expect(await resolve(org.member, group.id)).toEqual([]);
    const actions = await auditActions(target(), org.orgId);
    expect(actions).toContain("user_group.member_added");
    expect(actions).toContain("user_group.member_removed");
    expect(actions).toContain("permission.revoked");
  });

  test("delete removes the group and its roster; another org's group is 404; audited", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const group = await create(org.admin, { memberIds: [org.member.userId] });
    const foreign = await create(other.admin);
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/user-groups/${foreign.id}`, { cookie: org.admin.cookie }), "not_found");
    expect((await api(target(), "DELETE", `/v1/user-groups/${group.id}`, { cookie: org.owner.cookie })).status).toBe(204);
    await expectErrorEnvelope(await api(target(), "GET", `/v1/user-groups/${group.id}`, { cookie: org.member.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "GET", `/v1/user-groups/${group.id}/members`, { cookie: org.member.cookie }), "not_found");
    expect(await auditActions(target(), org.orgId)).toContain("user_group.deleted");
  });
});
