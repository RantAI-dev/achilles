import { isIsoDate } from '../../../../lib/taskDates';
import { randomUuid } from '../../../../lib/randomUuid';
import { WORK_PRIORITIES, TITLE_MAX } from '../../workCommands/workRules';
import type { WorkItemDetail } from '../../../../api/clients/work/items';
import {
  personName,
  personOptions,
  projectName,
  projectScopeNote,
} from './data';
import type {
  AssignTaskDraft,
  AssignTaskPreview,
  CompleteTaskPreview,
  CopilotActor,
  CopilotPreview,
  CopilotPreviewMeta,
  CopilotRefs,
  CreateTaskDraft,
  CreateTaskPreview,
  MoveTaskDraft,
  MoveTaskPreview,
} from './types';

const PREVIEW_TTL_MS = 10 * 60_000;

export interface PreviewContext {
  actor: CopilotActor;
  orgId: string;
  scopeKey: string;
  refs: CopilotRefs;
}

export function freshPreviewMeta(now = Date.now()): CopilotPreviewMeta {
  return {
    previewId: `wcprev-${randomUuid()}`,
    commandId: `wccmd-${randomUuid()}`,
    createdAt: now,
    expiresAt: now + PREVIEW_TTL_MS,
  };
}

function binding(ctx: PreviewContext, meta: CopilotPreviewMeta) {
  return {
    ...meta,
    actorId: ctx.actor.id,
    orgId: ctx.orgId,
    scopeKey: ctx.scopeKey,
  };
}

export function createValidationError(
  refs: CopilotRefs,
  actor: CopilotActor,
  draft: CreateTaskDraft,
): string | null {
  const title = draft.title.trim();
  if (!title) return 'Add a title for the task.';
  if (title.length > TITLE_MAX) return `Use a title of 1 to ${TITLE_MAX} characters.`;
  if (draft.projectId) {
    const project = refs.projects.find((row) => row.id === draft.projectId);
    if (!project || project.state === 'archived') {
      return 'Choose an active project you can read, or No project.';
    }
  }
  const people = personOptions(refs.directory, actor);
  if (!draft.assigneeId || !people.some((person) => person.id === draft.assigneeId)) {
    return 'Choose an active assignee with access to this work.';
  }
  if (draft.dueOn && draft.dueOn.trim() && !isIsoDate(draft.dueOn.trim())) {
    return 'Choose a valid due date.';
  }
  if (!WORK_PRIORITIES.includes(draft.priority as (typeof WORK_PRIORITIES)[number])) {
    return 'Choose a valid priority.';
  }
  return null;
}

function createPreviewWith(
  ctx: PreviewContext,
  draft: CreateTaskDraft,
  meta: CopilotPreviewMeta,
): CreateTaskPreview {
  const validationError = createValidationError(ctx.refs, ctx.actor, draft) ?? undefined;
  const project = draft.projectId
    ? ctx.refs.projects.find((row) => row.id === draft.projectId)
    : undefined;
  const assigneeName = personName(ctx.refs.directory, ctx.actor, draft.assigneeId);
  return {
    ...binding(ctx, meta),
    actionId: 'work.createTask',
    status: 'open',
    draft: { ...draft, title: draft.title, dueOn: draft.dueOn?.trim() ? draft.dueOn : null },
    destination: {
      projectName: projectName(ctx.refs.projects, draft.projectId),
      projectVersion: project?.version ?? null,
      assigneeName,
      scopeNote: projectScopeNote(
        ctx.refs.projects,
        draft.projectId,
        assigneeName,
        ctx.actor.name,
      ),
    },
    validationError,
  };
}

export function buildCreatePreview(
  ctx: PreviewContext,
  draft: CreateTaskDraft,
  meta: CopilotPreviewMeta = freshPreviewMeta(),
): CreateTaskPreview {
  return createPreviewWith(ctx, draft, meta);
}

export function assignPermissionError(
  detail: Pick<WorkItemDetail, 'isArchived' | 'capabilities'>,
  actor: CopilotActor,
): string | null {
  if (actor.orgRole === 'guest') return 'Guests cannot reassign work.';
  if (detail.isArchived) return 'Archived work is read-only.';
  if (!detail.capabilities.canEdit) return 'You cannot change this work item.';
  return null;
}

export function movePermissionError(
  detail: Pick<WorkItemDetail, 'isArchived' | 'capabilities' | 'parentId' | 'childIds'>,
  actor: CopilotActor,
): string | null {
  if (actor.orgRole === 'guest') return 'Guests cannot move work.';
  if (detail.isArchived) return 'Archived work is read-only.';
  if (detail.parentId || detail.childIds.length > 0) {
    return 'Only a standalone work item with no parent or children can move.';
  }
  if (!detail.capabilities.canMove) return 'You cannot move this work item.';
  return null;
}

export function completePermissionError(
  detail: Pick<
    WorkItemDetail,
    'isArchived' | 'capabilities' | 'typeKey' | 'category' | 'isBlocked'
  >,
): string | null {
  if (detail.isArchived) return 'Archived work is read-only.';
  if (detail.typeKey === 'epic') return 'Epic status follows its children.';
  if (detail.typeKey === 'approval') return 'Approval status changes through its decision.';
  if (detail.category === 'done' || detail.category === 'declined') {
    return 'That work item is already done.';
  }
  if (detail.isBlocked) return 'Resolve blockers before completing this work.';
  if (!detail.capabilities.canTransition) return 'You cannot change the status of this work.';
  return null;
}

