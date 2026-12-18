import { expect, test } from 'bun:test';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import { buildDashboard, dashboardRows } from '../dashboardModel';

const project = (id: string, values: Partial<TaskProject> = {}): TaskProject => ({
  id,
  key: id.toUpperCase(),
  name: `Project ${id}`,
  color: '#000',
  description: '',
  leadId: 'u1',
  memberIds: [],
  visibility: 'company',
  ...values,
});

const task = (id: string, values: Partial<TaskItem> = {}): TaskItem => ({
  id,
  key: id.toUpperCase(),
  title: `Task ${id}`,
  completed: false,
  status: 'todo',
  dueDate: '',
  bucket: 'upcoming',
  priority: 'medium',
  sourceType: 'personal',
  sourceLabel: '',
  sourceModule: 'tasks',
  assigneeId: 'u1',
  projectId: 'p1',
  teamId: 't1',
  ...values,
});

function surface() {
  const projects = [project('p1'), project('p2', { status: 'archived' })];
  const items = [
    task('open', { teamId: 't1' }),
    task('blocked', { teamId: 't1', blockedByKey: 'OPEN' }),
    task('done', { completed: true, status: 'done', teamId: 't2' }),
    task('declined', { completed: true, status: 'declined', teamId: 't2' }),
    task('epic', { issueType: 'epic', teamId: 't1' }),
    task('archived', { projectId: 'p2', teamId: 't1' }),
    task('outside', { projectId: 'p9', teamId: 't1' }),
    task('open', { title: 'Duplicate id should count once', teamId: 't1' }),
    task('done-blocker', { completed: true, status: 'done', teamId: 't1' }),
    task('unblocked', { blockedByKey: 'DONE-BLOCKER', teamId: 't2' }),
  ];
  return {
    items,
    projects,
    context: 'project:p1' as const,
    inContext: (item: TaskItem) => item.projectId === 'p1',
    teamName: (teamId?: string) => (teamId === 't1' ? 'Marketing' : 'Engineering'),
  };
}

test('dashboard rows exclude epics, archived projects, duplicate ids and non-context items', () => {
  const input = surface();
  const rows = dashboardRows({ ...input, scope: 'all' });
  expect(rows.map((row) => row.id)).toEqual(['open', 'blocked', 'done', 'declined', 'done-blocker', 'unblocked']);
  const openOnly = dashboardRows({ ...input, scope: 'open' });
  expect(openOnly.map((row) => row.id)).toEqual(['open', 'blocked', 'unblocked']);
});

test('dashboard measures count unique items, include blocked in open and count final states as done', () => {
  const result = buildDashboard({ ...surface(), scope: 'all', groupBy: 'team' });
  expect(result.stats).toEqual({ total: 6, open: 3, blocked: 1, done: 3 });
  expect(result.groups).toEqual([
    {
      key: 'Engineering',
      count: 3,
      items: result.groups.find((group) => group.key === 'Engineering')!.items,
    },
    {
      key: 'Marketing',
      count: 3,
      items: result.groups.find((group) => group.key === 'Marketing')!.items,
    },
  ]);
  expect(result.groups[0].items.map((row) => row.id)).toEqual(['done', 'declined', 'unblocked']);
});

test('dashboard recomputes with visible rows and never counts a hidden item', () => {
  const input = surface();
  const visibleOnly = input.items.filter((item) => item.id !== 'open');
  const result = buildDashboard({
    ...input,
    items: visibleOnly,
    scope: 'all',
    groupBy: 'status',
  });
  // 'blocked' still counts as blocked because its prerequisite is now hidden, not proven done.
  expect(result.rows.some((row) => row.id === 'open')).toBe(false);
  expect(result.stats.total).toBe(5);
  expect(result.stats.blocked).toBe(1);
});

test('dashboard groups by status and project with stable read-only results', () => {
  const input = surface();
  const byStatus = buildDashboard({ ...input, scope: 'all', groupBy: 'status' });
  expect(byStatus.groups.map((group) => group.key)).toContain('To Do');
  expect(byStatus.groups.map((group) => group.key)).toContain('Done');
  const byProject = buildDashboard({ ...input, scope: 'all', groupBy: 'project' });
  expect(byProject.groups.map((group) => group.key)).toEqual(['Project p1']);
});
