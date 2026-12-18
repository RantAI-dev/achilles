import { createUniqueId } from '../../../store/helpers';
import { workChangeError } from '../../../lib/workHierarchy';
import type { TaskItem } from '../../../types/achilles';
import { canChangeWorkItem, canViewWorkItem, isBlocked, isEpic, isOpen } from '../connectedWork/itemRules';
import { workItemPath } from './sourceRefs';
import {
  abortCommandConfirmation,
  beginCommandConfirmation,
  finishCommandConfirmation,
  getExecutedCommandItem,
  isPreviewCommandSuperseded,
} from './workCommandStore';
import type {
  WorkCommandActionId,
  WorkCommandDraft,
  WorkCommandEnv,
  WorkCommandPreview,
  WorkCommandResultInfo,
} from './types';
import {
  audienceNote,
  availableProjects,
  draftToPreviewFields,
  eligibleAssignees,
  isScopeChanging,
  taskStatusLabel,
  validateCommandDraft,
} from './workRules';
import type { ParsedWorkCommand } from './commandParser';
import type { WorkCommandUiHandlers as WorkCommandEnvHandlers } from './types';

const PREVIEW_TTL_MS = 10 * 60_000;

export interface ImmediateCommandOutcome {
  content: string;
  citations?: Array<{ label: string; module: 'tasks' | 'calendar' | 'workspace' | 'approvals' | 'contacts'; entityId?: string }>;
  preview?: WorkCommandPreview;
}

export interface PreviewOutcome {
  preview?: WorkCommandPreview;
  error?: string;
}

export interface ConfirmOutcome {
  ok: boolean;
  result?: WorkCommandResultInfo;
  error?: string;
  stale?: boolean;
}

