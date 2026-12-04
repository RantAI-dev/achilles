import type { components } from '../api/schema.gen';
import departmentsFixture from './fixtures/departments.json';
import orgFixture from './fixtures/org.json';
import userGroupsFixture from './fixtures/user-groups.json';
import usersFixture from './fixtures/users.json';
import { computeMembershipStatus, type DemoStore } from './store';

export type WorkingHours = components['schemas']['WorkingHours'];

export interface DepartmentRecord {
  id: string;
  orgId: string;
  name: string;
  parentId: string | null;
  headId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserGroupRecord {
  id: string;
  orgId: string;
  handle: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface UserGroupMemberRecord {
  id: string;
  orgId: string;
  groupId: string;
  userId: string;
  createdAt: string;
}

export interface MemberProfileRecord {
  departmentId: string | null;
  jobTitle: string;
  timeZone: string | null;
  workDays: number | null;
  workStartMin: number | null;
  workEndMin: number | null;
}

export interface ResolvedMemberProfile {
  departmentId: string | null;
  jobTitle: string;
  timeZone: string | null;
  workingHours: WorkingHours | null;
}

const EMPTY_PROFILE: ResolvedMemberProfile = {
  departmentId: null,
  jobTitle: '',
  timeZone: null,
  workingHours: null,
};

function profileKey(orgId: string, userId: string): string {
  return `${orgId}:${userId}`;
}

export function daysToMask(days: readonly number[]): number {
  let mask = 0;
  for (const day of days) {
    mask |= 1 << (day - 1);
  }
  return mask;
}

export function maskToDays(mask: number): number[] {
  const days: number[] = [];
  for (let day = 1; day <= 7; day += 1) {
    if ((mask & (1 << (day - 1))) !== 0) {
      days.push(day);
    }
  }
  return days;
}

export function parseTimeMinutes(hhmm: string): number {
  const [hh, mm] = hhmm.split(':');
  return Number(hh) * 60 + Number(mm);
}

export function formatTimeMinutes(minutes: number): string {
  const hh = Math.floor(minutes / 60)
    .toString()
    .padStart(2, '0');
  const mm = (minutes % 60).toString().padStart(2, '0');
  return `${hh}:${mm}`;
}

export function encodeWorkingHours(hours: WorkingHours | null): {
  workDays: number | null;
  workStartMin: number | null;
  workEndMin: number | null;
} {
  if (!hours) {
    return { workDays: null, workStartMin: null, workEndMin: null };
  }
  return {
    workDays: daysToMask(hours.days),
    workStartMin: parseTimeMinutes(hours.start),
    workEndMin: parseTimeMinutes(hours.end),
  };
}

export function decodeWorkingHours(
  workDays: number | null,
  workStartMin: number | null,
  workEndMin: number | null
): WorkingHours | null {
  if (workDays === null || workStartMin === null || workEndMin === null) {
    return null;
  }
  return {
    days: maskToDays(workDays),
    start: formatTimeMinutes(workStartMin),
    end: formatTimeMinutes(workEndMin),
  };
}

function isEligibleMember(store: DemoStore, orgId: string, userId: string): boolean {
  const membership = store.findMembership(orgId, userId);
  const user = store.users.get(userId);
  if (!membership || !user) return false;
  if (membership.role === 'guest') return false;
  return computeMembershipStatus(user, membership) !== 'deactivated';
}

export class DirectoryStore {
  departments = new Map<string, DepartmentRecord>();
  userGroups = new Map<string, UserGroupRecord>();
  userGroupMembers: UserGroupMemberRecord[] = [];
  profiles = new Map<string, MemberProfileRecord>();

  reset(store: DemoStore): void {
    this.departments.clear();
    this.userGroups.clear();
    this.userGroupMembers = [];
    this.profiles.clear();
    this.seedFixtures(store);
  }

  private seedFixtures(store: DemoStore): void {
    const now = store.nowIso();

    for (const d of departmentsFixture) {
      this.departments.set(d.id, {
        id: d.id,
        orgId: orgFixture.id,
        name: d.name,
        parentId: d.parentId ?? null,
        headId: d.headId ?? null,
        createdAt: now,
        updatedAt: now,
      });
    }

    for (const g of userGroupsFixture) {
      this.userGroups.set(g.id, {
        id: g.id,
        orgId: orgFixture.id,
        handle: g.handle,
        name: g.name,
        description: g.description,
        createdAt: now,
        updatedAt: now,
      });
      const seen = new Set<string>();
      for (const userId of g.memberIds) {
        if (seen.has(userId)) continue;
        seen.add(userId);
        this.userGroupMembers.push({
          id: crypto.randomUUID(),
          orgId: orgFixture.id,
          groupId: g.id,
          userId,
          createdAt: now,
        });
      }
    }

    for (const u of usersFixture) {
      // Guests never receive a directory profile, and legacy timezone/workingHours keys are ignored.
      if (u.orgRole === 'guest') continue;
      const encoded = encodeWorkingHours(u.workHours ?? null);
      this.profiles.set(profileKey(orgFixture.id, u.id), {
        departmentId: u.departmentId ?? null,
        jobTitle: u.role ?? '',
        timeZone: u.timeZone ?? null,
        ...encoded,
      });
    }
  }

  getProfile(orgId: string, userId: string): ResolvedMemberProfile {
    const record = this.profiles.get(profileKey(orgId, userId));
    if (!record) return { ...EMPTY_PROFILE };
    return {
      departmentId: record.departmentId,
      jobTitle: record.jobTitle,
      timeZone: record.timeZone,
      workingHours: decodeWorkingHours(record.workDays, record.workStartMin, record.workEndMin),
    };
  }

  setProfile(orgId: string, userId: string, profile: ResolvedMemberProfile): void {
    const encoded = encodeWorkingHours(profile.workingHours);
    this.profiles.set(profileKey(orgId, userId), {
      departmentId: profile.departmentId,
      jobTitle: profile.jobTitle,
      timeZone: profile.timeZone,
      ...encoded,
    });
  }

  clearDepartmentFromMembers(orgId: string, departmentId: string): void {
    const prefix = `${orgId}:`;
    for (const [key, profile] of this.profiles.entries()) {
      if (key.startsWith(prefix) && profile.departmentId === departmentId) {
        profile.departmentId = null;
      }
    }
  }

  findOrgDepartment(orgId: string, departmentId: string): DepartmentRecord | undefined {
    const dept = this.departments.get(departmentId);
    return dept && dept.orgId === orgId ? dept : undefined;
  }

  findOrgUserGroup(orgId: string, groupId: string): UserGroupRecord | undefined {
    const group = this.userGroups.get(groupId);
    return group && group.orgId === orgId ? group : undefined;
  }

  countOrgDepartments(orgId: string): number {
    let count = 0;
    for (const dept of this.departments.values()) {
      if (dept.orgId === orgId) count += 1;
    }
    return count;
  }

  hasDepartmentChildren(orgId: string, departmentId: string): boolean {
    for (const dept of this.departments.values()) {
      if (dept.orgId === orgId && dept.parentId === departmentId) {
        return true;
      }
    }
    return false;
  }

  departmentDepth(orgId: string, departmentId: string): number {
    let depth = 0;
    let currentId: string | null = departmentId;
    const seen = new Set<string>();
    while (currentId !== null && !seen.has(currentId)) {
      seen.add(currentId);
      const dept = this.findOrgDepartment(orgId, currentId);
      if (!dept) break;
      depth += 1;
      currentId = dept.parentId;
    }
    return depth;
  }

  departmentSubtreeHeight(orgId: string, rootId: string): number {
    const childrenByParent = new Map<string, string[]>();
    for (const dept of this.departments.values()) {
      if (dept.orgId !== orgId || dept.parentId === null) continue;
      const list = childrenByParent.get(dept.parentId);
      if (list) list.push(dept.id);
      else childrenByParent.set(dept.parentId, [dept.id]);
    }
    const visit = (id: string, seen: Set<string>): number => {
      if (seen.has(id)) return 0;
      seen.add(id);
      const children = childrenByParent.get(id) ?? [];
      let maxChild = 0;
      for (const childId of children) {
        const h = visit(childId, seen);
        if (h > maxChild) maxChild = h;
      }
      return 1 + maxChild;
    };
    return visit(rootId, new Set());
  }

  isDepartmentDescendantOrSelf(orgId: string, ancestorId: string, candidateId: string): boolean {
    let currentId: string | null = candidateId;
    const seen = new Set<string>();
    while (currentId !== null && !seen.has(currentId)) {
      if (currentId === ancestorId) return true;
      seen.add(currentId);
      const dept = this.findOrgDepartment(orgId, currentId);
      currentId = dept ? dept.parentId : null;
    }
    return false;
  }

  countDepartmentEligibleMembers(store: DemoStore, orgId: string, departmentId: string): number {
    let count = 0;
    for (const membership of store.memberships) {
      if (membership.orgId !== orgId) continue;
      if (!isEligibleMember(store, orgId, membership.userId)) continue;
      const profile = this.profiles.get(profileKey(orgId, membership.userId));
      if (profile?.departmentId === departmentId) {
        count += 1;
      }
    }
    return count;
  }

  countGroupEligibleMembers(store: DemoStore, orgId: string, groupId: string): number {
    let count = 0;
    for (const gm of this.userGroupMembers) {
      if (gm.orgId !== orgId || gm.groupId !== groupId) continue;
      if (isEligibleMember(store, orgId, gm.userId)) {
        count += 1;
      }
    }
    return count;
  }
}
