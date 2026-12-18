import { expect, test } from 'bun:test';
import type { TaskItem, TaskProject } from '../../../../types/achilles';
import {
  collectWorkMarkers,
  linkedMeetingDates,
  sharedCalendarEntries,
} from '../calendarModel';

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
  ...values,
});

test('shared calendar includes active deadlines, publications and linked meetings, excluding epics and archived projects', () => {
  const projects = [project('p1'), project('p2', { status: 'archived' })];
  const items = [
    task('a', { dueDate: '2026-12-14', publishDate: '2026-12-15' }),
    task('done', { completed: true, status: 'done', dueDate: '2026-12-14', publishDate: '2026-12-16' }),
    task('epic', { issueType: 'epic', dueDate: '2026-12-14' }),
    task('archived', { projectId: 'p2', dueDate: '2026-12-14' }),
    task('other', { projectId: 'p9', dueDate: '2026-12-14' }),
  ];
  const rows = sharedCalendarEntries({
    items,
    projects,
    context: 'project:p1',
    inContext: (item, key) => item.projectId === key.slice('project:'.length),
    meetings: [{ id: 'm1', title: 'Launch sync', dateOn: '2026-12-15' }],
  });
  expect(rows.map((row) => `${row.key}@${row.dateOn}`)).toEqual([
    'deadline:a@2026-12-14',
    'meeting:m1:2026-12-15@2026-12-15',
    'publication:a@2026-12-15',
    'publication:done@2026-12-16',
  ]);
});

test('a deadline and a publication on the same day stay two distinct entries', () => {
  const rows = sharedCalendarEntries({
    items: [task('same', { dueDate: '2026-12-15', publishDate: '2026-12-15' })],
    projects: [project('p1')],
    context: 'project:p1',
    inContext: () => true,
  });
  expect(rows.map((row) => row.type)).toEqual(['Deadline', 'Publication']);
  expect(new Set(rows.map((row) => row.key)).size).toBe(2);
});

test('personal Work markers dedupe across project, product and item layers by item and marker kind', () => {
  const projects = [project('p1')];
  const item = task('i1', { dueDate: '2026-12-14', publishDate: '2026-12-15' });
  const markers = collectWorkMarkers(
    [
      { kind: 'project', id: 'p1', tasks: [item] },
      { kind: 'product', id: 'pd1', tasks: [item] },
      { kind: 'item', id: 'i1', tasks: [item] },
    ],
    projects
  );
  expect(markers.map((marker) => marker.key)).toEqual([
    'deadline:i1',
    'publication:i1',
  ]);
  expect(markers.map((marker) => marker.dateOn)).toEqual(['2026-12-14', '2026-12-15']);
});

test('personal markers keep item-layer dates for a done item and drop archived projects', () => {
  const projects = [project('p1'), project('p2', { status: 'archived' })];
  const done = task('done', { completed: true, status: 'done', dueDate: '2026-12-14' });
  const archived = task('old', { projectId: 'p2', dueDate: '2026-12-14' });
  expect(
    collectWorkMarkers([{ kind: 'item', id: 'done', tasks: [done] }], projects).map((m) => m.key)
  ).toEqual(['deadline:done']);
  expect(
    collectWorkMarkers([{ kind: 'project', id: 'p2', tasks: [archived] }], projects)
  ).toEqual([]);
});

test('private blocks without a linked meeting never become shared calendar rows', () => {
  const rows = linkedMeetingDates({
    linkedMeetingIds: new Set(['m1']),
    meetings: [{ id: 'm1', title: 'Launch sync', startAt: '', calendarEventId: null }],
    events: [
      {
        id: 'private',
        title: 'Roadmap writing',
        startAt: '2026-12-17T02:00:00.000Z',
      },
      {
        id: 'meeting-event',
        title: 'Launch sync',
        startAt: '2026-12-15T09:00:00.000Z',
        conference: { provider: 'achilles', meetingId: 'm1' },
      },
    ],
    dateOfInstant: (startAt) => startAt.slice(0, 10),
  });
  expect(rows).toEqual([{ id: 'm1', title: 'Launch sync', dateOn: '2026-12-15' }]);
});
