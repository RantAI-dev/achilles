import { describe, expect, it } from 'bun:test';
import type { TaskItem, TaskProject, TaskSprint, Team, UserProfile } from '../../../../types/achilles';
import type { ProductWorkspaceState } from '../../productWork/model/types';
import type { WorkContext } from '../../workTeams/contract';
import type { Clause, Criteria } from '../../workQuery/contract';
import { filterRows } from '../../workQuery/engine';
import { DEFAULT_FILTERS, type CustomWorkType } from '../types';
import { buildWorkQuery, legacyFilterLookup, type WorkQuerySources } from '../workQueryAdapter';
import { filterItems, type FilterLookups } from '../workRules';

const user = (id: string, name: string): UserProfile => ({
  id,
  name,
  initials: name.slice(0, 2),
  role: '',
  orgRole: 'member',
  departmentId: 'd1',
  departmentName: 'Product',
  email: `${id}@example.test`,
  timezone: 'UTC',
  workingHours: '',
  status: 'available',
  avatarColor: '#000',
});

const project: TaskProject = {
  id: 'p1',
  key: 'Q4L',
  name: 'Q4 Launch',
  color: '#000',
  description: '',
  leadId: 'u1',
  memberIds: ['u1'],
  visibility: 'company',
  status: 'active',
};

const team: Team = {
  id: 't1',
  name: 'Engineering',
  handle: 'engineering',
  description: '',
  leadId: 'u1',
  memberIds: ['u1'],
};

const sprint: TaskSprint = {
  id: 's1',
  projectId: 'p1',
  name: 'Sprint 8',
  goal: '',
  startDate: '2026-12-01',
  endDate: '2026-12-14',
  status: 'active',
};

const task = (id: string, over: Partial<TaskItem> = {}): TaskItem => ({
  id,
  key: id.toUpperCase(),
  title: `Work ${id}`,
  completed: false,
  status: 'todo',
  dueDate: '',
  bucket: 'upcoming',
  priority: 'medium',
  assigneeId: 'u1',
  reporterId: 'u2',
  sourceType: 'personal',
  sourceLabel: '',
  sourceModule: 'tasks',
  ...over,
});

const productContext: WorkContext = {
  key: 'product:ach',
  name: 'Achilles',
  canManage: true,
  archived: false,
};

const workspace = (): ProductWorkspaceState => ({
  productKey: 'product:ach',
  meta: {
    vision: '',
    audience: '',
    goal: '',
    initiative: '',
    metricName: '',
    base: 0,
    target: 1,
    unit: '',
    reviewDate: '',
    ownerId: 'u1',
  },
  areas: [{ id: 'prod', name: 'Productivity' }],
  features: [
    {
      id: 'ach-work',
      productKey: 'product:ach',
      areaId: 'prod',
      name: 'Work',
      summary: '',
      ownerId: 'u1',
      stage: 'Live',
      dependsOn: [],
      documents: [],
      decisions: [],
      audit: [],
    },
    {
      id: 'ach-task',
      productKey: 'product:ach',
      areaId: 'prod',
      parentId: 'ach-work',
      name: 'Task management',
      summary: '',
      ownerId: 'u1',
      stage: 'Live',
      dependsOn: [],
      documents: [],
      decisions: [],
      audit: [],
    },
  ],
  directTaskIds: [],
  featureLinks: { b: ['ach-task'] },
  projectScopes: {},
  opportunities: [],
  releases: [],
  metrics: [],
  itemVersions: {},
  followUps: {},
});

const customTypes: CustomWorkType[] = [
  { name: 'Partnership', field: { label: 'Seats', type: 'number' }, stages: ['A', 'B', 'C', 'D'] },
];

const items: TaskItem[] = [
  task('a', {
    key: 'WEB-1',
    title: 'Fix bug',
    issueType: 'bug',
    status: 'in_progress',
    priority: 'urgent',
    projectId: 'p1',
    teamId: 't1',
    assigneeId: 'u1',
    reporterId: 'u2',
    startDate: '2026-12-01T09:00:00Z',
    dueDate: '2026-12-10T09:00:00Z',
    publishDate: '2026-12-15',
    notes: 'Checkout notes SSO',
    labels: ['frontend', 'release'],
    storyPoints: 5,
    sprintId: 's1',
    customFields: { Seats: '24', Severity: 'Major' },
    ...({ createdAt: '2026-11-01T12:34:00Z', updatedAt: '2026-12-02T08:00:00Z' } as Partial<TaskItem>),
  }),
  task('b', {
    key: 'Q4L-9',
    title: 'Q4 SSO task',
    projectId: 'p1',
    assigneeId: 'u2',
    dueDate: '2026-12-20',
  }),
  task('c', {
    key: 'WRK-2',
    title: 'Teamless backlog',
    issueType: 'story',
    status: 'backlog',
    priority: 'low',
    parentId: 'a',
    blockedByKey: 'Q4L-9',
    labels: ['design'],
  }),
  task('d', {
    key: 'HID-1',
    title: 'Hidden product work',
    status: 'done',
    priority: 'high',
    ...({ productIds: ['secret'], featureIds: ['secret-feat'] } as Partial<TaskItem>),
  }),
];

