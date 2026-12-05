import { describe, expect, test } from 'bun:test';
import type { AdminUserResponse } from '../../../api/clients/adminUsers';
import { eligibleMembers, reportingLineIds } from '../memberChoices';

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

describe('reportingLineIds', () => {
  function reporting(id: string, managerId: string | null): AdminUserResponse {
    return { ...user(id, 'member', 'active'), id, managerId };
  }

  test('holds the user and everyone who reports to them, directly or through others', () => {
    const users = [
      reporting('ceo', null),
      reporting('vp', 'ceo'),
      reporting('lead', 'vp'),
      reporting('dev', 'lead'),
      reporting('peer', 'ceo'),
    ];
    expect([...reportingLineIds(users, 'vp')].sort()).toEqual(['dev', 'lead', 'vp']);
  });

  test('holds only the user when nobody reports to them, and terminates on a bad loop in the data', () => {
    expect([...reportingLineIds([reporting('a', null), reporting('b', 'a')], 'b')]).toEqual(['b']);
    const loop = [reporting('x', 'y'), reporting('y', 'x')];
    expect([...reportingLineIds(loop, 'x')].sort()).toEqual(['x', 'y']);
  });
});

