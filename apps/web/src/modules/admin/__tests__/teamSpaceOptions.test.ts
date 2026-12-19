import { describe, expect, it } from 'bun:test';
import type { SpaceResponse } from '../../../api/clients/workspace';
import { buildTeamSpaceOptions } from '../teamPickers';

function space(id: string, name: string, visibility: string, teamId: string | null): SpaceResponse {
  return {
    id,
    name,
    description: '',
    visibility,
    defaultAccess: 'view',
    teamId,
    icon: 'book',
    access: { role: 'manager', canManage: true, canCreateAssets: true },
    createdAt: '2026-11-11T08:30:00.000Z',
    updatedAt: '2026-11-11T08:30:00.000Z',
  } as SpaceResponse;
}

const TEAM = 'team-1';
const spaces = [
  space('company-1', 'Handbook', 'company', null),
  space('ours-1', 'Ours', 'team', TEAM),
  space('theirs-1', 'Theirs', 'team', 'team-2'),
  space('private-1', 'Secrets', 'private', null),
];

describe('buildTeamSpaceOptions', () => {
  it('lists only company Spaces and this team Spaces, with None first', () => {
    const options = buildTeamSpaceOptions(spaces, TEAM, null);
    expect(options.map((o) => o.value)).toEqual(['__none__', 'company-1', 'ours-1']);
  });

  it('keeps a linked allowed Space without adding a second current entry', () => {
    const options = buildTeamSpaceOptions(spaces, TEAM, 'ours-1');
    expect(options.map((o) => o.value)).toEqual(['__none__', 'company-1', 'ours-1']);
  });

  it('names a link nobody can see and still offers None beside it', () => {
    const options = buildTeamSpaceOptions(spaces, TEAM, 'hidden-1');
    expect(options.map((o) => o.value)).toEqual(['__none__', 'hidden-1', 'company-1', 'ours-1']);
    expect(options[1]).toEqual({ value: 'hidden-1', label: 'A Space you cannot see' });
  });
});