function nowIsoTime(): string {
  return new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function commandTimestamp(): string {
  return nowIsoTime();
}

function canUseWriteCommands(env: WorkCommandEnv): string | null {
  if (!env.tasksAccessible) return 'Work is not available for your account. Nothing was changed.';
  if (!env.localWorkAvailable) {
    return 'Work changes need the server work-items API, which is not connected yet. Nothing was changed.';
  }
  return null;
}

function previewBase(env: WorkCommandEnv, actionId: WorkCommandActionId, input: unknown) {
  const createdAt = Date.now();
  return {
    previewId: `wcprev-${createUniqueId('id')}`,
    commandId: `wccmd-${createUniqueId('id')}`,
    actionId,
    actorId: env.actor.id,
    orgId: env.orgId,
    createdAt,
    expiresAt: createdAt + PREVIEW_TTL_MS,
    inputHash: JSON.stringify(input),
  };
}

function previewFieldList(
  env: WorkCommandEnv,
  draft: WorkCommandDraft
): Array<{ label: string; value: string }> {
  return draftToPreviewFields(env, draft);
}

export function buildCreatePreview(
  env: WorkCommandEnv,
  draft: WorkCommandDraft
): PreviewOutcome {
  const blocked = canUseWriteCommands(env);
  if (blocked) return { error: blocked };
  const error = validateCommandDraft(env, draft);
  if (error) return { error };
  const base = previewBase(env, 'work.createTask', draft);
  return {
    preview: {
      ...base,
      label: 'Confirm & create',
      title: 'Create work',
      description: `Create "${draft.title.trim()}" as ${draft.issueType}.`,
      fields: previewFieldList(env, draft),
      scopeNote: audienceNote(env, draft.projectId, draft.assigneeId),
      scopeChanging: isScopeChanging(env, draft.projectId, draft.assigneeId),
      destructive: false,
      draft,
    },
  };
}

export function buildMovePreview(
  env: WorkCommandEnv,
  taskId: string,
  projectId: string | null
): PreviewOutcome {
  const blocked = canUseWriteCommands(env);
  if (blocked) return { error: blocked };
  const task = env.tasks.find((row) => row.id === taskId);
  if (!task || !canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return { error: 'That work item is unavailable.' };
  }
  if (!canChangeWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return { error: 'That work item is read-only.' };
  }
  if (env.actor.orgRole === 'guest') {
    return { error: 'Guests cannot move work between projects.' };
  }
  if (projectId) {
    const project = env.projects.find((row) => row.id === projectId);
    if (!project || project.status === 'archived') return { error: 'Choose an active destination project.' };
    if (!availableProjects(env.actor, env.projects, env.teams).some((row) => row.id === projectId)) {
      return { error: 'You do not have access to that project.' };
    }
  }
  const graphError = workChangeError([...env.tasks], task, { projectId: projectId ?? undefined });
  if (graphError) return { error: graphError };
  const oldProject = task.projectId
    ? env.projects.find((row) => row.id === task.projectId)?.name ?? 'Project'
    : 'No project';
  const newProject = projectId
    ? env.projects.find((row) => row.id === projectId)?.name ?? 'Project'
    : 'No project';
  const base = previewBase(env, 'work.moveTask', {
    taskId,
    projectId,
    snapshot: snapshotOf(task),
  });
  return {
    preview: {
      ...base,
      label: 'Confirm move',
      title: `Move ${task.key ?? task.title}`,
      description: `Move "${task.title}" from ${oldProject} to ${newProject}.`,
      fields: [
        { label: 'Work item', value: task.key ? `${task.key} · ${task.title}` : task.title },
        { label: 'Project', value: `${oldProject} → ${newProject}` },
      ],
      scopeNote:
        projectId
          ? `This changes the project scope and audience. ${audienceNote(env, projectId, task.assigneeId)}`
          : 'This makes the item personal work and removes project visibility.',
      scopeChanging: true,
      destructive: false,
      draft: null,
      targetTaskId: task.id,
      targetTaskSnapshot: snapshotOf(task),
      targetProjectId: projectId,
    },
  };
}

export function buildAssignPreview(
  env: WorkCommandEnv,
  taskId: string,
  assigneeId: string
): PreviewOutcome {
  const blocked = canUseWriteCommands(env);
  if (blocked) return { error: blocked };
  const task = env.tasks.find((row) => row.id === taskId);
  if (!task || !canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return { error: 'That work item is unavailable.' };
  }
  if (!canChangeWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return { error: 'That work item is read-only.' };
  }
  const projectId = task.projectId ?? null;
  const candidates = eligibleAssignees(env, projectId);
  const assignee = env.users.find(
    (user) => user.id === assigneeId && candidates.some((candidate) => candidate.id === user.id)
  );
  if (!assignee) return { error: 'That assignee cannot access this work item.' };
  if (assignee.id === task.assigneeId) return { error: 'That work item is already assigned to them.' };
  const graphError = workChangeError([...env.tasks], task, { assigneeId });
  if (graphError) return { error: graphError };
  const oldAssignee = env.users.find((user) => user.id === task.assigneeId)?.name ?? 'Unassigned';
  const base = previewBase(env, 'work.assignTask', {
    taskId,
    assigneeId,
    snapshot: snapshotOf(task),
  });
  return {
    preview: {
      ...base,
      label: 'Confirm assign',
      title: `Assign ${task.key ?? task.title}`,
      description: `Reassign "${task.title}" from ${oldAssignee} to ${assignee.name}.`,
      fields: [
        { label: 'Work item', value: task.key ? `${task.key} · ${task.title}` : task.title },
        { label: 'Assignee', value: `${oldAssignee} → ${assignee.name}` },
      ],
      scopeNote: `Assignment changes who owns and can see this work. ${audienceNote(env, projectId, assignee.id)}`,
      scopeChanging: true,
      destructive: false,
      draft: null,
      targetTaskId: task.id,
      targetTaskSnapshot: snapshotOf(task),
      targetAssigneeId: assignee.id,
    },
  };
}

export function buildCompletePreview(env: WorkCommandEnv, taskId: string): PreviewOutcome {
  const blocked = canUseWriteCommands(env);
  if (blocked) return { error: blocked };
  const task = env.tasks.find((row) => row.id === taskId);
  if (!task || !canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return { error: 'That work item is unavailable.' };
  }
  if (!canChangeWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return { error: 'That work item is read-only.' };
  }
  if (task.completed || task.status === 'done') return { error: 'That work item is already done.' };
  const graphError = workChangeError([...env.tasks], task, { status: 'done' });
  if (graphError) return { error: graphError };
  const base = previewBase(env, 'work.completeTask', { taskId, snapshot: snapshotOf(task) });
  return {
    preview: {
      ...base,
      label: 'Confirm complete',
      title: `Complete ${task.key ?? task.title}`,
      description: `Mark "${task.title}" as Done?`,
      fields: [
        { label: 'Work item', value: task.key ? `${task.key} · ${task.title}` : task.title },
        { label: 'Status', value: `${taskStatusLabel(task)} → Done` },
      ],
      scopeNote: 'Completing work updates project progress, rollups and dependent items.',
      scopeChanging: false,
      destructive: false,
      draft: null,
      targetTaskId: task.id,
      targetTaskSnapshot: snapshotOf(task),
    },
  };
}

function snapshotOf(task: TaskItem): NonNullable<WorkCommandPreview['targetTaskSnapshot']> {
  return {
    title: task.title,
    projectId: task.projectId ?? null,
    assigneeId: task.assigneeId,
    status: task.status,
  };
}

function sameSnapshot(preview: WorkCommandPreview, task: TaskItem): boolean {
  const expected = preview.targetTaskSnapshot;
  if (!expected) return true;
  const current = snapshotOf(task);
  return (
    expected.title === current.title &&
    expected.projectId === current.projectId &&
    expected.assigneeId === current.assigneeId &&
    expected.status === current.status
  );
}

export function previewForParsed(
  env: WorkCommandEnv,
  parsed: ParsedWorkCommand
): PreviewOutcome {
  if (parsed.kind !== 'write') return { error: 'This command does not need confirmation.' };
  if (parsed.actionId === 'work.createTask' && parsed.draft) {
    return buildCreatePreview(env, parsed.draft);
  }
  if (parsed.actionId === 'work.moveTask' && parsed.taskId) {
    return buildMovePreview(env, parsed.taskId, parsed.projectId ?? null);
  }
  if (parsed.actionId === 'work.assignTask' && parsed.taskId && parsed.assigneeId) {
    return buildAssignPreview(env, parsed.taskId, parsed.assigneeId);
  }
  if (parsed.actionId === 'work.completeTask' && parsed.taskId) {
    return buildCompletePreview(env, parsed.taskId);
  }
  return { error: 'This command is incomplete. Try naming the work item clearly.' };
}

export function editPreviewDraft(
  env: WorkCommandEnv,
  preview: WorkCommandPreview,
  patch: Partial<WorkCommandDraft>
): PreviewOutcome {
  if (preview.actionId !== 'work.createTask' || !preview.draft) {
    return { error: 'Only task drafts can be edited here. Cancel and ask again.' };
  }
  if (Date.now() > preview.expiresAt) return { error: 'This draft expired. Ask again to make a new one.' };
  const nextDraft: WorkCommandDraft = { ...preview.draft, ...patch };
  const error = validateCommandDraft(env, nextDraft);
  if (error) return { error };
  const base = previewBase(env, 'work.createTask', nextDraft);
  return {
    preview: {
      ...base,
      label: 'Confirm & create',
      title: 'Create work',
      description: `Create "${nextDraft.title.trim()}" as ${nextDraft.issueType}.`,
      fields: previewFieldList(env, nextDraft),
      scopeNote: audienceNote(env, nextDraft.projectId, nextDraft.assigneeId),
      scopeChanging: isScopeChanging(env, nextDraft.projectId, nextDraft.assigneeId),
      destructive: false,
      draft: nextDraft,
    },
  };
}

export function runImmediateCommand(
  env: WorkCommandEnv,
  parsed: Exclude<ParsedWorkCommand, { kind: 'write' | 'clarify' | 'refused' }>
): ImmediateCommandOutcome {
  if (parsed.actionId === 'work.showBlockers') {
    if (!env.tasksAccessible) {
      return { content: 'Work is not available for your account.' };
    }
    const visible = env.tasks.filter((task) =>
      canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])
    );
    const scopeProject = env.activeProjectScope
      ? availableProjects(env.actor, env.projects, env.teams).find(
          (project) => project.id === env.activeProjectScope
        )
      : undefined;
    const scoped = scopeProject
      ? visible.filter((task) => task.projectId === scopeProject.id)
      : visible;
    const open = scoped.filter((task) => !isEpic(task) && isOpen(task));
    const blocked = open.filter((task) => isBlocked(task, visible));
    if (blocked.length === 0) {
      return {
        content: scopeProject
          ? `No blocked work in **${scopeProject.name}** that you can read.`
          : 'No blocked work in the items you can read.',
        citations: [{ label: scopeProject ? scopeProject.name : 'Work', module: 'tasks' }],
      };
    }
    return {
      content:
        `${scopeProject ? `In **${scopeProject.name}**, ` : ''}you have **${blocked.length} blocked** visible item${blocked.length === 1 ? '' : 's'}:\n\n` +
        blocked
          .slice(0, 8)
          .map(
            (task) =>
              `• **${task.key ? `${task.key} ` : ''}${task.title}** — Blocked · ${
                task.status === 'in_progress' ? 'In progress' : task.status === 'in_review' ? 'In review' : 'To do'
              }`
          )
          .join('\n'),
      citations: blocked.slice(0, 8).map((task) => ({
        label: task.key ?? task.title,
        module: 'tasks' as const,
        entityId: task.id,
      })),
    };
  }
  if (parsed.actionId === 'work.openCalendar') {
    env.navigate?.('calendar');
    return { content: 'Opening Calendar.', citations: [{ label: 'Calendar', module: 'calendar' }] };
  }
  if (parsed.actionId === 'work.openDashboard') {
    env.navigate?.('workspace');
    return {
      content: 'Opening Workspace dashboards.',
      citations: [{ label: 'Workspace', module: 'workspace' }],
    };
  }
  if (parsed.actionId === 'work.openRequests') {
    env.navigate?.('approvals');
    return { content: 'Opening Requests.', citations: [{ label: 'Requests', module: 'approvals' }] };
  }
  if (parsed.actionId === 'work.openTeams') {
    env.navigate?.('contacts');
    return { content: 'Opening Teams.', citations: [{ label: 'People · Teams', module: 'contacts' }] };
  }
  return { content: 'That command is not available yet.' };
}

