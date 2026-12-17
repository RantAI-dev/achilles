import { describe, expect, test } from 'bun:test';

import teams from '../fixtures/teams.json';
import users from '../fixtures/users.json';
import workspace from '../fixtures/workspace.json';
import { DemoStore } from '../store';
import { createDemoFetch } from '../transport';
import { AUTO_SPACE_TEAM_ID } from '../workspaceStore';

const userIds = new Set(users.map((u) => u.id));
const guestIds = new Set(users.filter((u) => u.orgRole === 'guest').map((u) => u.id));
const spaceIds = new Set(workspace.spaces.map((s) => s.id));
const teamIds = new Set(teams.map((t) => t.id));

describe('workspace fixture', () => {
  test('every asset has an owner and a Space that exist, or no Space (My Drive)', () => {
    for (const asset of workspace.assets) {
      expect(userIds.has(asset.ownerId), `owner of ${asset.title}`).toBe(true);
      if (asset.spaceId !== null) expect(spaceIds.has(asset.spaceId), `Space of ${asset.title}`).toBe(true);
    }
  });

  test('no guest is a Space member', () => {
    for (const space of workspace.spaces) {
      for (const member of space.members) {
        expect(guestIds.has(member.userId), `guest in ${space.name}`).toBe(false);
      }
    }
  });

  test('member rows exist only on private Spaces', () => {
    for (const space of workspace.spaces) {
      if (space.visibility !== 'private') expect(space.members, space.name).toEqual([]);
    }
  });

  test('grants name an existing asset and an existing user', () => {
    const assetIds = new Set(workspace.assets.map((a) => a.id));
    for (const grant of workspace.grants) {
      expect(assetIds.has(grant.assetId)).toBe(true);
      expect(userIds.has(grant.userId)).toBe(true);
    }
  });

  test('a team Space names its team, and a team default points back at it', () => {
    for (const space of workspace.spaces) {
      if (space.visibility === 'team') expect(teamIds.has(space.teamId ?? ''), space.name).toBe(true);
    }
    for (const team of teams) {
      if (!team.defaultSpaceId) continue;
      const space = workspace.spaces.find((s) => s.id === team.defaultSpaceId);
      expect(space?.teamId, team.name).toBe(team.id);
      expect(space?.isTeamDefault, team.name).toBe(true);
    }
  });

  test('the door 2 Spaces keep their seed-dev ids and names', () => {
    const seeded = new Map([
      ['7a1e0000-0000-4000-8000-000000000001', 'Company handbook'],
      ['7a1e0000-0000-4000-8000-000000000002', 'Leadership'],
    ]);
    for (const [id, name] of seeded) {
      expect(workspace.spaces.find((s) => s.id === id)?.name).toBe(name);
    }
  });

  test('every star belongs to a user who can view the starred asset', async () => {
    const fetch = createDemoFetch();
    for (const asset of workspace.assets) {
      for (const userId of asset.starredBy) {
        const email = users.find((u) => u.id === userId)!.email;
        const login = await fetch('/v1/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password: 'anything' }),
        });
        const cookie = login.headers.getSetCookie().find((l) => l.startsWith('achilles_session='))!.split(';')[0];
        const view = await fetch(`/v1/workspace/assets/${asset.id}`, { headers: { cookie } });
        expect(view.status, `${email} starred ${asset.title}`).toBe(200);
      }
    }
  });

  test('loading the demo seed creates no team Space: the default Spaces are the fixture rows', () => {
    const store = new DemoStore();
    expect(store.workspace.spaces.size).toBe(workspace.spaces.length);
    expect(store.teams.get(AUTO_SPACE_TEAM_ID)?.autoSpace).toBe(true);
  });
});