function assignValidationError(
  refs: CopilotRefs,
  actor: CopilotActor,
  target: AssignTaskPreview['target'],
  draft: AssignTaskDraft,
): string | null {
  const people = personOptions(refs.directory, actor);
  if (!draft.assigneeId || !people.some((person) => person.id === draft.assigneeId)) {
    return 'Choose an active assignee with access to this work.';
  }
  if (draft.assigneeId === target.currentAssigneeId) {
    return 'That work item is already assigned to that person.';
  }
  return null;
}

function assignPreviewWith(
  ctx: PreviewContext,
  target: AssignTaskPreview['target'],
  draft: AssignTaskDraft,
  meta: CopilotPreviewMeta,
): AssignTaskPreview {
  return {
    ...binding(ctx, meta),
    actionId: 'work.assignTask',
    status: 'open',
    draft: { ...draft },
    target,
    validationError: assignValidationError(ctx.refs, ctx.actor, target, draft) ?? undefined,
  };
}

function assignTarget(
  ctx: PreviewContext,
  detail: Pick<
    WorkItemDetail,
    'id' | 'key' | 'title' | 'version' | 'projectId' | 'assigneeId'
  >,
): AssignTaskPreview['target'] {
  return {
    itemId: detail.id,
    version: detail.version,
    key: detail.key,
    title: detail.title,
    projectId: detail.projectId ?? null,
    projectName: projectName(ctx.refs.projects, detail.projectId),
    currentAssigneeId: detail.assigneeId ?? null,
    currentAssigneeName: personName(ctx.refs.directory, ctx.actor, detail.assigneeId),
  };
}

export function buildAssignPreview(
  ctx: PreviewContext,
  detail: Pick<
    WorkItemDetail,
    'id' | 'key' | 'title' | 'version' | 'projectId' | 'assigneeId'
  >,
  assigneeId: string,
  meta: CopilotPreviewMeta = freshPreviewMeta(),
): AssignTaskPreview {
  return assignPreviewWith(
    ctx,
    assignTarget(ctx, detail),
    { taskId: detail.id, assigneeId },
    meta,
  );
}

function moveValidationError(
  refs: CopilotRefs,
  target: MoveTaskPreview['target'],
  draft: MoveTaskDraft,
): string | null {
  if (draft.projectId) {
    const project = refs.projects.find((row) => row.id === draft.projectId);
    if (!project || project.state === 'archived') {
      return 'Choose an active destination project or No project.';
    }
  }
  if (draft.projectId === target.projectId) {
    return 'That work item is already in that project.';
  }
  return null;
}

function movePreviewWith(
  ctx: PreviewContext,
  target: MoveTaskPreview['target'],
  draft: MoveTaskDraft,
  meta: CopilotPreviewMeta,
): MoveTaskPreview {
  const project = draft.projectId
    ? ctx.refs.projects.find((row) => row.id === draft.projectId)
    : undefined;
  return {
    ...binding(ctx, meta),
    actionId: 'work.moveTask',
    status: 'open',
    draft: { ...draft },
    target,
    destination: {
      projectName: projectName(ctx.refs.projects, draft.projectId),
      projectVersion: project?.version ?? null,
    },
    validationError: moveValidationError(ctx.refs, target, draft) ?? undefined,
  };
}

function moveTarget(
  ctx: PreviewContext,
  detail: Pick<WorkItemDetail, 'id' | 'key' | 'title' | 'version' | 'projectId' | 'teamId'>,
): MoveTaskPreview['target'] {
  return {
    itemId: detail.id,
    version: detail.version,
    key: detail.key,
    title: detail.title,
    projectId: detail.projectId ?? null,
    projectName: projectName(ctx.refs.projects, detail.projectId),
    teamId: detail.teamId ?? null,
  };
}

export function buildMovePreview(
  ctx: PreviewContext,
  detail: Pick<WorkItemDetail, 'id' | 'key' | 'title' | 'version' | 'projectId' | 'teamId'>,
  projectId: string | null,
  meta: CopilotPreviewMeta = freshPreviewMeta(),
): MoveTaskPreview {
  return movePreviewWith(
    ctx,
    moveTarget(ctx, detail),
    { taskId: detail.id, projectId, teamId: detail.teamId ?? null },
    meta,
  );
}

export function buildCompletePreview(
  ctx: PreviewContext,
  detail: Pick<
    WorkItemDetail,
    'id' | 'key' | 'title' | 'version' | 'category' | 'typeKey'
  >,
  meta: CopilotPreviewMeta = freshPreviewMeta(),
): CompleteTaskPreview {
  return {
    ...binding(ctx, meta),
    actionId: 'work.completeTask',
    status: 'open',
    draft: { taskId: detail.id },
    target: {
      itemId: detail.id,
      version: detail.version,
      key: detail.key,
      title: detail.title,
      category: detail.category,
      typeKey: detail.typeKey,
    },
  };
}

export function editCopilotPreview(
  preview: CopilotPreview,
  patch:
    | Partial<CreateTaskDraft>
    | Partial<AssignTaskDraft>
    | Partial<MoveTaskDraft>,
  ctx: PreviewContext,
): CopilotPreview {
  const meta = freshPreviewMeta();
  if (preview.actionId === 'work.createTask') {
    return createPreviewWith(
      ctx,
      { ...preview.draft, ...(patch as Partial<CreateTaskDraft>) },
      meta,
    );
  }
  if (preview.actionId === 'work.assignTask') {
    return assignPreviewWith(
      ctx,
      preview.target,
      { ...preview.draft, ...(patch as Partial<AssignTaskDraft>) },
      meta,
    );
  }
  if (preview.actionId !== 'work.moveTask') return preview;
  return movePreviewWith(
    ctx,
    preview.target,
    { ...preview.draft, ...(patch as Partial<MoveTaskDraft>) },
    meta,
  );
}