export function confirmWorkPreview(
  env: WorkCommandEnv,
  preview: WorkCommandPreview,
  handlers: Pick<WorkCommandEnv, 'actor' | 'orgId'> & {
    addTask: WorkCommandEnvHandlers['addTask'];
    updateTask: WorkCommandEnvHandlers['updateTask'];
  }
): ConfirmOutcome {
  if (preview.actorId !== handlers.actor.id || preview.orgId !== handlers.orgId) {
    return { ok: false, stale: true, error: 'This draft belongs to another session. Ask again.' };
  }
  if (Date.now() > preview.expiresAt) {
    return { ok: false, stale: true, error: 'This draft expired. Ask again to make a new one.' };
  }
  if (isPreviewCommandSuperseded(preview.commandId)) {
    return { ok: false, stale: true, error: 'This draft was replaced by a newer preview. Review the new draft.' };
  }
  const executedId = getExecutedCommandItem(preview.commandId);
  if (executedId) {
    const task = env.tasks.find((row) => row.id === executedId);
    if (!task || !canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
      return { ok: false, stale: true, error: 'This command was already applied to work you cannot open.' };
    }
    return {
      ok: true,
      result: { itemId: task.id, title: task.title, href: workItemPath(task.id) },
    };
  }
  const claim = beginCommandConfirmation(preview.commandId);
  if (claim !== 'started') {
    return { ok: false, error: 'This command is already being applied.' };
  }
  const fail = (error: string, stale = false): ConfirmOutcome => {
    abortCommandConfirmation(preview.commandId);
    return { ok: false, error, stale };
  };
  const blocked = canUseWriteCommands(env);
  if (blocked) return fail(blocked, true);

  if (preview.actionId === 'work.createTask') {
    const draft = preview.draft;
    if (!draft) return fail('This draft is incomplete. Ask again.', true);
    const error = validateCommandDraft(env, draft);
    if (error) return fail(`This draft is no longer valid: ${error}`, true);
    let itemId = '';
    try {
      itemId = handlers.addTask({
        title: draft.title.trim(),
        issueType: draft.issueType,
        priority: draft.priority,
        status: 'todo',
        projectId: draft.projectId ?? undefined,
        assigneeId: draft.assigneeId,
        reporterId: env.actor.id,
        dueDate: draft.dueDate ?? '',
        sourceType: 'personal',
        sourceLabel: 'Copilot command',
        sourceModule: 'tasks',
      });
    } catch {
      return fail('Could not create work. Check the project and permissions, then try again.');
    }
    if (!itemId) {
      return fail('Could not create work. Check the project and permissions, then try again.');
    }
    finishCommandConfirmation(preview.commandId, itemId);
    return { ok: true, result: { itemId, title: draft.title.trim(), href: workItemPath(itemId) } };
  }

  if (!preview.targetTaskId) return fail('This draft has no target work item.', true);
  const task = env.tasks.find((row) => row.id === preview.targetTaskId);
  if (!task || !canViewWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return fail('This work item is no longer available. Review the change again.', true);
  }
  if (!canChangeWorkItem(env.actor, task, [...env.projects], [...env.teams])) {
    return fail('You no longer have permission to change this work item.', true);
  }
  if (!sameSnapshot(preview, task)) {
    return fail('This work item changed since the preview. Ask again to review the new draft.', true);
  }

  if (preview.actionId === 'work.moveTask') {
    if (env.actor.orgRole === 'guest') return fail('Guests cannot move work between projects.', true);
    const projectId = preview.targetProjectId ?? null;
    if (projectId) {
      const project = env.projects.find((row) => row.id === projectId);
      if (
        !project ||
        project.status === 'archived' ||
        !availableProjects(env.actor, env.projects, env.teams).some((row) => row.id === projectId)
      ) {
        return fail('The destination project is no longer available. Review the change again.', true);
      }
    }
    const graphError = workChangeError([...env.tasks], task, { projectId: projectId ?? undefined });
    if (graphError) return fail(graphError, true);
    let ok = false;
    try {
      ok = handlers.updateTask(task.id, { projectId: projectId ?? undefined });
    } catch {
      ok = false;
    }
    if (!ok) return fail('Could not move the work item. Check the project and permissions.');
    finishCommandConfirmation(preview.commandId, task.id);
    return { ok: true, result: { itemId: task.id, title: task.title, href: workItemPath(task.id) } };
  }

  if (preview.actionId === 'work.assignTask') {
    const assigneeId = preview.targetAssigneeId;
    if (!assigneeId) return fail('This draft has no assignee.', true);
    const projectId = task.projectId ?? null;
    const candidate = eligibleAssignees(env, projectId).find((user) => user.id === assigneeId);
    if (!candidate) {
      return fail('The assignee can no longer access this work item. Choose another assignee.', true);
    }
    const graphError = workChangeError([...env.tasks], task, { assigneeId });
    if (graphError) return fail(graphError, true);
    let ok = false;
    try {
      ok = handlers.updateTask(task.id, { assigneeId });
    } catch {
      ok = false;
    }
    if (!ok) return fail('Could not assign the work item. Check the work item and permissions.');
    finishCommandConfirmation(preview.commandId, task.id);
    return { ok: true, result: { itemId: task.id, title: task.title, href: workItemPath(task.id) } };
  }

  if (preview.actionId === 'work.completeTask') {
    const graphError = workChangeError([...env.tasks], task, { status: 'done' });
    if (graphError) return fail(graphError, true);
    let ok = false;
    try {
      ok = handlers.updateTask(task.id, { status: 'done' });
    } catch {
      ok = false;
    }
    if (!ok) return fail('Could not complete the work item. Resolve blockers and try again.');
    finishCommandConfirmation(preview.commandId, task.id);
    return { ok: true, result: { itemId: task.id, title: task.title, href: workItemPath(task.id) } };
  }

  return fail('This action is not available through Copilot.', true);
}

