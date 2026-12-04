// Contract for W2-7 member profiles: org admins set a member's department, job title, IANA time
// zone and working hours; the directory shows them to members and never to guests. Written by the
// lead before the build; do not edit to make them pass.
import { expect, setDefaultTimeout, test } from "bun:test";

import openapi from "../../apps/web/src/api/openapi.json";
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from "./harness.ts";
import { allPages, api, auditActions, invitedPerson, json, orgWithRoles, person, type Person } from "./org-fixtures.ts";

interface WorkingHours {
  days: number[];
  start: string;
  end: string;
}

interface DirectoryEntry {
  id: string;
  displayName: string;
  email: string;
  role: string;
  managerId: string | null;
  teamIds: string[];
  departmentId: string | null;
  jobTitle: string;
  timeZone: string | null;
  workingHours: WorkingHours | null;
}

const ENTRY_KEYS = ["departmentId", "displayName", "email", "id", "jobTitle", "managerId", "role", "teamIds", "timeZone", "workingHours"];

setDefaultTimeout(30_000);

describeContract("contacts", (target) => {
  function patch(caller: Person, userId: string, body: unknown): Promise<Response> {
    return api(target(), "PATCH", `/v1/admin/users/${userId}/profile`, { cookie: caller.cookie, body });
  }

  async function department(admin: Person, name = `Dept ${Bun.randomUUIDv7().slice(-8)}`): Promise<string> {
    const res = await api(target(), "POST", "/v1/departments", { cookie: admin.cookie, body: { name } });
    return (await json<{ id: string }>(res, 201)).id;
  }

  async function fieldsOf(res: Response): Promise<string[]> {
    return (await expectErrorEnvelope(res, "invalid_request")).error.errors?.map((e) => e.field) ?? [];
  }

  test("openapi.json documents the profile path", () => {
    expect(Object.keys(openapi.paths)).toContain("/v1/admin/users/{userId}/profile");
  });

  test("directory entries carry the profile fields, empty until an admin sets them", async () => {
    const org = await orgWithRoles(target());
    const rows = await allPages<DirectoryEntry>(target(), org.member.cookie, "/v1/contacts/directory");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(ENTRY_KEYS);
      expect(row.departmentId).toBeNull();
      expect(row.jobTitle).toBe("");
      expect(row.timeZone).toBeNull();
      expect(row.workingHours).toBeNull();
      expectCamelCaseKeys(row);
    }
  });

  test("an admin sets every field; the answer and the directory agree; days come back sorted", async () => {
    const org = await orgWithRoles(target());
    const deptId = await department(org.admin);
    const body = {
      departmentId: deptId,
      jobTitle: "  Staff Engineer  ",
      timeZone: "Asia/Jakarta",
      workingHours: { days: [5, 1, 3, 2, 4], start: "09:00", end: "17:30" },
    };
    const entry = await json<DirectoryEntry>(await patch(org.admin, org.member.userId, body), 200);
    expect(Object.keys(entry).sort()).toEqual(ENTRY_KEYS);
    expect(entry.id).toBe(org.member.userId);
    expect(entry.departmentId).toBe(deptId);
    expect(entry.jobTitle).toBe("Staff Engineer");
    expect(entry.timeZone).toBe("Asia/Jakarta");
    expect(entry.workingHours).toEqual({ days: [1, 2, 3, 4, 5], start: "09:00", end: "17:30" });

    const read = await json<DirectoryEntry>(await api(target(), "GET", `/v1/contacts/directory/${org.member.userId}`, { cookie: org.owner.cookie }), 200);
    expect(read).toEqual(entry);
    const listed = (await allPages<DirectoryEntry>(target(), org.admin.cookie, "/v1/contacts/directory")).find((r) => r.id === org.member.userId);
    expect(listed).toEqual(entry);
    expect(await auditActions(target(), org.orgId)).toContain("member.profile_changed");
  });

  test("absent keys stay; null clears; an empty body is a no-op without an audit row", async () => {
    const org = await orgWithRoles(target());
    const deptId = await department(org.admin);
    await json(await patch(org.admin, org.member.userId, { departmentId: deptId, jobTitle: "Lead", timeZone: "UTC", workingHours: { days: [1], start: "00:00", end: "24:00" } }), 200);

    const kept = await json<DirectoryEntry>(await patch(org.admin, org.member.userId, { jobTitle: "Principal" }), 200);
    expect(kept.departmentId).toBe(deptId);
    expect(kept.timeZone).toBe("UTC");
    expect(kept.workingHours).toEqual({ days: [1], start: "00:00", end: "24:00" });

    const before = (await auditActions(target(), org.orgId)).length;
    const same = await json<DirectoryEntry>(await patch(org.admin, org.member.userId, {}), 200);
    expect(same).toEqual(kept);
    expect((await auditActions(target(), org.orgId)).length).toBe(before);

    const cleared = await json<DirectoryEntry>(await patch(org.admin, org.member.userId, { departmentId: null, jobTitle: "", timeZone: null, workingHours: null }), 200);
    expect(cleared.departmentId).toBeNull();
    expect(cleared.jobTitle).toBe("");
    expect(cleared.timeZone).toBeNull();
    expect(cleared.workingHours).toBeNull();
  });

  test("time zones are exact IANA names from the shared list", async () => {
    const org = await orgWithRoles(target());
    for (const tz of ["Europe/London", "America/New_York", "UTC", "Asia/Kolkata"]) {
      expect((await json<DirectoryEntry>(await patch(org.admin, org.member.userId, { timeZone: tz }), 200)).timeZone).toBe(tz);
    }
    for (const tz of ["Mars/Olympus", "asia/jakarta", "WIB (GMT+7)", "", "GMT+7", "x".repeat(65)]) {
      expect(await fieldsOf(await patch(org.admin, org.member.userId, { timeZone: tz }))).toContain("/timeZone");
    }
  });

  test("working hours: HH:MM, start before end, end may be 24:00, days 1..7 without duplicates", async () => {
    const org = await orgWithRoles(target());
    const hours = (wh: unknown) => patch(org.admin, org.member.userId, { workingHours: wh });
    const ok = await json<DirectoryEntry>(await hours({ days: [7, 6], start: "22:15", end: "23:59" }), 200);
    expect(ok.workingHours).toEqual({ days: [6, 7], start: "22:15", end: "23:59" });

    const bad: Array<[unknown, string]> = [
      [{ days: [1], start: "9:00", end: "17:00" }, "/workingHours/start"],
      [{ days: [1], start: "24:00", end: "24:00" }, "/workingHours/start"],
      [{ days: [1], start: "09:60", end: "17:00" }, "/workingHours/start"],
      [{ days: [1], start: "09:00", end: "24:01" }, "/workingHours/end"],
      [{ days: [1], start: "17:00", end: "09:00" }, "/workingHours/end"],
      [{ days: [1], start: "09:00", end: "09:00" }, "/workingHours/end"],
      [{ days: [], start: "09:00", end: "17:00" }, "/workingHours/days"],
      [{ days: [0], start: "09:00", end: "17:00" }, "/workingHours/days"],
      [{ days: [8], start: "09:00", end: "17:00" }, "/workingHours/days"],
      [{ days: [1, 1], start: "09:00", end: "17:00" }, "/workingHours/days"],
    ];
    for (const [wh, field] of bad) {
      expect(await fieldsOf(await hours(wh))).toContain(field);
    }
    await expectErrorEnvelope(await hours({ days: [1], start: "09:00" }), "invalid_request");
    await expectErrorEnvelope(await hours({ days: [1], start: "09:00", end: "17:00", tz: "UTC" }), "invalid_request");
    expect((await json<DirectoryEntry>(await api(target(), "GET", `/v1/contacts/directory/${org.member.userId}`, { cookie: org.member.cookie }), 200)).workingHours).toEqual({
      days: [6, 7],
      start: "22:15",
      end: "23:59",
    });
  });

  test("job title is trimmed, at most 120 characters, and never null; departments must be in the caller's org", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const foreignDept = await department(other.admin);
    expect((await json<DirectoryEntry>(await patch(org.admin, org.member.userId, { jobTitle: "x".repeat(120) }), 200)).jobTitle).toHaveLength(120);
    expect(await fieldsOf(await patch(org.admin, org.member.userId, { jobTitle: "x".repeat(121) }))).toContain("/jobTitle");
    expect(await fieldsOf(await patch(org.admin, org.member.userId, { jobTitle: null }))).toContain("/jobTitle");
    expect(await fieldsOf(await patch(org.admin, org.member.userId, { departmentId: foreignDept }))).toContain("/departmentId");
    expect(await fieldsOf(await patch(org.admin, org.member.userId, { departmentId: Bun.randomUUIDv7() }))).toContain("/departmentId");
    expect(await fieldsOf(await patch(org.admin, org.member.userId, { departmentId: "not-a-uuid" }))).toContain("/departmentId");
    await expectErrorEnvelope(await patch(org.admin, org.member.userId, { availability: "busy" }), "invalid_request");
  });

  test("who may set a profile: owners and admins on any internal member; members and guests 403", async () => {
    const org = await orgWithRoles(target());
    const other = await orgWithRoles(target());
    const invited = await invitedPerson(target(), org.orgId);
    const gone = await person(target(), "member", org.orgId);
    await json(await api(target(), "POST", `/v1/admin/users/${gone.userId}/deactivate`, { cookie: org.owner.cookie }), 200);
    const body = { jobTitle: "Owner" };

    expect((await json<DirectoryEntry>(await patch(org.admin, org.owner.userId, body), 200)).jobTitle).toBe("Owner");
    expect((await json<DirectoryEntry>(await patch(org.owner, org.owner.userId, body), 200)).jobTitle).toBe("Owner");
    expect((await json<DirectoryEntry>(await patch(org.admin, invited.userId, body), 200)).id).toBe(invited.userId);
    await expectErrorEnvelope(await patch(org.member, org.member.userId, body), "permission_denied");
    await expectErrorEnvelope(await patch(org.guest, org.member.userId, body), "permission_denied");
    await expectErrorEnvelope(await api(target(), "PATCH", `/v1/admin/users/${org.member.userId}/profile`, { body }), "unauthenticated");
    expect(await fieldsOf(await patch(org.admin, org.guest.userId, body))).toContain("/userId");
    await expectErrorEnvelope(await patch(org.admin, gone.userId, body), "conflict");
    await expectErrorEnvelope(await patch(org.admin, other.member.userId, body), "not_found");
    await expectErrorEnvelope(await patch(org.admin, Bun.randomUUIDv7(), body), "not_found");
    await expectErrorEnvelope(await patch(org.admin, "not-a-uuid", body), "invalid_request");
  });

  test("a guest sees none of the profile fields, not even for themselves", async () => {
    const org = await orgWithRoles(target());
    const deptId = await department(org.admin);
    await json(await patch(org.admin, org.member.userId, { departmentId: deptId, jobTitle: "Lead", timeZone: "UTC", workingHours: { days: [1], start: "09:00", end: "17:00" } }), 200);
    const rows = await allPages<DirectoryEntry>(target(), org.guest.cookie, "/v1/contacts/directory");
    expect(rows.map((r) => r.id)).toEqual([org.guest.userId]);
    expect(rows[0].departmentId).toBeNull();
    expect(rows[0].jobTitle).toBe("");
    expect(rows[0].timeZone).toBeNull();
    expect(rows[0].workingHours).toBeNull();
    await expectErrorEnvelope(await api(target(), "GET", `/v1/contacts/directory/${org.member.userId}`, { cookie: org.guest.cookie }), "not_found");
  });
});
