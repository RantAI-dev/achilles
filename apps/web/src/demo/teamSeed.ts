import orgFixture from './fixtures/org.json';
import teamsFixture from './fixtures/teams.json';
import { randomUuid } from '../lib/randomUuid';
import type { DemoStore } from './store';
import { AUTO_SPACE_TEAM_ID } from './workspaceStore';

/** Loads the seeded teams and their rosters into `store`. The team with autoSpace on is AUTO_SPACE_TEAM_ID. */
export function seedTeams(store: DemoStore, now: string): void {
  for (const t of teamsFixture) {
    store.teams.set(t.id, {
      id: t.id,
      orgId: orgFixture.id,
      handle: t.handle,
      name: t.name,
      description: t.description,
      leadId: t.leadId,
      autoSpace: t.id === AUTO_SPACE_TEAM_ID,
      defaultSpaceId: t.defaultSpaceId ?? null,
      createdAt: now,
      updatedAt: now,
    });
    const seen = new Set<string>([t.leadId]);
    const roster = [t.leadId, ...t.memberIds.filter((id) => (seen.has(id) ? false : (seen.add(id), true)))];
    for (const userId of roster) {
      store.teamMembers.push({
        id: randomUuid(),
        orgId: orgFixture.id,
        teamId: t.id,
        userId,
        addedAt: now,
      });
    }
  }
}
