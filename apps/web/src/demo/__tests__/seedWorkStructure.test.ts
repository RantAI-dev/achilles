import { expect, test } from 'bun:test';
import { seedWorkspaceDataSource } from '../seedDataSource';

test('every seeded item sits with a team its assignee belongs to', () => {
  const { tasks, teams } = seedWorkspaceDataSource.loadInitialSnapshot();
  const strays = tasks.filter((task) => {
    if (!task.teamId) return false;
    const team = teams.find((row) => row.id === task.teamId);
    return !team || (team.leadId !== task.assigneeId && !team.memberIds.includes(task.assigneeId));
  });
  expect(strays.map((task) => task.key)).toEqual([]);
});
