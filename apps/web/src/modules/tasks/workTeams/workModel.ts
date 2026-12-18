import {
  canManageProject, canTriageProject, canViewProject, isOrgAdmin, isTeamMember,
} from '../../../lib/permissions';
import { createUniqueId } from '../../../store/helpers';
import type { AchillesContextValue } from '../../../store/types';
import type { TaskItem, Team } from '../../../types/achilles';
import type { ContextKey, WorkContext, WorkTeams } from './contract';
import { validRole, validateParticipation } from './participation';
import type { TeamState, TeamStore } from './teamStore';

export type Directory = Pick<AchillesContextValue,
  'projects' | 'tasks' | 'teams' | 'users' | 'currentUser' | 'activeProjectScope' |
  'setActiveProjectScope' | 'activeModule' | 'setActiveModule' | 'updateTask'>;

const denied = 'This item is unavailable or you do not have permission to change it.';
const conflict = 'This entry has changed. Reopen it and try again.';
const projectKey = (id: string): ContextKey => `project:${id}`;
const isOpen = (t: TaskItem) => !t.completed && t.status !== 'done' &&
  t.status !== 'declined' && t.issueType !== 'epic';
const byName = (a: Team, b: Team) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

export function workModel(
  app: Directory, enabled: boolean, store: TeamStore, state: TeamState, current: () => boolean,
): WorkTeams {
  const { currentUser: actor, activeProjectScope } = app;
  enabled = enabled && actor.orgRole !== 'guest';
  const teams = enabled ? app.teams : [];
  const directory = new Map(teams.map((team) => [team.id, team]));
  const users = new Set(enabled ? app.users.map((user) => user.id) : []);
  const projects = enabled ? app.projects.filter((p) => canViewProject(actor, p, teams)) : [];
  const active = new Set(projects.filter((p) => p.status !== 'archived').map((p) => p.id));
  const products = state.products.filter((p) => enabled && p.ownerId === actor.id);
  const contexts: WorkContext[] = projects.map((p) => ({
    key: projectKey(p.id), name: p.name, archived: p.status === 'archived',
    canManage: active.has(p.id) && canManageProject(actor, p, teams),
  }));
  const scopes = new Map<ContextKey, Set<string>>();
  for (const id of active) scopes.set(projectKey(id), new Set([id]));
  for (const product of products) {
    contexts.push({ key: product.key, name: product.name, canManage: true, archived: false });
    scopes.set(product.key, new Set(product.projectIds.filter((id) => active.has(id))));
  }
  const visible = new Map(contexts.map((c) => [c.key, c]));
  const writable = () => enabled && current();
  const manage = (key: ContextKey) => writable() && visible.get(key)?.canManage;
  const links = state.links.flatMap((link) => {
    const team = directory.get(link.teamId);
    if (!team || !visible.has(link.context)) return [];
    const roles = Object.fromEntries(Object.entries(link.roles).filter(([id]) =>
      users.has(id) && isTeamMember(id, team)));
    const contactId = Object.hasOwn(roles, link.contactId) ? link.contactId : '';
    return [{ ...link, contactId, roles }];
  });
  const contributors = state.contributors.filter((c) => visible.has(c.context) && users.has(c.userId))
    .map((c) => ({ ...c }));

  const triage = enabled && canTriageProject(actor, undefined, teams);
  const leads = (task: TaskItem) => task.teamId && directory.get(task.teamId)?.leadId === actor.id;
  const personal = (task: TaskItem) => task.assigneeId === actor.id || task.reporterId === actor.id;
  const tasks = new Map<string, TaskItem>();
  const owned = new Map<string, TaskItem[]>();
  for (const task of enabled ? app.tasks : []) {
    if (task.projectId ? !active.has(task.projectId) : !personal(task) && !leads(task) && !isOrgAdmin(actor) && !(task.status === 'triage' && triage)) continue;
    if (tasks.has(task.id)) continue;
    tasks.set(task.id, task);
    if (!task.teamId || !directory.has(task.teamId)) continue;
    const group = owned.get(task.teamId) ?? [];
    group.push(task);
    owned.set(task.teamId, group);
  }
  const work: WorkTeams['work'] = (id, key, openOnly) =>
    (owned.get(id) ?? []).filter((t) => (!openOnly || isOpen(t)) &&
      (key === null || (t.projectId && scopes.get(key)?.has(t.projectId))));
  const involved: WorkTeams['involved'] = (key) => {
    const ids = new Set(links.filter((l) => l.context === key).map((l) => l.teamId));
    for (const [id, items] of owned) {
      if (items.some((t) => t.projectId && scopes.get(key)?.has(t.projectId))) ids.add(id);
    }
    return teams.filter((team) => ids.has(team.id)).sort(byName);
  };
  const focus = activeProjectScope
    ? active.has(activeProjectScope) ? projectKey(activeProjectScope) : null
    : state.productFocus && scopes.has(state.productFocus) ? state.productFocus : null;
  const pinnedIds = state.pinnedIds.filter((id) => directory.has(id));
  const pins = new Set(pinnedIds);
  const myTeams = (focus ? involved(focus) : teams)
    .filter((team) => pins.has(team.id) || isTeamMember(actor.id, team)).sort(byName);
  const setFocus: WorkTeams['setFocus'] = (key) => {
    if (!writable()) return;
    if (key !== null && !scopes.has(key) && !store.snapshot().products.some(p => p.key === key && p.ownerId === actor.id)) return;
    const scope = key?.startsWith('project:') ? key.slice(8) : null;
    if (scope !== activeProjectScope) app.setActiveProjectScope(scope);
    const productFocus = scope ? null : key;
    if (store.snapshot().productFocus !== productFocus) store.patch({ productFocus });
  };
  const page = state.page;
  const canOpen = (target: typeof page) => target?.kind === 'team'
    ? directory.has(target.teamId) : target === null || visible.has(target.context);
  const validProjects = (ids: string[]) => ids.every((id) => active.has(id));

  return {
    enabled, contexts, links, contributors, myTeams, pinnedIds, focus, setFocus, work, involved,
    page: page && canOpen(page) ? { ...page } : null,
    navigate(target) {
      if (!writable() || !canOpen(target)) return;
      if (target?.kind === 'team' && focus && !involved(focus).some((t) => t.id === target.teamId))
        setFocus(null);
      if (target && app.activeModule !== 'tasks') app.setActiveModule('tasks');
      store.patch({ page: target && { ...target } });
    },
    togglePin(id) {
      if (!writable() || !directory.has(id)) return;
      const ids = store.snapshot().pinnedIds;
      store.patch({ pinnedIds: ids.includes(id) ? ids.filter((i) => i !== id) : [...ids, id] });
    },
    saveLink(value, mode) {
      const team = directory.get(value.teamId);
      if (!team || !manage(value.context)) return denied;
      const error = validateParticipation(value, team, app.users);
      if (error) return error;
      const rows = store.snapshot().links;
      const match = (l: typeof value) => l.context === value.context && l.teamId === team.id;
      const found = rows.find(match);
      if (mode === 'create' && found) return 'This team is already linked.';
      if (mode === 'edit' && (!found || found !== state.links.find(match))) return conflict;
      const roles = Object.fromEntries(Object.entries(value.roles).map(([id, role]) => [id, role.trim()]));
      const next = { ...value, roles, responsibility: value.responsibility.trim() };
      store.patch({ links: found ? rows.map((l) => l === found ? next : l) : [...rows, next] });
      return null;
    },
    removeLink(context, teamId) {
      if (!manage(context) || !directory.has(teamId)) return denied;
      const row = state.links.find((l) => l.context === context && l.teamId === teamId);
      const rows = store.snapshot().links;
      if (!row || !rows.includes(row)) return conflict;
      store.patch({ links: rows.filter((l) => l !== row) });
      return null;
    },
    savePerson(value, mode) {
      if (!manage(value.context) || !users.has(value.userId)) return denied;
      if (!validRole(value.role)) return 'Enter a role of 1 to 60 characters.';
      const rows = store.snapshot().contributors;
      const match = (c: typeof value) => c.context === value.context && c.userId === value.userId;
      const found = rows.find(match);
      if (mode === 'create' && found) return 'This person is already a contributor.';
      if (mode === 'edit' && (!found || found !== state.contributors.find(match))) return conflict;
      const next = { ...value, role: value.role.trim() };
      store.patch({ contributors: found ? rows.map((c) => c === found ? next : c) : [...rows, next] });
      return null;
    },
    removePerson(context, userId) {
      if (!manage(context) || !users.has(userId)) return denied;
      const row = state.contributors.find((c) => c.context === context && c.userId === userId);
      const rows = store.snapshot().contributors;
      if (!row || !rows.includes(row)) return conflict;
      store.patch({ contributors: rows.filter((c) => c !== row) });
      return null;
    },
    assign(taskId, teamId) {
      const task = tasks.get(taskId);
      if (!writable() || !task || (teamId !== null && !directory.has(teamId))) return denied;
      if (!task.projectId && task.status !== 'triage' && !personal(task) && !leads(task) && !isOrgAdmin(actor))
        return denied;
      return app.updateTask(taskId, { teamId: teamId ?? undefined }) ? null : denied;
    },
    createProduct(name, projectIds) {
      if (!writable() || !name.trim() || !validProjects(projectIds)) return null;
      const key: ContextKey = `product:${createUniqueId('product')}`;
      const product = { key, name: name.trim(), ownerId: actor.id, projectIds: [...new Set(projectIds)] };
      store.patch({ products: [...store.snapshot().products, product] });
      return key;
    },
    productProjects(key) {
      return key.startsWith('product:') ? [...(scopes.get(key) ?? [])] : [];
    },
    updateProductProjects(key, ids) {
      const row = products.find((p) => p.key === key);
      if (!manage(key) || !row || !validProjects(ids)) return denied;
      const rows = store.snapshot().products;
      if (!rows.includes(row)) return conflict;
      // Editing visible associations must not silently detach an inaccessible project.
      const retained = row.projectIds.filter((id) => !active.has(id));
      const projectIds = [...new Set([...ids, ...retained])];
      store.patch({ products: rows.map((p) => p === row ? { ...p, projectIds } : p) });
      return null;
    },
    membershipConflict(teamId, nextIds) {
      const team = directory.get(teamId);
      if (!team || !current()) return false;
      const keep = new Set(nextIds);
      const removing = (id: string) => users.has(id) && isTeamMember(id, team) && !keep.has(id);
      return links.some((l) => l.teamId === teamId && scopes.has(l.context) &&
        Object.keys(l.roles).some(removing)) || work(teamId, null, true).some((t) => removing(t.assigneeId));
    },
  };
}
