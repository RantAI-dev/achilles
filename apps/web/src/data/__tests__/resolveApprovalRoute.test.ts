import { describe, expect, it } from 'bun:test';
import type { UserProfile } from '../../types/achilles';
import { resolveApprovalRoute } from '../dataSource';

function user(patch: Partial<UserProfile> & { id: string }): UserProfile {
  return {
    name: patch.id,
    initials: 'U',
    role: 'Member',
    orgRole: 'member',
    departmentId: 'dept-1',
    departmentName: 'Product',
    email: `${patch.id}@example.test`,
    timezone: 'UTC',
    workingHours: '',
    status: 'available',
    avatarColor: '#64748B',
    ...patch,
  };
}

const requester = user({ id: 'u-requester', managerId: 'u-manager' });
const manager = user({ id: 'u-manager', role: 'Engineering Manager', departmentName: 'Engineering' });
const finance = user({ id: 'u-finance', role: 'Finance Lead', departmentName: 'Finance' });
const users = [requester, manager, finance];

describe('resolveApprovalRoute', () => {
  it('takes the archive Base from the caller', () => {
    const route = resolveApprovalRoute({
      requester,
      category: 'Expense',
      users,
      teams: [],
      archiveBaseId: 'base-from-server',
    });
    expect(route.archiveBaseId).toBe('base-from-server');
    expect(route.firstApprover.id).toBe('u-manager');
  });

  it('routes with no archive Base when the caller gives none', () => {
    const without = resolveApprovalRoute({ requester, category: 'Expense', users, teams: [] });
    expect(without.archiveBaseId).toBeUndefined();
    const nulled = resolveApprovalRoute({
      requester,
      category: 'Leave',
      users,
      teams: [],
      archiveBaseId: null,
    });
    expect(nulled.archiveBaseId).toBeUndefined();
    expect(nulled.firstApprover.id).toBe('u-manager');
  });
});
