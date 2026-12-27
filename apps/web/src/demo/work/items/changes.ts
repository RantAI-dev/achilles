import { parseUuid } from '../../http';
import type { WorkItem } from '../state';
import {
  conflict,
  denied,
  invalidField,
  requireTeamExists,
  validateAssignee,
  type WorkScope,
} from './access';
import type { WorkItemChangesInput } from './bodies';
import { changesEmpty } from './bodies';
import { appendHistory } from './extras';
import { recomputeEpicCategory } from './graph';
import {
  charCount,
  validateDateRange,
  validateDateValue,
  validateLabelsValue,
  validatePriorityValue,
  validateTimestampValue,
  validateTitleValue,
} from './validation';

export interface ValidatedChanges {
  title?: string;
  description?: string;
  acceptance?: string;
  priority?: string;
  assigneeIdPresent: boolean;
  assigneeId?: string | null;
  teamIdPresent: boolean;
  teamId?: string | null;
  startOnPresent: boolean;
  startOn?: string | null;
  dueOnPresent: boolean;
  dueOn?: string | null;
  publishOnPresent: boolean;
  publishOn?: string | null;
  publishedAtPresent: boolean;
  publishedAt?: string | null;
  labels?: string[];
  fieldValues?: Record<string, unknown>;
  isArchived?: boolean;
}

export type ChangesResult =
  | { ok: true; value: ValidatedChanges }
  | { ok: false; response: Response };

export function validateChangesDomain(
  work: WorkScope,
  changes: WorkItemChangesInput,
  prefix: string,
): ChangesResult {
  if (changesEmpty(changes)) {
    return { ok: false, response: invalidField(work.ctx.requestId, prefix) };
  }
  if (
    work.caller.role === 'guest' &&
    (changes.assigneeIdPresent || changes.teamIdPresent || changes.isArchived !== undefined)
  ) {
    return { ok: false, response: denied(work.ctx.requestId) };
  }

  const out: ValidatedChanges = {
    assigneeIdPresent: changes.assigneeIdPresent,
    teamIdPresent: changes.teamIdPresent,
    startOnPresent: changes.startOnPresent,
    dueOnPresent: changes.dueOnPresent,
    publishOnPresent: changes.publishOnPresent,
    publishedAtPresent: changes.publishedAtPresent,
  };

  if (changes.title !== undefined) {
    const checked = validateTitleValue(changes.title, `${prefix}/title`);
    if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
    out.title = checked.value;
  }
  if (changes.description !== undefined) {
    if (charCount(changes.description) > 20_000) {
      return { ok: false, response: invalidField(work.ctx.requestId, `${prefix}/description`) };
    }
    out.description = changes.description;
  }
  if (changes.acceptance !== undefined) {
    if (charCount(changes.acceptance) > 10_000) {
      return { ok: false, response: invalidField(work.ctx.requestId, `${prefix}/acceptance`) };
    }
    out.acceptance = changes.acceptance;
  }
  if (changes.priority !== undefined) {
    const checked = validatePriorityValue(changes.priority, `${prefix}/priority`);
    if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
    out.priority = checked.value;
  }
  if (changes.assigneeIdPresent) {
    if (changes.assigneeId === null || changes.assigneeId === undefined) {
      out.assigneeId = null;
    } else {
      const id = parseUuid(changes.assigneeId);
      if (!id) return { ok: false, response: invalidField(work.ctx.requestId, `${prefix}/assigneeId`) };
      out.assigneeId = id;
    }
  }
  if (changes.teamIdPresent) {
    if (changes.teamId === null || changes.teamId === undefined) {
      out.teamId = null;
    } else {
      const id = parseUuid(changes.teamId);
      if (!id) return { ok: false, response: invalidField(work.ctx.requestId, `${prefix}/teamId`) };
      const teamError = requireTeamExists(work, id);
      if (teamError) return { ok: false, response: teamError };
      out.teamId = id;
    }
  }
  if (changes.startOnPresent) {
    if (changes.startOn === null || changes.startOn === undefined) out.startOn = null;
    else {
      const checked = validateDateValue(changes.startOn, `${prefix}/startOn`);
      if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
      out.startOn = checked.value;
    }
  }
  if (changes.dueOnPresent) {
    if (changes.dueOn === null || changes.dueOn === undefined) out.dueOn = null;
    else {
      const checked = validateDateValue(changes.dueOn, `${prefix}/dueOn`);
      if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
      out.dueOn = checked.value;
    }
  }
  if (changes.publishOnPresent) {
    if (changes.publishOn === null || changes.publishOn === undefined) out.publishOn = null;
    else {
      const checked = validateDateValue(changes.publishOn, `${prefix}/publishOn`);
      if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
      out.publishOn = checked.value;
    }
  }
  if (changes.publishedAtPresent) {
    if (changes.publishedAt === null || changes.publishedAt === undefined) out.publishedAt = null;
    else {
      const checked = validateTimestampValue(changes.publishedAt, `${prefix}/publishedAt`);
      if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
      out.publishedAt = checked.value;
    }
  }
  if (changes.labels !== undefined) {
    const checked = validateLabelsValue(changes.labels, `${prefix}/labels`);
    if (!checked.ok) return { ok: false, response: invalidFieldResponse(work, checked.error.field) };
    out.labels = checked.value;
  }
  if (changes.fieldValues !== undefined) out.fieldValues = { ...changes.fieldValues };
  if (changes.isArchived !== undefined) out.isArchived = changes.isArchived;
  return { ok: true, value: out };
}

