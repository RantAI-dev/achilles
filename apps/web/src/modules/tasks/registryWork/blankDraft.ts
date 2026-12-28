import { WORKSPACE_TODAY_ISO } from '../../../lib/taskDates';
import type { WorkSurface } from '../workSurface';
import type { CreateDraft, CustomWorkType } from './types';
import { typeOptions } from './workflow';

export interface CreateWorkDefaults {
  projectId?: string;
  parentId?: string;
  typeName?: string;
  assigneeId?: string | null;
  teamId?: string;
}

/** What the New work dialog starts from. A guest creates only in no project, as in `canCreateInProjects`. */
export function blankDraft(
  surface: WorkSurface,
  defaults: CreateWorkDefaults,
  actorId: string,
  customTypes: CustomWorkType[],
  allowed: { isGuest: boolean; userIds: ReadonlySet<string>; teamIds: ReadonlySet<string> },
): CreateDraft {
  const focus = surface.teams.focus;
  const focusProject = focus?.startsWith('project:') ? focus.slice(8) : '';
  const focusActive = surface.projects.some((p) => p.id === focusProject && p.status !== 'archived');
  const typeNames = typeOptions(customTypes)
    .filter((option) => !allowed.isGuest || option.name !== 'Request')
    .map((option) => option.name);
  const typeName =
    defaults.typeName && typeNames.includes(defaults.typeName) ? defaults.typeName : 'Task';
  const parent = defaults.parentId ? surface.items.find((item) => item.id === defaults.parentId) : undefined;
  const teamId = defaults.teamId && allowed.teamIds.has(defaults.teamId) ? defaults.teamId : '';
  const assigneeId =
    defaults.assigneeId !== undefined
      ? defaults.assigneeId && allowed.userIds.has(defaults.assigneeId)
        ? defaults.assigneeId
        : ''
      : actorId;
  return {
    title: '',
    typeName,
    projectId: allowed.isGuest ? '' : defaults.projectId ?? (focusActive ? focusProject : ''),
    parentId: parent && allowed.isGuest && parent.projectId ? '' : defaults.parentId ?? '',
    teamId,
    assigneeId,
    priority: 'medium',
    status: 'todo',
    startDate: '',
    dueDate: parent?.dueDate || WORKSPACE_TODAY_ISO,
    notes: '',
    acceptance: '',
    labels: '',
    publishDate: '',
    channel: '',
    environment: '',
    severity: '',
    stepsToReproduce: '',
    account: '',
    seats: '',
    customValue: '',
    repeat: '',
  };
}
