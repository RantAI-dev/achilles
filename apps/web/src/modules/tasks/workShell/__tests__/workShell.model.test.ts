import { canViewWorkItem, canChangeWorkItem } from '../../connectedWork/itemRules';
import { canEditTask } from '../../registryWork/workRules';
import { describe, expect, test } from 'bun:test';
import type { TaskItem, TaskProject, Team, UserProfile } from '../../../../types/achilles';
import {
  buildWorkUrl,
  destinationToState,
  parseWorkLocation,
  type WorkNavState,
} from '../nav';
import { visibleWorkItems, visibleWorkProjects } from '../useWorkSurface';

const user = (id: string, orgRole: UserProfile['orgRole'] = 'member'): UserProfile => ({
  id,
  name: id,
  initials: id.slice(0, 2),
  role: '',
  orgRole,
  departmentId: 'd',
  departmentName: '',
  email: `${id}@example.test`,
  timezone: 'UTC',
  workingHours: '',
  status: 'available',
  avatarColor: '#000',
});

const project = (id: string, over: Partial<TaskProject> = {}): TaskProject => ({
  id,
  key: id.toUpperCase(),
  name: `Project ${id}`,
  color: '#4C8DFF',
  description: '',
  leadId: 'lead',
  memberIds: [],
  visibility: 'company',
  status: 'active',
  ...over,
});

const task = (id: string, over: Partial<TaskItem> = {}): TaskItem => ({
  id,
  key: id.toUpperCase(),
  title: `Work ${id}`,
  completed: false,
  status: 'todo',
  dueDate: '',
  bucket: 'upcoming',
  priority: 'medium',
  issueType: 'task',
  assigneeId: 'someone',
  reporterId: 'someone',
  sourceType: 'personal',
  sourceModule: 'tasks',
  sourceLabel: '',
  ...over,
});

const teams: Team[] = [
  { id: 'eng', name: 'Engineering', handle: 'eng', description: '', leadId: 'lead', memberIds: ['member'] },
  { id: 'design', name: 'Design', handle: 'design', description: '', leadId: 'other', memberIds: [] },
];

describe('Work routes', () => {
  test('parses the Work deep links, query routes and browser-shareable item link', () => {
    expect(parseWorkLocation('/tasks', '')).toEqual({
      view: null,
      itemId: null,
      teamPage: null,
      explicitView: false,
    });
    expect(parseWorkLocation('/tasks', '?item=t1')).toEqual({
      view: null,
      itemId: 't1',
      teamPage: null,
      explicitView: false,
    });
    expect(parseWorkLocation('/tasks/all', '').view).toEqual({ kind: 'all' });
    expect(parseWorkLocation('/tasks/my/overdue', '').view).toEqual({ kind: 'my', bucket: 'overdue' });
    expect(parseWorkLocation('/tasks/items/t1', '').itemId).toBe('t1');
    expect(parseWorkLocation('/tasks/items/ItemCase', '').itemId).toBe('ItemCase');
    expect(parseWorkLocation('/tasks/products/ach/catalog', '').view).toEqual({
      kind: 'product',
      id: 'ach',
      tab: 'catalog',
    });
    expect(parseWorkLocation('/tasks/projects/q4/work', '?item=t1')).toMatchObject({
      view: { kind: 'project', id: 'q4', tab: 'work' },
      itemId: 't1',
      explicitView: true,
    });
    expect(parseWorkLocation('/tasks', '?project=q4&tab=overview&classic=1').view).toEqual({
      kind: 'project',
      id: 'q4',
      tab: 'overview',
      classic: true,
    });
    const team = parseWorkLocation('/tasks', '?team=launch&tab=members');
    expect(team.view).toEqual({ kind: 'teams' });
    expect(team.teamPage).toEqual({ kind: 'team', teamId: 'launch', tab: 'members' });
    expect(parseWorkLocation('/tasks', '?roster=project%3Aq4').teamPage).toEqual({
      kind: 'roster',
      context: 'project:q4',
    });
    expect(parseWorkLocation('/tasks', '?release=r1').view).toEqual({ kind: 'release', id: 'r1' });
    expect(parseWorkLocation('/calendar', '').view).toBeNull();
  });

  test('builds item links as /tasks?item=<id> and keeps personal Today at /tasks', () => {
    expect(buildWorkUrl({ view: { kind: 'my', bucket: 'today' }, itemId: null })).toBe('/tasks');
    expect(buildWorkUrl({ view: { kind: 'all' }, itemId: 'item 1' })).toBe('/tasks?item=item%201');
    expect(buildWorkUrl({ view: { kind: 'my', bucket: 'all' }, itemId: null })).toBe('/tasks?my=all');
    expect(buildWorkUrl({ view: { kind: 'product', id: 'ach', tab: 'catalog' }, itemId: null })).toBe(
      '/tasks?product=ach&tab=catalog',
    );
    expect(
      buildWorkUrl({ view: { kind: 'project', id: 'q4', tab: 'work', classic: true }, itemId: null }),
    ).toBe('/tasks?project=q4&tab=work&classic=1');
    expect(
      buildWorkUrl(
        { view: { kind: 'teams' }, itemId: null },
        { kind: 'team', teamId: 'launch', tab: 'work' },
      ),
    ).toBe('/tasks?team=launch&tab=work');
  });

  test('item destinations stay over the current view while navigation replaces it', () => {
    const current: WorkNavState = { view: { kind: 'project', id: 'q4', tab: 'work' }, itemId: null };
    expect(destinationToState(current, { kind: 'item', id: 't1' })).toEqual({
      view: current.view,
      itemId: 't1',
    });
    expect(destinationToState(current, { kind: 'product', id: 'ach', tab: 'catalog' })).toEqual({
      view: { kind: 'product', id: 'ach', tab: 'catalog' },
      itemId: null,
    });
    expect(destinationToState(current, { kind: 'calendar', context: 'project:q4' })).toEqual({
      view: { kind: 'project', id: 'q4', tab: 'calendar' },
      itemId: null,
    });
    expect(destinationToState(current, { kind: 'docs', context: 'product:ach' })).toEqual({
      view: { kind: 'product', id: 'ach', tab: 'docs' },
      itemId: null,
    });
  });
});

