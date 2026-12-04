import { describe, expect, it } from 'bun:test';
import {
  daysToMask,
  decodeWorkingHours,
  encodeWorkingHours,
  formatTimeMinutes,
  maskToDays,
  parseTimeMinutes,
} from '../directoryStore';
import departmentsFixture from '../fixtures/departments.json';
import orgFixture from '../fixtures/org.json';
import userGroupsFixture from '../fixtures/user-groups.json';
import usersFixture from '../fixtures/users.json';
import { DemoStore } from '../store';
import { createDemoFetch } from '../transport';

const OWNER = usersFixture[0];
const GUEST = usersFixture.find((u) => u.orgRole === 'guest')!;
const FRONTEND_DEPT = departmentsFixture.find((d) => d.name === 'Frontend')!;
const ENGINEERING_DEPT = departmentsFixture.find((d) => d.name === 'Engineering')!;

describe('directoryStore helpers and seeding', () => {
  it('round-trips working hours bitmask and minute helpers', () => {
    expect(daysToMask([5, 1, 3])).toBe(0b10101);
    expect(maskToDays(0b10101)).toEqual([1, 3, 5]);
    expect(parseTimeMinutes('09:30')).toBe(570);
    expect(parseTimeMinutes('24:00')).toBe(1440);
    expect(formatTimeMinutes(570)).toBe('09:30');
    expect(formatTimeMinutes(1440)).toBe('24:00');

    const encoded = encodeWorkingHours({ days: [7, 2, 1], start: '08:00', end: '24:00' });
    expect(encoded).toEqual({ workDays: 0b1000011, workStartMin: 480, workEndMin: 1440 });
    expect(decodeWorkingHours(encoded.workDays, encoded.workStartMin, encoded.workEndMin)).toEqual({
      days: [1, 2, 7],
      start: '08:00',
      end: '24:00',
    });
    expect(encodeWorkingHours(null)).toEqual({
      workDays: null,
      workStartMin: null,
      workEndMin: null,
    });
    expect(decodeWorkingHours(null, 480, 1080)).toBeNull();
  });

  it('seeds departments, user groups, and non-guest profiles while ignoring legacy keys', () => {
    const store = new DemoStore();
    expect(store.directory.countOrgDepartments(orgFixture.id)).toBe(departmentsFixture.length);
    expect(store.directory.userGroups.size).toBe(userGroupsFixture.length);

    expect(store.directory.departmentDepth(orgFixture.id, FRONTEND_DEPT.id)).toBe(3);
    expect(store.directory.departmentSubtreeHeight(orgFixture.id, ENGINEERING_DEPT.id)).toBe(2);
    expect(
      store.directory.isDepartmentDescendantOrSelf(orgFixture.id, ENGINEERING_DEPT.id, FRONTEND_DEPT.id)
    ).toBe(true);
    expect(
      store.directory.isDepartmentDescendantOrSelf(orgFixture.id, FRONTEND_DEPT.id, ENGINEERING_DEPT.id)
    ).toBe(false);

    const ownerProfile = store.directory.getProfile(orgFixture.id, OWNER.id);
    expect(ownerProfile).toEqual({
      departmentId: OWNER.departmentId,
      jobTitle: OWNER.role,
      timeZone: OWNER.timeZone,
      workingHours: OWNER.workHours,
    });

    const guestProfile = store.directory.getProfile(orgFixture.id, GUEST.id);
    expect(guestProfile).toEqual({
      departmentId: null,
      jobTitle: '',
      timeZone: null,
      workingHours: null,
    });
  });

  it('exposes seeded profiles, departments and groups over demo fetch and restores them on reset()', async () => {
    const fetch = createDemoFetch();

    const dirRes = await fetch(`/v1/contacts/directory/${OWNER.id}`);
    expect(dirRes.status).toBe(200);
    expect(await dirRes.json()).toMatchObject({
      id: OWNER.id,
      departmentId: OWNER.departmentId,
      jobTitle: OWNER.role,
      timeZone: OWNER.timeZone,
      workingHours: OWNER.workHours,
    });

    const deptRes = await fetch('/v1/departments?limit=200');
    expect(deptRes.status).toBe(200);
    const depts = (await deptRes.json()) as { data: { id: string }[] };
    expect(depts.data).toHaveLength(departmentsFixture.length);

    const groupRes = await fetch('/v1/user-groups?limit=200');
    expect(groupRes.status).toBe(200);
    const groups = (await groupRes.json()) as { data: { id: string }[] };
    expect(groups.data).toHaveLength(userGroupsFixture.length);

    const patchRes = await fetch(`/v1/admin/users/${OWNER.id}/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobTitle: 'VP Product', timeZone: null }),
    });
    expect(patchRes.status).toBe(200);

    const delGroupRes = await fetch(`/v1/user-groups/${userGroupsFixture[0].id}`, {
      method: 'DELETE',
    });
    expect(delGroupRes.status).toBe(204);

    fetch.reset();

    const resetOwner = (await (await fetch(`/v1/contacts/directory/${OWNER.id}`)).json()) as {
      jobTitle: string;
      timeZone: string | null;
    };
    expect(resetOwner.jobTitle).toBe(OWNER.role);
    expect(resetOwner.timeZone).toBe(OWNER.timeZone);

    const resetGroups = (await (await fetch('/v1/user-groups?limit=200')).json()) as {
      data: unknown[];
    };
    expect(resetGroups.data).toHaveLength(userGroupsFixture.length);
  });

  it('counts eligible members (including invited, excluding deactivated) and clears deactivated members on clear', () => {
    const store = new DemoStore();
    const firstDept = departmentsFixture[0];
    const initialCount = store.directory.countDepartmentEligibleMembers(store, orgFixture.id, firstDept.id);
    expect(initialCount).toBe(0);

    store.directory.setProfile(orgFixture.id, OWNER.id, {
      departmentId: firstDept.id,
      jobTitle: 'Owner',
      timeZone: null,
      workingHours: null,
    });
    expect(store.directory.countDepartmentEligibleMembers(store, orgFixture.id, firstDept.id)).toBe(1);

    const ownerMem = store.findMembership(orgFixture.id, OWNER.id)!;
    ownerMem.deactivatedAt = store.nowIso();
    expect(store.directory.countDepartmentEligibleMembers(store, orgFixture.id, firstDept.id)).toBe(0);

    store.directory.clearDepartmentFromMembers(orgFixture.id, firstDept.id);
    expect(store.directory.getProfile(orgFixture.id, OWNER.id).departmentId).toBeNull();
  });
});
