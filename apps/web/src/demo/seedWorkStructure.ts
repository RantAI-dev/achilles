// Gives the seeded work an owning team and a third level, so the demo shows how epics, items and
// their child work read together. Kept apart from seedData.ts, which may only shrink.
import type { TaskItem } from '../types/achilles';

const PRODUCT = '43fb3d14-2c6c-594c-8efe-de00350e82e7';
const ENGINEERING = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';
const FINANCE = '52bb7af8-e10f-57f0-a486-1b9070c4fb3d';

/** A team here always has the assignee as a member: Work refuses any other pairing. */
const TEAM_BY_KEY: Record<string, string> = {
  'WEB-100': PRODUCT, 'WEB-101': PRODUCT, 'WEB-102': ENGINEERING, 'WEB-103': PRODUCT, 'WEB-104': ENGINEERING,
  'WEB-105': ENGINEERING, 'WEB-109': ENGINEERING,
  'Q4L-200': ENGINEERING, 'Q4L-201': PRODUCT, 'Q4L-202': PRODUCT, 'Q4L-203': PRODUCT, 'Q4L-204': ENGINEERING,
  'Q4L-205': FINANCE, 'Q4L-207': FINANCE, 'Q4L-208': FINANCE, 'Q4L-209': ENGINEERING, 'Q4L-210': ENGINEERING,
  'ONB-300': FINANCE, 'ONB-301': PRODUCT, 'ONB-302': FINANCE, 'ONB-304': FINANCE,
  'ENT-101': ENGINEERING,
};

interface Child {
  id: string;
  key: string;
  parent: string;
  title: string;
  assigneeId: string;
  teamId: string;
  dueDate: string;
  done?: boolean;
}

const ALEX = '94bcde57-5863-5a56-8dac-48bc39c90cef';
const MAYA = '784de967-6af3-5f40-9bb5-287dd2f528e8';
const DAVID = 'ac096b88-e5d9-5f54-b911-206c27aecfd2';

const CHILDREN: Child[] = [
  { id: '0b6f2c1e-5d0a-4c47-9a53-6a0f5f1d7a01', key: 'WEB-107', parent: 'WEB-102', title: 'Build the pricing card grid', assigneeId: DAVID, teamId: ENGINEERING, dueDate: '2026-12-02', done: true },
  { id: '0b6f2c1e-5d0a-4c47-9a53-6a0f5f1d7a02', key: 'WEB-108', parent: 'WEB-102', title: 'Check the cards in dark mode', assigneeId: MAYA, teamId: PRODUCT, dueDate: '2026-12-03' },
  { id: '0b6f2c1e-5d0a-4c47-9a53-6a0f5f1d7a03', key: 'Q4L-211', parent: 'Q4L-202', title: 'Confirm analytics dates with Engineering', assigneeId: ALEX, teamId: PRODUCT, dueDate: '2026-12-15', done: true },
  { id: '0b6f2c1e-5d0a-4c47-9a53-6a0f5f1d7a04', key: 'Q4L-212', parent: 'Q4L-202', title: 'Sync target dates to the Kanban view', assigneeId: DAVID, teamId: ENGINEERING, dueDate: '2026-12-18' },
];

export function withWorkStructure(tasks: readonly TaskItem[]): TaskItem[] {
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  const children = CHILDREN.flatMap((child): TaskItem[] => {
    const parent = byKey.get(child.parent);
    if (!parent) return [];
    const { parent: _parent, done = false, ...fields } = child;
    return [{
      ...fields,
      issueType: 'task',
      parentId: parent.id,
      projectId: parent.projectId,
      reporterId: parent.reporterId,
      priority: 'medium',
      status: done ? 'done' : 'todo',
      completed: done,
      bucket: 'upcoming',
      sourceType: 'personal',
      sourceLabel: parent.key ?? 'Work',
      sourceModule: 'tasks',
    }];
  });
  return [
    ...tasks.map((task) => (task.key && TEAM_BY_KEY[task.key] ? { ...task, teamId: task.teamId ?? TEAM_BY_KEY[task.key] } : task)),
    ...children,
  ];
}
