import { describe, expect, it } from 'bun:test';
import { seedWorkspaceDataSource } from '../../demo/seedDataSource';
import type { WorkspaceSpace } from '../../types/achilles';
import { getCollaboratorIdsForGuest } from '../permissions';

// With the seed Workspace slice gone, the context serves an empty `spaces` to the chat
// guest-collaborator hook. The seed's only guest must keep exactly the collaborators she
// reaches through projects; a seed change that relies on Space membership fails here.
describe('guest collaborators with the empty context spaces', () => {
  it('keeps Taylor Scott at Alex Morgan and Jordan Lee', () => {
    const snap = seedWorkspaceDataSource.loadInitialSnapshot();
    const guests = snap.users.filter((u) => u.orgRole === 'guest');
    expect(guests).toHaveLength(1);
    const taylor = guests[0];
    expect(taylor.name).toBe('Taylor Scott');

    const spaces = (snap as unknown as { spaces?: WorkspaceSpace[] }).spaces ?? [];
    const ids = getCollaboratorIdsForGuest(taylor, [], snap.projects, spaces, snap.teams);
    const names = [...ids]
      .map((id) => snap.users.find((u) => u.id === id)?.name)
      .sort();
    expect(names).toEqual(['Alex Morgan', 'Jordan Lee']);
  });
});
