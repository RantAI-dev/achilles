// Contract for W2-7 departments: org admins keep a multi-level department tree per org, members read
// it, guests see none of it, and one org never reaches another org's departments. Written by the
// lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, invitedPerson, json, orgWithRoles, type Page, person, type Person } from "./org-fixtures.ts";

interface Department {
  id: string;
  name: string;
  parentId: string | null;
  headId: string | null;
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function uniqueName(prefix = "Dept"): string {
  return `${prefix} ${Bun.randomUUIDv7().slice(-8)}`;
}

setDefaultTimeout(30_000);

describeContract("contacts.departments", (target) => {
  async function create(caller: Person, body: Record<string, unknown>): Promise<Department> {
    return json<Department>(await api(target(), "POST", "/v1/departments", { cookie: caller.cookie, body }), 201);
  }

  async function setDepartment(admin: Person, userId: string, departmentId: string | null): Promise<void> {
    await json(await api(target(), "PATCH", `/v1/admin/users/${userId}/profile`, { cookie: admin.cookie, body: { departmentId } }), 200);
  }

  async function fieldsOf(res: Response): Promise<string[]> {
    return (await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? [];
  }

  test("openapi.json documents the department paths", () => {
    expect(Object.keys(openapi.paths)).toEqual(expect.arrayContaining(["/v1/departments", "/v1/departments/{departmentId}"]));
  });

  test("an admin creates a root and a child; 201, exact shape, trimmed name, audited", async () => {
    const org = await orgWithRoles(target());
    const root = await create(org.admin, { name: "  Company  " });
    expect(Object.keys(root).sort()).toEqual(["createdAt", "headId", "id", "memberCount", "name", "parentId", "updatedAt"]);
    expect(root.name).toBe("Company");
    expect(root.parentId).toBeNull();
    expect(root.headId).toBeNull();
    expect(root.memberCount).toBe(0);
    expect(root.createdAt).toMatch(ISO);
    expect(root.updatedAt).toMatch(ISO);
    expectCamelCaseKeys(root);

    const child = await create(org.owner, { name: "Engineering", parentId: root.id, headId: org.member.userId });
    expect(child.parentId).toBe(root.id);
    expect(child.headId).toBe(org.member.userId);
    expect(await auditActions(target(), org.orgId)).toContain("department.created");
  });

  test("members list every department of their org in pages; other orgs' departments never appear", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const a = await create(org.admin, { name: uniqueName() });
    const b = await create(org.admin, { name: uniqueName(), parentId: a.id });
    const foreign = await create(other.admin, { name: uniqueName() });

    const rows = await allPages<Department>(target(), org.member.cookie, "/v1/departments");
    expect(rows.map((d) => d.id).sort()).toEqual([a.id, b.id].sort());
    expect(rows.map((d) => d.id)).not.toContain(foreign.id);

    const first = await json<Page<Department>>(await api(target(), "GET", "/v1/departments?limit=1", { cookie: org.member.cookie }), 200);
    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    await expectErrorEnvelope(await api(target(), "GET", "/v1/departments?limit=0", { cookie: org.member.cookie }), "invalid_request");
  });

  test("guests get 403 on every department route; members get 403 on writes; no session is 401", async () => {
    const org = await orgWithRoles(target());
    const dept = await create(org.admin, { name: uniqueName() });
    const routes: Array<[string, string, unknown?]> = [
      ["GET", "/v1/departments"],
      ["POST", "/v1/departments", { name: uniqueName() }],
      ["PATCH", `/v1/departments/${dept.id}`, { name: uniqueName() }],
      ["DELETE", `/v1/departments/${dept.id}`],
    ];
    for (const [method, path, body] of routes) {
      await expectErrorEnvelope(await api(target(), method, path, { cookie: org.guest.cookie, body }), "permission_denied");
      await expectErrorEnvelope(await api(target(), method, path, { body }), "unauthenticated");
    }
    for (const [method, path, body] of routes.slice(1)) {
      await expectErrorEnvelope(await api(target(), method, path, { cookie: org.member.cookie, body }), "permission_denied");
    }
  });

  test("another org's department is 404 on PATCH and DELETE, and 400 as a parent", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const foreign = await create(other.admin, { name: uniqueName() });
    await expectErrorEnvelope(await api(target(), "PATCH", `/v1/departments/${foreign.id}`, { cookie: org.admin.cookie, body: { name: "x" } }), "not_found");
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/departments/${foreign.id}`, { cookie: org.admin.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "DELETE", `/v1/departments/${Bun.randomUUIDv7()}`, { cookie: org.admin.cookie }), "not_found");
    await expectErrorEnvelope(await api(target(), "DELETE", "/v1/departments/not-a-uuid", { cookie: org.admin.cookie }), "invalid_request");
    expect(await fieldsOf(await api(target(), "POST", "/v1/departments", { cookie: org.admin.cookie, body: { name: uniqueName(), parentId: foreign.id } }))).toContain("/parentId");
    expect(await fieldsOf(await api(target(), "POST", "/v1/departments", { cookie: org.admin.cookie, body: { name: uniqueName(), parentId: Bun.randomUUIDv7() } }))).toContain("/parentId");
  });

  test("bad input is 400 on the field: name, head, unknown keys, null name", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const post = (body: unknown) => api(target(), "POST", "/v1/departments", { cookie: org.admin.cookie, body });
    expect(await fieldsOf(await post({ name: "   " }))).toContain("/name");
    expect(await fieldsOf(await post({ name: "x".repeat(121) }))).toContain("/name");
    expect(await fieldsOf(await post({ name: uniqueName(), headId: org.guest.userId }))).toContain("/headId");
    expect(await fieldsOf(await post({ name: uniqueName(), headId: other.member.userId }))).toContain("/headId");
    expect(await fieldsOf(await post({ name: uniqueName(), headId: Bun.randomUUIDv7() }))).toContain("/headId");
    await expectErrorEnvelope(await post({ name: uniqueName(), colour: "red" }), "invalid_request");
    const ok = await create(org.admin, { name: "x".repeat(120), headId: invited.userId });
    expect(ok.headId).toBe(invited.userId);
    const res = await api(target(), "PATCH", `/v1/departments/${ok.id}`, { cookie: org.admin.cookie, body: { name: null } });
    expect(await fieldsOf(res)).toContain("/name");
  });

  test("sibling names are unique per parent (409); the same name under another parent is fine", async () => {
    const org = await orgWithRoles(target());
    const a = await create(org.admin, { name: uniqueName() });
    const b = await create(org.admin, { name: uniqueName() });
    const name = uniqueName("Team");
    await create(org.admin, { name, parentId: a.id });
    await create(org.admin, { name, parentId: b.id });
    await expectErrorEnvelope(await api(target(), "POST", "/v1/departments", { cookie: org.admin.cookie, body: { name, parentId: a.id } }), "conflict");
    const rootName = uniqueName("Root");
    await create(org.admin, { name: rootName });
    await expectErrorEnvelope(await api(target(), "POST", "/v1/departments", { cookie: org.admin.cookie, body: { name: rootName } }), "conflict");
    const other = await orgWithRoles(target());
    await create(other.admin, { name: rootName });
  });

  test("an admin renames, moves, re-roots and clears the head; updates are audited", async () => {
    const org = await orgWithRoles(target());
    const a = await create(org.admin, { name: uniqueName() });
    const b = await create(org.admin, { name: uniqueName() });
    const c = await create(org.admin, { name: uniqueName(), parentId: a.id, headId: org.member.userId });
    const patch = (body: unknown) => api(target(), "PATCH", `/v1/departments/${c.id}`, { cookie: org.admin.cookie, body });

    const moved = await json<Department>(await patch({ parentId: b.id, name: "  Renamed  " }), 200);
    expect(moved.parentId).toBe(b.id);
    expect(moved.name).toBe("Renamed");
    expect(moved.headId).toBe(org.member.userId);
    const rooted = await json<Department>(await patch({ parentId: null, headId: null }), 200);
    expect(rooted.parentId).toBeNull();
    expect(rooted.headId).toBeNull();
    const same = await json<Department>(await patch({}), 200);
    expect(same.name).toBe("Renamed");
    expect(await auditActions(target(), org.orgId)).toContain("department.updated");
  });

  test("a move that makes a cycle is 400 on /parentId", async () => {
    const org = await orgWithRoles(target());
    const a = await create(org.admin, { name: uniqueName() });
    const b = await create(org.admin, { name: uniqueName(), parentId: a.id });
    const c = await create(org.admin, { name: uniqueName(), parentId: b.id });
    const move = (id: string, parentId: string) => api(target(), "PATCH", `/v1/departments/${id}`, { cookie: org.admin.cookie, body: { parentId } });
    expect(await fieldsOf(await move(a.id, a.id))).toContain("/parentId");
    expect(await fieldsOf(await move(a.id, b.id))).toContain("/parentId");
    expect(await fieldsOf(await move(a.id, c.id))).toContain("/parentId");
    expect((await json<Department>(await move(c.id, a.id), 200)).parentId).toBe(a.id);
  });

  test("the tree is at most 10 levels deep, on create and on move", async () => {
    const org = await orgWithRoles(target());
    let parentId: string | null = null;
    const chain: Department[] = [];
    for (let level = 1; level <= 10; level++) {
      const dept: Department = await create(org.admin, { name: `Level ${level}`, parentId });
      chain.push(dept);
      parentId = dept.id;
    }
    expect(await fieldsOf(await api(target(), "POST", "/v1/departments", { cookie: org.admin.cookie, body: { name: "Level 11", parentId } }))).toContain("/parentId");

    // A two-level subtree fits under level 8 (ending at 10) and not under level 9 (ending at 11).
    const top = await create(org.admin, { name: uniqueName() });
    await create(org.admin, { name: uniqueName(), parentId: top.id });
    const move = (to: string) => api(target(), "PATCH", `/v1/departments/${top.id}`, { cookie: org.admin.cookie, body: { parentId: to } });
    expect(await fieldsOf(await move(chain[8].id))).toContain("/parentId");
    expect((await json<Department>(await move(chain[7].id), 200)).parentId).toBe(chain[7].id);
  });

  test("memberCount counts direct members that are not deactivated, invited ones included", async () => {
    const org = await orgWithRoles(target());
    const parent = await create(org.admin, { name: uniqueName() });
    const child = await create(org.admin, { name: uniqueName(), parentId: parent.id });
    const invited = await invitedPerson(target(), org.orgId);
    const gone = await person(target(), "member", org.orgId);
    await setDepartment(org.admin, org.member.userId, parent.id);
    await setDepartment(org.admin, invited.userId, parent.id);
    await setDepartment(org.admin, gone.userId, parent.id);
    await setDepartment(org.admin, org.admin.userId, child.id);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/deactivate`, { cookie: org.owner.cookie }), 200);

    const rows = await allPages<Department>(target(), org.member.cookie, "/v1/departments");
    expect(rows.find((d) => d.id === parent.id)?.memberCount).toBe(2);
    expect(rows.find((d) => d.id === child.id)?.memberCount).toBe(1);
  });

  test("headId reads null while the head's membership is deactivated, and returns on reactivation", async () => {
    const org = await orgWithRoles(target());
    const head = await person(target(), "member", org.orgId);
    const dept = await create(org.admin, { name: uniqueName(), headId: head.userId });
    const read = async () => (await allPages<Department>(target(), org.member.cookie, "/v1/departments")).find((d) => d.id === dept.id);
    await json(await api(target(), "POST", `/v1/admin/users/${head.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    expect((await read())?.headId).toBeNull();
    await json(await api(target(), "POST", `/v1/admin/users/${head.userId}/reactivate`, { cookie: org.owner.cookie }), 200);
    expect((await read())?.headId).toBe(head.userId);
  });

  test("delete is 409 with a child or a member that is not deactivated, then 204 and audited", async () => {
    const org = await orgWithRoles(target());
    const parent = await create(org.admin, { name: uniqueName() });
    const child = await create(org.admin, { name: uniqueName(), parentId: parent.id });
    const del = (id: string) => api(target(), "DELETE", `/v1/departments/${id}`, { cookie: org.admin.cookie });
    await expectErrorEnvelope(await del(parent.id), "conflict");

    await setDepartment(org.admin, org.member.userId, child.id);
    await expectErrorEnvelope(await del(child.id), "conflict");
    const invited = await invitedPerson(target(), org.orgId);
    await setDepartment(org.admin, org.member.userId, null);
    await setDepartment(org.admin, invited.userId, child.id);
    await expectErrorEnvelope(await del(child.id), "conflict");
    await setDepartment(org.admin, invited.userId, null);

    expect((await del(child.id)).status).toBe(204);
    expect((await del(parent.id)).status).toBe(204);
    await expectErrorEnvelope(await del(parent.id), "not_found");
    expect(await auditActions(target(), org.orgId)).toContain("department.deleted");
  });

  test("delete clears the department of deactivated members instead of refusing", async () => {
    const org = await orgWithRoles(target());
    const gone = await person(target(), "member", org.orgId);
    const dept = await create(org.admin, { name: uniqueName() });
    await setDepartment(org.admin, gone.userId, dept.id);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    expect((await api(target(), "DELETE", `/v1/departments/${dept.id}`, { cookie: org.admin.cookie })).status).toBe(204);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/reactivate`, { cookie: org.owner.cookie }), 200);
    const entry = await json<{ departmentId: string | null }>(
      await api(target(), "GET", `/v1/contacts/directory/${gone.userId}`, { cookie: org.member.cookie }),
      200,
    );
    expect(entry.departmentId).toBeNull();
  });
});
