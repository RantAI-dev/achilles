// W1-8b acceptance: the directory and team lists from /v1 feed the context `users` and `teams` that
// unmigrated modules still read, without losing what only the demo knows.
import { describe, expect, it } from 'bun:test';
import type { components } from '../../api/schema.gen';
import type { Team, UserProfile } from '../../types/achilles';
import { mergeDirectoryTeams, mergeDirectoryUsers } from '../directoryMerge';

type DirectoryEntry = components['schemas']['DirectoryEntryResponse'];
type TeamResponse = components['schemas']['TeamResponse'];

const ADA: UserProfile = {
  id: 'u-ada',
  name: 'Ada Old',
  initials: 'AO',
  role: 'Principal Engineer',
  orgRole: 'member',
  departmentId: 'd-eng',
  departmentName: 'Engineering',
  email: 'ada.old@example.test',
  timezone: 'Europe/London',
  workingHours: '09:00-17:00',
  status: 'busy',
  managerId: 'u-grace',
  avatarColor: '#FF0000',
};

const GONE: UserProfile = { ...ADA, id: 'u-gone', name: 'Gone Person', email: 'gone@example.test' };

function entry(over: Partial<DirectoryEntry> & { id: string }): DirectoryEntry {
  return { displayName: 'X', email: 'x@example.test', role: 'member', managerId: null, teamIds: [], ...over };
}

function team(over: Partial<TeamResponse> & { id: string }): TeamResponse {
  return {
    handle: 'h',
    name: 'Team',
    description: '',
    leadId: 'u-ada',
    autoSpace: false,
    defaultSpaceId: null,
    memberCount: 1,
    createdAt: '2026-11-11T08:30:00.000Z',
    updatedAt: '2026-11-11T08:30:00.000Z',
    ...over,
  };
}

describe('mergeDirectoryUsers', () => {
  it('replaces name, email, org role and manager, and keeps every other field', () => {
    const [ada] = mergeDirectoryUsers([ADA], [
      entry({ id: 'u-ada', displayName: 'Ada Lovelace', email: 'ada@example.test', role: 'admin', managerId: null }),
    ]);
    expect(ada).toEqual({
      ...ADA,
      name: 'Ada Lovelace',
      email: 'ada@example.test',
      orgRole: 'admin',
      managerId: undefined,
    });
  });

  it('sets the manager the directory names', () => {
    const [ada] = mergeDirectoryUsers([ADA], [entry({ id: 'u-ada', managerId: 'u-alan' })]);
    expect(ada.managerId).toBe('u-alan');
  });

  it('keeps users the directory no longer lists, so old references still resolve', () => {
    const merged = mergeDirectoryUsers([ADA, GONE], [entry({ id: 'u-ada' })]);
    expect(merged.map((u) => u.id)).toEqual(['u-ada', 'u-gone']);
    expect(merged[1]).toEqual(GONE);
  });

  it('appends a new person after the known ones, in directory order, with neutral defaults', () => {
    const merged = mergeDirectoryUsers([ADA], [
      entry({ id: 'u-new2', displayName: 'Zed', email: 'zed@example.test' }),
      entry({ id: 'u-ada' }),
      entry({ id: 'u-new1', displayName: 'Grace Hopper', email: 'grace@example.test', role: 'guest', managerId: 'u-ada' }),
    ]);
    expect(merged.map((u) => u.id)).toEqual(['u-ada', 'u-new2', 'u-new1']);
    expect(merged[2]).toEqual({
      id: 'u-new1',
      name: 'Grace Hopper',
      initials: 'GH',
      email: 'grace@example.test',
      orgRole: 'guest',
      managerId: 'u-ada',
      role: '',
      departmentId: '',
      departmentName: '',
      timezone: 'UTC',
      workingHours: '',
      status: 'available',
      avatarColor: '#64748B',
    });
    expect(merged[1].initials).toBe('Z');
  });
});

/** A team answer without the field, as from a server that does not send it. */
function teamWithoutSpace(id: string): TeamResponse {
  const answer = team({ id });
  delete answer.defaultSpaceId;
  return answer;
}

describe('mergeDirectoryTeams', () => {
  const PREV: Team = {
    id: 't-1',
    name: 'Old',
    handle: 'old',
    description: 'old',
    leadId: 'u-ada',
    memberIds: ['u-ada', 'u-gone'],
    defaultSpaceId: 's-1',
  };

  it('replaces the list with the API teams, in API order', () => {
    const merged = mergeDirectoryTeams([PREV], [team({ id: 't-2', name: 'Two', handle: 'two' }), team({ id: 't-1', name: 'One', handle: 'one', description: 'd' })], []);
    expect(merged.map((t) => [t.id, t.name, t.handle])).toEqual([
      ['t-2', 'Two', 'two'],
      ['t-1', 'One', 'one'],
    ]);
    expect(merged[1].description).toBe('d');
  });

  it('derives members from the lead plus every directory entry that lists the team, lead first', () => {
    const [t] = mergeDirectoryTeams([], [team({ id: 't-1', leadId: 'u-lead' })], [
      entry({ id: 'u-a', teamIds: ['t-1'] }),
      entry({ id: 'u-lead', teamIds: ['t-1', 't-9'] }),
      entry({ id: 'u-b', teamIds: ['t-9'] }),
      entry({ id: 'u-c', teamIds: ['t-1'] }),
    ]);
    expect(t.leadId).toBe('u-lead');
    expect(t.memberIds).toEqual(['u-lead', 'u-a', 'u-c']);
  });

  it('takes the default space from the API, else from the same team already in context', () => {
    const merged = mergeDirectoryTeams([PREV], [teamWithoutSpace('t-1'), team({ id: 't-2', defaultSpaceId: 's-api' }), teamWithoutSpace('t-3')], []);
    expect(merged.map((t) => t.defaultSpaceId)).toEqual(['s-1', 's-api', undefined]);
  });

  it('keeps a cleared default space on a known team, even when a space links to it', () => {
    const cleared: Team = { ...PREV, defaultSpaceId: undefined };
    const [t] = mergeDirectoryTeams([cleared], [teamWithoutSpace('t-1')], [], [{ id: 's-linked', teamId: 't-1' }]);
    expect(t.defaultSpaceId).toBeUndefined();
  });

  it('falls back to the first context space linked to a team the context does not know yet', () => {
    const spaces = [{ id: 's-other', teamId: 't-9' }, { id: 's-new', teamId: 't-3' }, { id: 's-new-2', teamId: 't-3' }];
    const merged = mergeDirectoryTeams([PREV], [teamWithoutSpace('t-1'), teamWithoutSpace('t-3'), teamWithoutSpace('t-4')], [], spaces);
    expect(merged.map((t) => t.defaultSpaceId)).toEqual(['s-1', 's-new', undefined]);
  });

  it('treats the server explicit null as cleared, on known and unknown teams alike', () => {
    const spaces = [{ id: 's-linked', teamId: 't-1' }, { id: 's-linked-3', teamId: 't-3' }];
    const merged = mergeDirectoryTeams(
      [PREV],
      [team({ id: 't-1' }), team({ id: 't-2', defaultSpaceId: 's-api' }), team({ id: 't-3' })],
      [],
      spaces
    );
    expect(merged.map((t) => t.defaultSpaceId)).toEqual([undefined, 's-api', undefined]);
  });
});
