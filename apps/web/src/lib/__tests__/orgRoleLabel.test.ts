import { describe, expect, it } from 'bun:test';
import { orgRoleLabel } from '../orgRoleLabel';
import { getPersonaRoleBadge } from '../permissions';
import type { Team, UserProfile } from '../../types/achilles';

describe('orgRoleLabel', () => {
  it('gives each organization role one label', () => {
    expect(orgRoleLabel('owner')).toBe('Owner');
    expect(orgRoleLabel('admin')).toBe('Admin');
    expect(orgRoleLabel('member')).toBe('Member');
    expect(orgRoleLabel('guest')).toBe('Guest');
  });

  it('is the label the profile badge shows for an owner and an admin', () => {
    const teams: Team[] = [];
    const owner = { id: 'u1', orgRole: 'owner' } as UserProfile;
    const admin = { id: 'u2', orgRole: 'admin' } as UserProfile;
    expect(getPersonaRoleBadge(owner, teams).label).toBe(orgRoleLabel('owner'));
    expect(getPersonaRoleBadge(admin, teams).label).toBe(orgRoleLabel('admin'));
  });
});
