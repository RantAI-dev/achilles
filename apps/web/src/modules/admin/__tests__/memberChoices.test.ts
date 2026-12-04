import { describe, expect, test } from 'bun:test';
import type { AdminUserResponse } from '../../../api/clients/adminUsers';
import { eligibleMembers } from '../memberChoices';

function user(displayName: string, role: AdminUserResponse['role'], status: AdminUserResponse['status']): AdminUserResponse {
  return { id: displayName, displayName, email: `${displayName}@example.test`, role, status, managerId: null, createdAt: '' };
}

describe('eligibleMembers', () => {
  test('drops guests and deactivated members, keeps invited ones, sorted by name', () => {
    const picked = eligibleMembers([
      user('Zed', 'member', 'active'),
      user('Guest', 'guest', 'active'),
      user('Gone', 'admin', 'deactivated'),
      user('Ann', 'owner', 'invited'),
    ]);
    expect(picked.map((u) => u.displayName)).toEqual(['Ann', 'Zed']);
  });
});