function invalidFieldResponse(work: WorkScope, field: string): Response {
  return invalidField(work.ctx.requestId, field);
}

export interface NextItemState {
  title: string;
  description: string;
  acceptance: string;
  priority: string;
  assigneeId: string | null;
  teamId: string | null;
  startOn: string | null;
  dueOn: string | null;
  publishOn: string | null;
  publishedAt: string | null;
  labels: string[];
  fieldValues: Record<string, unknown>;
  isArchived: boolean;
  version: number;
  event: 'updated' | 'archived' | 'restored';
}

export type NextResult =
  | { ok: true; next: NextItemState }
  | { ok: false; response: Response };

export function computeNext(
  work: WorkScope,
  row: WorkItem,
  changes: ValidatedChanges,
  expectedVersion: number,
  prefix: string,
): NextResult {
  if (row.version !== expectedVersion) {
    return { ok: false, response: conflictResponse(work) };
  }
  if (row.isArchived && changes.isArchived !== false) {
    return { ok: false, response: conflictResponse(work) };
  }
  if (changes.assigneeIdPresent && changes.assigneeId !== null && changes.assigneeId !== undefined) {
    const assigneeError = validateAssignee(work, changes.assigneeId, row.projectId ?? null, `${prefix}/assigneeId`);
    if (assigneeError) return { ok: false, response: assigneeError };
  }
  const nextStart = changes.startOnPresent ? changes.startOn ?? null : row.startOn ?? null;
  const nextDue = changes.dueOnPresent ? changes.dueOn ?? null : row.dueOn ?? null;
  const dateError = validateDateRange(nextStart, nextDue, `${prefix}/dueOn`);
  if (dateError) {
    return { ok: false, response: invalidFieldResponse(work, dateError.field) };
  }
  const nextArchived = changes.isArchived ?? row.isArchived;
  let event: NextItemState['event'] = 'updated';
  if (!row.isArchived && nextArchived) event = 'archived';
  else if (row.isArchived && !nextArchived) event = 'restored';
  return {
    ok: true,
    next: {
      title: changes.title ?? row.title,
      description: changes.description ?? row.description,
      acceptance: changes.acceptance ?? row.acceptance,
      priority: changes.priority ?? row.priority,
      assigneeId: changes.assigneeIdPresent ? changes.assigneeId ?? null : row.assigneeId ?? null,
      teamId: changes.teamIdPresent ? changes.teamId ?? null : row.teamId ?? null,
      startOn: nextStart,
      dueOn: nextDue,
      publishOn: changes.publishOnPresent ? changes.publishOn ?? null : row.publishOn ?? null,
      publishedAt: changes.publishedAtPresent ? changes.publishedAt ?? null : row.publishedAt ?? null,
      labels: changes.labels ?? [...row.labels],
      fieldValues: changes.fieldValues ?? { ...row.fieldValues },
      isArchived: nextArchived,
      version: expectedVersion + 1,
      event,
    },
  };
}

function conflictResponse(work: WorkScope): Response {
  return conflict(work.ctx.requestId);
}

export function applyNext(work: WorkScope, row: WorkItem, next: NextItemState, now: string): void {
  const wasArchived = row.isArchived;
  row.title = next.title;
  row.description = next.description;
  row.acceptance = next.acceptance;
  row.priority = next.priority;
  row.assigneeId = next.assigneeId;
  row.teamId = next.teamId;
  if (next.teamId !== null) work.state.teamDetachedItems.delete(row.id);
  row.startOn = next.startOn;
  row.dueOn = next.dueOn;
  row.publishOn = next.publishOn;
  row.publishedAt = next.publishedAt;
  row.labels = next.labels;
  row.fieldValues = next.fieldValues;
  row.isArchived = next.isArchived;
  row.version = next.version;
  row.updatedAt = now;
  if (wasArchived !== next.isArchived && row.parentId) {
    recomputeEpicCategory(work.state, row.parentId, now);
  }
  appendHistory(
    work.extras,
    row.id,
    { actorId: work.caller.userId, event: next.event, version: next.version, reason: null, commentId: null },
    now,
  );
}