describe('WorkSurface ACL boundary', () => {
  const company = project('company');
  const teamProject = project('team', { visibility: 'team', ownerTeamId: 'eng', memberIds: ['member'] });
  const privateProject = project('private', { visibility: 'private', leadId: 'other', memberIds: ['member', 'guest'] });
  const archived = project('archived', { status: 'archived' });
  const projects = [company, teamProject, privateProject, archived];
  const tasks = [
    task('company-work', { projectId: 'company', assigneeId: 'other' }),
    task('team-work', { projectId: 'team', assigneeId: 'other' }),
    task('private-work', { projectId: 'private', assigneeId: 'other' }),
    task('archived-work', { projectId: 'archived', assigneeId: 'other' }),
    task('missing-project', { projectId: 'gone', assigneeId: 'member' }),
    task('assigned', { assigneeId: 'member' }),
    task('reported', { reporterId: 'member' }),
    task('other-personal', { assigneeId: 'other' }),
    task('team-lead', { teamId: 'eng', assigneeId: 'other' }),
    task('design-work', { teamId: 'design', assigneeId: 'other' }),
    task('general-triage', { status: 'triage', assigneeId: '' }),
    task('other-team-triage', { status: 'triage', teamId: 'design', assigneeId: '' }),
    task('team-triage', { status: 'triage', teamId: 'eng', assigneeId: '' }),
  ];

  test('member sees visible projects including archives, own personal work and responsible-team items only', () => {
    const member = user('member');
    expect(visibleWorkProjects(member, projects, teams).map((row) => row.id)).toEqual([
      'company',
      'team',
      'private',
      'archived',
    ]);
    expect(visibleWorkItems(member, tasks, projects, teams).map((row) => row.id)).toEqual([
      'company-work',
      'team-work',
      'private-work',
      'archived-work',
      'assigned',
      'reported',
    ]);
  });

  test('team lead gets responsible team work and general triage, never unrelated personal items', () => {
    const lead = user('lead');
    const other = tasks.find(item => item.id === 'other-team-triage')!;
    expect(canViewWorkItem(lead, other, projects, teams)).toBe(false);
    expect(canChangeWorkItem(lead, other, projects, teams)).toBe(false);
    expect(canEditTask(other, projects, lead, teams)).toBe(false);
    expect(visibleWorkItems(lead, tasks, projects, teams).map((row) => row.id)).toEqual([
      'company-work',
      'team-work',
      'archived-work',
      'team-lead',
      'general-triage',
      'team-triage',
    ]);
  });

  test('admin reads all visible projects but not private projects without membership, and no hidden project work', () => {
    const admin = user('admin', 'admin');
    expect(visibleWorkProjects(admin, projects, teams).map((row) => row.id)).toEqual([
      'company',
      'team',
      'archived',
    ]);
    const ids = visibleWorkItems(admin, tasks, projects, teams).map((row) => row.id);
    expect(ids).toContain('team-work');
    expect(ids).toContain('archived-work');
    expect(ids).toContain('other-personal');
    expect(ids).not.toContain('private-work');
    expect(ids).not.toContain('missing-project');
  });

  test('guest member sees only invited private project items without edit rights on others work', () => {
    const guest = user('guest', 'guest');
    expect(visibleWorkProjects(guest, projects, teams).map((row) => row.id)).toEqual(['private']);
    const otherPrivate = tasks.find((item) => item.id === 'private-work')!;
    expect(canViewWorkItem(guest, otherPrivate, projects, teams)).toBe(true);
    expect(canChangeWorkItem(guest, otherPrivate, projects, teams)).toBe(false);
    const ids = visibleWorkItems(guest, [...tasks, task('guest-own', { assigneeId: 'guest' })], projects, teams).map(
      (row) => row.id,
    );
    expect(ids).toEqual(['private-work', 'guest-own']);
  });

  test('non-member guest sees no private or company projects, items, or counts', () => {
    const outsider = user('outsider-guest', 'guest');
    expect(visibleWorkProjects(outsider, projects, teams)).toEqual([]);
    const privateItem = tasks.find((item) => item.id === 'private-work')!;
    expect(canViewWorkItem(outsider, privateItem, projects, teams)).toBe(false);
    const ids = visibleWorkItems(
      outsider,
      [...tasks, task('outsider-own', { assigneeId: 'outsider-guest' })],
      projects,
      teams,
    ).map((row) => row.id);
    expect(ids).toEqual(['outsider-own']);
  });
});
