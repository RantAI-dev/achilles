import { expect, test } from 'bun:test';
import { workChangeError, workParent, rollUpEpics, nextWorkKey, promoteStep } from '../workHierarchy';
import type { TaskItem } from '../../types/achilles';

function item(id: string, parentId?: string): TaskItem {
  return {
    id,
    parentId,
    key: id,
    issueType: 'task',
    title: id,
    status: 'todo',
    completed: false,
    bucket: 'today',
    priority: 'medium',
    dueDate: '',
    sourceType: 'personal',
    sourceLabel: 'Personal',
    sourceModule: 'tasks',
    assigneeId: 'me',
  };
}
const root = { ...item('A'), issueType: 'epic' as const };
const child = item('B', 'A'),
  leaf = item('C', 'B'),
  other = item('D');
const all = [root, child, leaf, other];

test('hierarchy is independent of issue type, checks moved subtree height and mixed cycles', () => {
  expect(workChangeError(all, other, { parentId: 'C' })).toBeTruthy();
  expect(workChangeError(all, child, { parentId: 'C' })).toBeTruthy();
  expect(workChangeError(all, child, { parentId: 'D' })).toBeNull();
  expect(workChangeError(all, root, { parentId: 'D' })).toBeTruthy();
  expect(workChangeError(all, child, { blockedByKey: 'D' })).toBeNull();
  expect(
    workChangeError([...all.slice(0, 3), { ...other, blockedByKey: 'B' }], child, { blockedByKey: 'D' }),
  ).toBeTruthy();
  expect(workChangeError(all, leaf, { blockedByKey: 'B' })).toBeTruthy();
  expect(workChangeError(all, child, { projectId: 'different' })).toBeTruthy();
  expect(workParent({ ...item('E'), epicId: 'A' })).toBe('A');
});
test('roll ups follow children and a parent with unfinished work cannot be completed', () => {
  expect(workChangeError(all, child, { status: 'done' })).toBeTruthy();
  expect(workChangeError(all, root, { completed: true })).toBeTruthy();
  expect(rollUpEpics([root, { ...child, status: 'done', completed: true }])[0]?.completed).toBe(true);
  expect(rollUpEpics([root, { ...child, status: 'in_progress' }])[0]?.status).toBe('in_progress');
  expect(workChangeError([...all, { ...item('E'), parentId: 'D' }], child, { parentId: 'E' })).toBeTruthy();
});
test('promotion is idempotent and keys are unique for multiple additions', () => {
  const owner = { ...other, subtasks: [{ id: 's', title: 'Check design', done: false }] };
  const first = promoteStep([owner], owner.id, 's', 'new');
  expect(first[0]?.parentId).toBe(owner.id);
  expect(first[0]?.key).toBe('WRK-1');
  expect(nextWorkKey(first)).toBe('WRK-2');
  expect(promoteStep(first, owner.id, 's', 'retry')).toEqual(first);
  expect(promoteStep([...all, { ...owner, id: 'E', parentId: 'B' }], 'E', 's', 'new')).toHaveLength(5);
});

import { repeatAfterCompletion } from '../workHierarchy';

test('reopening and completing the same occurrence cannot duplicate its successor', () => {
  const recurring: TaskItem = {
    ...other,
    repeat: 'monthly',
    dueDate: '2026-01-31',
    completed: true,
    status: 'done',
  };
  const first = repeatAfterCompletion([recurring], recurring.id, 'next');
  expect(first[0]?.dueDate).toBe('2026-02-28');
  expect(first[0]?.previousOccurrenceId).toBe(recurring.id);
  expect(repeatAfterCompletion(first, recurring.id, 'again')).toHaveLength(2);
});

test('parent readiness covers every advance and ordinary edits cannot decide approvals', () => {
  for (const status of ['in_progress', 'in_review', 'done'] as const) {
    expect(workChangeError(all, child, { status })).toBeTruthy();
    expect(workChangeError([child, { ...leaf, status: 'declined' }], child, { status })).toBeNull();
  }
  expect(workChangeError(all, child, { title: 'Still editable' })).toBeNull();
  const approval = { ...other, workType: 'Approval' as const };
  expect(workChangeError([approval], approval, { completed: true })).toBeTruthy();
});
