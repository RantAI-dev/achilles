import { expect, test } from 'bun:test';
import type { TaskItem, TaskProject, UserProfile } from '../../../../types/achilles';
import type { Participation } from '../contract';
import { createTeamStore } from '../teamStore';
import { workModel, type Directory } from '../workModel';

const user = (id: string): UserProfile => ({
  id, name: id, orgRole: 'member', role: '', initials: id, departmentId: '', departmentName: '',
  email: '', timezone: 'UTC', workingHours: '', status: 'available', avatarColor: '',
});
const project = (id: string): TaskProject => ({
  id, name: id, key: id, visibility: 'company', description: '', color: '', leadId: 'me',
  memberIds: [], ownerTeamId: 'other',
});
const task = (id: string, values: Partial<TaskItem> = {}): TaskItem => ({
  id, title: id, teamId: 't', assigneeId: 'member', completed: false, status: 'todo', projectId: 'p',
  sourceType: 'personal', sourceModule: 'tasks', sourceLabel: '', priority: 'low', dueDate: '',
  bucket: 'today', ...values,
});
const link: Participation = {
  context: 'project:p', teamId: 't', contactId: 'member', roles: { member: ' Reviewer ' },
  responsibility: ' Review ',
};

function setup() {
  const store = createTeamStore();
  const app: Directory = {
    currentUser: user('me'), users: ['me', 'member', 'outside'].map(user),
    teams: [
      { id: 't', name: 'T', handle: 't', description: '', leadId: 'me', memberIds: ['member'] },
      { id: 'other', name: 'A', handle: 'a', description: '', leadId: 'outside', memberIds: [] },
    ],
    tasks: [task('one'), task('two', { projectId: 'q' }), task('none', { teamId: undefined })],
    projects: [project('p'), project('q'), { ...project('old'), status: 'archived' }],
    activeProjectScope: null, activeModule: 'contacts',
    setActiveProjectScope(id) { app.activeProjectScope = id; },
    setActiveModule(mod) { app.activeModule = mod; },
    updateTask(id, patch) {
      app.tasks = app.tasks.map((t) => t.id === id ? { ...t, ...patch } : t);
      return true;
    },
  };
  return { app, view: (enabled = true) => workModel(app, enabled, store, store.snapshot(), () => true) };
}

test('local edits reject stale and duplicate writes, unlink leaves ownership and other roles intact', () => {
  const { app, view } = setup();
  const old = view();
  expect(old.saveLink(link, 'edit')).toBeTruthy();
  expect(old.saveLink(link, 'create')).toBeNull();
  expect(old.saveLink(link, 'create')).toBeTruthy();
  const editing = view();
  expect(editing.links[0]).toEqual({ ...link, responsibility: 'Review', roles: { member: 'Reviewer' } });
  expect(editing.saveLink({ ...link, roles: { member: 'Lead' } }, 'edit')).toBeNull();
  expect(editing.saveLink(link, 'edit')).toBeTruthy();
  expect(editing.removeLink(link.context, 't')).toBeTruthy();
  expect(view().saveLink({ ...link, context: 'project:q' }, 'create')).toBeNull();
  expect(view().links.map((l) => l.roles.member)).toEqual(['Lead', 'Reviewer']);
  expect(view().removeLink(link.context, 't')).toBeNull();
  expect(view().links.map((l) => l.context)).toEqual(['project:q']);
  expect(view().involved(link.context).map((t) => t.id)).toEqual(['t']);
  expect(app.projects[0].ownerTeamId).toBe('other');
  expect(app.teams[0].memberIds).toEqual(['member']);
});

test('direct contributors have independent roles and no team requirement', () => {
  const { view } = setup();
  const person = { context: link.context, userId: 'outside', role: ' Design ' };
  expect(view().savePerson(person, 'edit')).toBeTruthy();
  expect(view().savePerson(person, 'create')).toBeNull();
  expect(view().savePerson(person, 'create')).toBeTruthy();
  expect(view().contributors[0].role).toBe('Design');
  expect(view().savePerson({ ...person, role: 'Review' }, 'edit')).toBeNull();
  expect(view().contributors[0].role).toBe('Review');
  expect(view().removePerson(person.context, person.userId)).toBeNull();
  expect(view().contributors).toEqual([]);
});

