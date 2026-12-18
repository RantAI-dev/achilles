import type { AchillesContextValue } from '../../../store/types';
import type { ItemResourceLink, ResourceRef } from '../connectedWork/types';
import { canChangeWorkItem, canViewWorkItem } from '../connectedWork/itemRules';
import {
  getOriginSourceKey,
  getSourceOriginItem,
  recordSourceOrigin,
} from './workCommandStore';
import { sameSource } from './sourceRefs';
import { taskSourceFieldsForRef, validateTaskDraft } from './workRules';
import type { SourceCreateResult, WorkBacklinkRow, WorkSource, WorkTaskDraft } from './types';

type SourceApp = Pick<
  AchillesContextValue,
  'currentUser' | 'organization' | 'isDemoMode' | 'tasks' | 'projects' | 'teams' | 'users' | 'addTask'
>;

export function workLocalAvailable(app: Pick<SourceApp, 'isDemoMode'>, options: {
  tasksAccessible: boolean;
  demoRoute: boolean;
}): boolean {
  return app.isDemoMode && options.tasksAccessible && options.demoRoute;
}

/**
 * Creates one Work item for a source event. The same source event always returns the first item
 * and never creates a duplicate; an item the actor cannot read is reported without metadata.
 */
export function createWorkFromSource(
  app: SourceApp,
  source: WorkSource,
  draft: WorkTaskDraft,
  options: { available: boolean }
): SourceCreateResult {
  if (!options.available || !app.isDemoMode) {
    return { ok: false, error: 'Creating work from this source is not available on this server yet.' };
  }
  const priorId = getSourceOriginItem(source.key);
  if (priorId) {
    const prior = app.tasks.find((task) => task.id === priorId);
    if (!prior || !canViewWorkItem(app.currentUser, prior, app.projects, app.teams)) {
      return { ok: false, error: 'This source is already linked to work you cannot open.' };
    }
    return { ok: true, itemId: prior.id, existing: true };
  }
  const env = {
    actor: app.currentUser,
    projects: app.projects,
    teams: app.teams,
    users: app.users,
  };
  const draftError = validateTaskDraft(env, draft);
  if (draftError) return { ok: false, error: draftError };
  const sourceFields = taskSourceFieldsForRef(source.ref);
  const itemId = app.addTask({
    title: draft.title.trim(),
    issueType: 'task',
    status: 'todo',
    priority: draft.priority,
    projectId: draft.projectId ?? undefined,
    assigneeId: draft.assigneeId,
    reporterId: app.currentUser.id,
    dueDate: draft.dueDate ?? '',
    sourceType: sourceFields.sourceType,
    sourceLabel: source.label,
    sourceModule: sourceFields.sourceModule,
    sourceEntityId: sourceFields.sourceEntityId,
  });
  if (!itemId) {
    return { ok: false, error: 'Could not create work. Check the project and permissions, then try again.' };
  }
  recordSourceOrigin(source.key, itemId);
  return { ok: true, itemId };
}

export interface SourceLinkResult {
  ok: boolean;
  existing?: boolean;
  error?: string;
}

/** Links existing work to a source. It stores a reference only; nothing is copied or moved. */
export function linkWorkToSource(
  app: Pick<SourceApp, 'currentUser' | 'tasks' | 'projects' | 'teams' | 'users' | 'isDemoMode'>,
  state: { itemLinks: readonly ItemResourceLink[] },
  source: WorkSource,
  itemId: string,
  addLink: (itemId: string, ref: ResourceRef) => string | null,
  options: { available: boolean }
): SourceLinkResult {
  if (!options.available || !app.isDemoMode) {
    return { ok: false, error: 'Linking work from this source is not available on this server yet.' };
  }
  const task = app.tasks.find((row) => row.id === itemId);
  if (
    !task ||
    !canViewWorkItem(app.currentUser, task, app.projects, app.teams) ||
    !canChangeWorkItem(app.currentUser, task, app.projects, app.teams)
  ) {
    return { ok: false, error: 'That work item is unavailable or read-only.' };
  }
  if (
    getOriginSourceKey(itemId) === source.key ||
    getSourceOriginItem(source.key) === itemId
  ) {
    return { ok: true, existing: true };
  }
  const linked = state.itemLinks.some(
    (link) => link.itemId === itemId && sameSource(link.source, source.ref)
  );
  if (linked) return { ok: true, existing: true };
  const error = addLink(itemId, source.ref);
  if (error) return { ok: false, error };
  return { ok: true };
}

/**
 * Visible backlinks for one source part, after ACL and dedup. Origin rows come from the canonical
 * task source plus the per-source origin id; reference rows come from connected work links.
 */
export function collectSourceBacklinks(
  app: Pick<AchillesContextValue, 'currentUser' | 'tasks' | 'projects' | 'teams'>,
  itemLinks: readonly ItemResourceLink[],
  source: WorkSource | null
): WorkBacklinkRow[] {
  if (!source) return [];
  const rows = new Map<string, WorkBacklinkRow>();
  const hasPart = Boolean(source.ref.partType || source.ref.partId);
  for (const task of app.tasks) {
    if (!canViewWorkItem(app.currentUser, task, app.projects, app.teams)) continue;
    const matchesModule =
      task.sourceModule === source.ref.sourceModule &&
      task.sourceEntityId === source.ref.resourceId;
    if (!matchesModule) continue;
    const matchesPart = hasPart
      ? getOriginSourceKey(task.id) === source.key
      : getOriginSourceKey(task.id) === source.key ||
        getOriginSourceKey(task.id) === undefined;
    if (!matchesPart) continue;
    rows.set(task.id, {
      item: task,
      relation: 'origin',
      canUnlink: false,
    });
  }
  for (const link of itemLinks) {
    if (link.relation !== 'reference') continue;
    if (!sameSource(link.source, source.ref)) continue;
    const task = app.tasks.find((row) => row.id === link.itemId);
    if (!task) continue;
    if (!canViewWorkItem(app.currentUser, task, app.projects, app.teams)) continue;
    if (rows.has(task.id)) continue;
    rows.set(task.id, {
      item: task,
      relation: 'reference',
      linkId: link.id,
      canUnlink: canChangeWorkItem(app.currentUser, task, app.projects, app.teams),
    });
  }
  return [...rows.values()].sort((a, b) => {
    const left = a.item.key ?? a.item.title;
    const right = b.item.key ?? b.item.title;
    return left.localeCompare(right) || a.item.id.localeCompare(b.item.id);
  });
}

/** The canonical "create" result from a source event, used by the legacy one-click push. */
export function sourceAlreadyOriginItem(sourceKey: string): string | undefined {
  return getSourceOriginItem(sourceKey);
}