const sources = (over: Partial<WorkQuerySources> = {}): WorkQuerySources => ({
  items,
  projects: [project],
  teams: [team],
  users: [user('u1', 'Alex Morgan'), user('u2', 'Sam Lee')],
  sprints: [sprint],
  customTypes,
  contexts: [productContext],
  workspaces: { 'product:ach': workspace() },
  inContext: () => false,
  productProjects: () => [],
  currentUserId: 'u1',
  today: '2026-12-01',
  ...over,
});

const where = (children: Clause['children']): Criteria => ({ where: { kind: 'all', children }, order: [] });
const ids = (model: ReturnType<typeof buildWorkQuery>, criteria: Criteria) =>
  filterRows(model.rows, criteria, model.context).map((row) => row.id);

describe('Work query adapter', () => {
  it('normalizes visible rows, raw IDs, labels via options and plain dates', () => {
    const model = buildWorkQuery(sources());
    expect(model.rows.map((row) => row.id)).toEqual(['a', 'b', 'c', 'd']);
    const a = model.rowById.get('a')!;
    expect(a.values.text).toBe('WEB-1 Fix bug frontend release Checkout notes SSO');
    expect(a.values.description).toBe('Checkout notes SSO');
    expect(a.values.key).toBe('WEB-1');
    expect(a.values.title).toBe('Fix bug');
    expect(a.values.project).toBe('p1');
    expect(a.values.team).toBe('t1');
    expect(a.values.assignee).toBe('u1');
    expect(a.values.reporter).toBe('u2');
    expect(a.values.sprint).toBe('s1');
    expect(a.values.status).toBe('in_progress');
    expect(a.values.priority).toBe('urgent');
    expect(a.values.type).toBe('bug');
    expect(a.values.label).toEqual(['frontend', 'release']);
    expect(a.values.start).toBe('2026-12-01');
    expect(a.values.due).toBe('2026-12-10');
    expect(a.values.publish).toBe('2026-12-15');
    expect(a.values.created).toBe('2026-11-01');
    expect(a.values.updated).toBe('2026-12-02');
    expect(a.values.points).toBe(5);
    expect(a.values['cf[Seats]' as keyof typeof a.values]).toBe(24);
    expect(a.values['cf[Severity]' as keyof typeof a.values]).toBe('Major');

    const b = model.rowById.get('b')!;
    expect(b.values.product).toEqual(['ach']);
    expect(b.values.feature).toEqual(['ach-task']);
    expect(b.values.team).toBeNull();
    expect(b.values.blocked).toBe('false');
    expect(b.values.type).toBe('task');
    expect(b.values.priority).toBe('medium');

    const c = model.rowById.get('c')!;
    expect(c.values.project).toBeNull();
    expect(c.values.team).toBeNull();
    expect(c.values.parent).toBe('a');
    expect(c.values.status).toBe('backlog');
    expect(c.values.type).toBe('story');
    expect(c.values.blocked).toBe('true');

    const d = model.rowById.get('d')!;
    expect(d.values.product).toEqual([]);
    expect(d.values.feature).toEqual([]);

    const options = model.context.options;
    expect(options.product).toEqual([{ value: 'ach', label: 'Achilles' }]);
    expect(options.feature).toEqual([
      { value: 'ach-work', label: 'Work' },
      { value: 'ach-task', label: 'Task management' },
    ]);
    expect(options.team).toEqual([{ value: 't1', label: 'Engineering' }]);
    expect(options.project).toEqual([{ value: 'p1', label: 'Q4 Launch' }]);
    expect(options.assignee).toEqual([
      { value: 'u1', label: 'Alex Morgan' },
      { value: 'u2', label: 'Sam Lee' },
    ]);
    expect(options.parent).toContainEqual({ value: 'a', label: 'WEB-1' });
    expect(options.parent).toContainEqual({ value: 'c', label: 'WRK-2' });
    expect(options.status?.map((choice) => choice.value)).toEqual([
      'todo',
      'in_progress',
      'in_review',
      'done',
      'declined',
      'triage',
      'backlog',
    ]);
    expect(options.blocked).toEqual([
      { value: 'true', label: 'Blocked' },
      { value: 'false', label: 'Ready' },
    ]);
    expect(options.type).toContainEqual({ value: 'bug', label: 'Bug' });
    expect(options.type).toContainEqual({ value: 'partnership', label: 'Partnership' });
    expect(options.source).toContainEqual({ value: 'personal', label: 'Personal' });
    expect(options.sprint).toEqual([{ value: 's1', label: 'Sprint 8' }]);
    expect(model.context.custom).toEqual([
      { field: 'cf[Seats]', label: 'Seats', kind: 'number' },
      { field: 'cf[Severity]', label: 'Severity', kind: 'text' },
    ]);
  });

  it('filters and orders through the shared engine with real product and feature membership', () => {
    const model = buildWorkQuery(sources());
    expect(ids(model, where([{ kind: 'rule', field: 'product', op: '=', values: ['Achilles'] }]))).toEqual(['b']);
    expect(ids(model, where([{ kind: 'rule', field: 'feature', op: '=', values: ['Task management'] }]))).toEqual(['b']);
    expect(ids(model, where([{ kind: 'rule', field: 'feature', op: '=', values: ['secret-feat'] }]))).toEqual([]);
    expect(ids(model, where([{ kind: 'rule', field: 'product', op: '=', values: ['secret'] }]))).toEqual([]);
    expect(ids(model, where([{ kind: 'rule', field: 'team', op: 'IS EMPTY', values: [] }]))).toEqual(['b', 'c', 'd']);
    expect(ids(model, where([{ kind: 'rule', field: 'project', op: 'IS EMPTY', values: [] }]))).toEqual(['c', 'd']);
    expect(ids(model, where([{ kind: 'rule', field: 'parent', op: '=', values: ['WEB-1'] }]))).toEqual(['c']);
    expect(ids(model, where([{ kind: 'rule', field: 'blocked', op: '=', values: ['true'] }]))).toEqual(['a', 'c']);
    expect(ids(model, where([{ kind: 'rule', field: 'status', op: '=', values: ['backlog'] }]))).toEqual(['c']);
    expect(ids(model, where([{ kind: 'rule', field: 'priority', op: '=', values: ['urgent'] }]))).toEqual(['a']);
    expect(ids(model, where([{ kind: 'rule', field: 'type', op: '=', values: ['bug'] }]))).toEqual(['a']);
    expect(ids(model, where([{ kind: 'rule', field: 'label', op: '=', values: ['release'] }]))).toEqual(['a']);
    expect(ids(model, where([{ kind: 'rule', field: 'assignee', op: '=', values: ['Alex Morgan'] }]))).toEqual(['a', 'c', 'd']);
    expect(ids(model, where([{ kind: 'rule', field: 'project', op: '=', values: ['Q4 Launch'] }]))).toEqual(['a', 'b']);
    expect(ids(model, where([{ kind: 'rule', field: 'cf[Seats]', op: '>=', values: ['20'] }]))).toEqual(['a']);
    expect(ids(model, where([{ kind: 'rule', field: 'text', op: '~', values: ['SSO'] }]))).toEqual(['a', 'b']);
    expect(ids(model, where([{ kind: 'rule', field: 'description', op: '~', values: ['SSO'] }]))).toEqual(['a']);
    const ordered = filterRows(
      model.rows,
      { where: { kind: 'all', children: [] }, order: [{ field: 'priority', direction: 'desc' }] },
      model.context,
    ).map((row) => row.id);
    expect(ordered).toEqual(['a', 'd', 'b', 'c']);
  });

  it('intersects legacy basic product and feature filters with authorized attribution', () => {
    const model = buildWorkQuery(sources());
    const lookups: FilterLookups = {
      projects: [project],
      teams: [team],
      users: [user('u1', 'Alex Morgan'), user('u2', 'Sam Lee')],
      customTypes,
      surface: { contexts: [productContext], focus: null },
      inContext: () => false,
      attribution: legacyFilterLookup(model),
    };
    expect(filterItems(items, { ...DEFAULT_FILTERS, feature: 'ach-task' }, lookups).map((row) => row.id)).toEqual(['b']);
    expect(filterItems(items, { ...DEFAULT_FILTERS, product: 'ach' }, lookups).map((row) => row.id)).toEqual(['b']);
    expect(filterItems(items, { ...DEFAULT_FILTERS, product: 'product:ach' }, lookups).map((row) => row.id)).toEqual(['b']);
    expect(filterItems(items, { ...DEFAULT_FILTERS, product: '__none__' }, lookups).map((row) => row.id)).toEqual([
      'a',
      'c',
      'd',
    ]);
    expect(filterItems(items, { ...DEFAULT_FILTERS, feature: 'secret-feat' }, lookups)).toEqual([]);
  });
});