test('product scope deduplicates projects and excludes projectless, archived and closed work', () => {
  const { app, view } = setup();
  app.tasks.push(task('old', { projectId: 'old' }), task('done', { status: 'done' }),
    task('epic', { issueType: 'epic' }), task('declined', { status: 'declined' }),
    task('mine', { projectId: undefined, assigneeId: 'me' }));
  const key = view().createProduct('Product', [])!;
  expect(view().work('t', key)).toEqual([]);
  expect(view().updateProductProjects(key, ['p', 'p', 'q'])).toBeNull();
  expect(view().productProjects(key)).toEqual(['p', 'q']);
  expect(view().saveLink(link, 'create')).toBeNull();
  expect(view().links.some((l) => l.context === key)).toBe(false);
  expect(view().work('t', key, true).map((t) => t.id)).toEqual(['one', 'two']);
  expect(view().work('t', null, true).map((t) => t.id)).toEqual(['one', 'two', 'mine']);
  expect(view().work('t', 'project:p')).toHaveLength(4);
  expect(view().updateProductProjects(key, ['old'])).toBeTruthy();
  app.currentUser = user('outside');
  expect(view().productProjects(key)).toEqual([]);
  expect(view().updateProductProjects(key, [])).toBeTruthy();
});

test('scope follows the shell, pins intersect involvement and opening an unrelated team clears scope', () => {
  const { app, view } = setup();
  view().togglePin('other');
  expect(view().myTeams.map((t) => t.id)).toEqual(['other', 't']);
  view().setFocus('project:p');
  expect(app.activeProjectScope).toBe('p');
  expect(view().myTeams.map((t) => t.id)).toEqual(['t']);
  view().navigate({ kind: 'team', teamId: 'other', tab: 'work' });
  expect(app.activeModule).toBe('tasks');
  expect(view().focus).toBeNull();
  view().navigate(null);
  view().togglePin('other');
  expect(view().pinnedIds).toEqual([]);
  expect(view().page).toBeNull();
});

test('private project revocation hides metadata even for admins, including indirect work', () => {
  const { app, view } = setup();
  const key = view().createProduct('Own', ['p'])!;
  view().saveLink(link, 'create');
  view().savePerson({ context: link.context, userId: 'outside', role: 'Lead' }, 'create');
  view().navigate({ kind: 'roster', context: link.context });
  view().setFocus(link.context);
  app.currentUser.orgRole = 'admin';
  Object.assign(app.projects[0], { visibility: 'private', leadId: 'outside' });
  const v = view();
  expect(v.contexts.some((c) => c.key === link.context)).toBe(false);
  expect(v.links).toEqual([]);
  expect(v.page).toBeNull();
  expect(v.focus).toBeNull();
  expect(v.contributors).toEqual([]);
  expect(v.productProjects(key)).toEqual([]);
  expect(v.involved(link.context)).toEqual([]);
  expect(v.work('t', key)).toEqual([]);
  expect(v.assign('one', null)).toBeTruthy();
  expect(v.removeLink(link.context, 't')).toBeTruthy();
  expect(v.createProduct('bad', ['p'])).toBeNull();
});

test('roles and open assignments independently block removing current members', () => {
  const { app, view } = setup();
  expect(view().membershipConflict('t', ['me'])).toBe(true);
  app.tasks = [];
  expect(view().membershipConflict('t', ['me'])).toBe(false);
  view().saveLink(link, 'create');
  expect(view().membershipConflict('t', ['me'])).toBe(true);
  expect(view().membershipConflict('t', ['me', 'member'])).toBe(false);
  app.teams[0].memberIds = [];
  expect(view().links[0].roles).toEqual({});
  expect(view().links[0].contactId).toBe('');
  expect(view().saveLink(link, 'edit')).toBeTruthy();
});

test('read-only, archived, disabled and guest writes fail and assignment honors updateTask', () => {
  const { app, view } = setup();
  app.projects[0].leadId = 'outside';
  expect(view().saveLink(link, 'create')).toBeTruthy();
  expect(view().saveLink({ ...link, context: 'project:old' }, 'create')).toBeTruthy();
  expect(view().assign('none', 't')).toBeNull();
  expect(app.tasks[2].teamId).toBe('t');
  expect(view().assign('none', null)).toBeNull();
  expect(app.tasks[2].teamId).toBeUndefined();
  app.updateTask = () => false;
  expect(view().assign('one', null)).toBeTruthy();
  for (const enabled of [false, true]) {
    if (enabled) app.currentUser.orgRole = 'guest';
    const v = view(enabled);
    expect(v.enabled).toBe(false);
    expect(v.contexts).toEqual([]);
    expect(v.myTeams).toEqual([]);
    expect(v.work('t', null)).toEqual([]);
    expect(v.createProduct('no', [])).toBeNull();
    expect(v.saveLink({ ...link, context: 'project:q' }, 'create')).toBeTruthy();
  }
});

test('general triage rights never expose unrelated personal work to team leads', () => {
  const { app, view } = setup();
  app.tasks = [
    task('personal', { projectId: undefined, teamId: 'other', assigneeId: 'outside' }),
    task('request', { projectId: undefined, teamId: 'other', assigneeId: 'outside', status: 'triage' }),
  ];
  expect(view().work('other', null)).toEqual([]);
  app.tasks[1]!.reporterId = app.currentUser.id;
  expect(view().work('other', null).map((item) => item.id)).toEqual(['request']);
});
