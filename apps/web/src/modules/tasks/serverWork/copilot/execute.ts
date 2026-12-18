import { isApiError } from '../../../../api/errors';
import type {
  MoveWorkItem,
  NewWorkItem,
  PatchWorkItem,
  TransitionWorkItem,
  WorkItemDetail,
  WorkItemSummary,
} from '../../../../api/clients/work/items';
import { randomUuid } from '../../../../lib/randomUuid';
import { collectWorkPages } from '../pages';
import type { CopilotClients } from './data';
import {
  assignPermissionError,
  completePermissionError,
  movePermissionError,
} from './preview';
import type {
  CopilotActor,
  CopilotPreview,
  CopilotPreviewResult,
  CopilotPreviewStatus,
} from './types';

export type WorkErrorKind = 'denied' | 'conflict' | 'invalid' | 'session' | 'transient';

export function classifyWorkError(error: unknown): WorkErrorKind {
  if (!isApiError(error)) return 'transient';
  if (
    error.code === 'permission_denied' ||
    error.code === 'not_found' ||
    error.status === 403 ||
    error.status === 404
  ) {
    return 'denied';
  }
  if (error.code === 'conflict' || error.status === 409) return 'conflict';
  if (error.code === 'unauthenticated' || error.status === 401) return 'session';
  if (error.status === 400 || error.status === 422 || error.code === 'invalid_request') {
    return 'invalid';
  }
  return 'transient';
}

export interface IdempotencyKeyStore {
  keyFor(previewId: string, body: unknown): string;
  reset(previewId: string): void;
  clear(): void;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] === undefined) continue;
      sorted[key] = canonicalize(record[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalBody(body: unknown): string {
  return JSON.stringify(canonicalize(body));
}

/** Keeps one key per preview and canonical body, so a retry after a transient error replays it. */
export function createIdempotencyKeyStore(): IdempotencyKeyStore {
  const entries = new Map<string, { body: string; key: string }>();
  return {
    keyFor(previewId: string, body: unknown): string {
      const json = canonicalBody(body);
      const current = entries.get(previewId);
      if (current?.body === json) return current.key;
      const key = randomUuid();
      entries.set(previewId, { body: json, key });
      return key;
    },
    reset(previewId: string): void {
      entries.delete(previewId);
    },
    clear(): void {
      entries.clear();
    },
  };
}

export interface ConfirmOutcome {
  ok: boolean;
  status?: CopilotPreviewStatus;
  error?: string;
  invalidate?: boolean;
  result?: CopilotPreviewResult;
  detail?: WorkItemDetail;
}

function stale(error: string, invalidate = true): ConfirmOutcome {
  return { ok: false, status: 'stale', error, invalidate };
}

function refused(error: string, invalidate = true): ConfirmOutcome {
  return { ok: false, status: 'refused', error, invalidate };
}

function retryable(error: string): ConfirmOutcome {
  return { ok: false, status: 'open', error, invalidate: false };
}

function permissionText(reason: string): string {
  return `${reason} Nothing was written.`;
}

async function fetchDetail(
  clients: CopilotClients,
  itemId: string,
): Promise<{ detail?: WorkItemDetail; failure?: ConfirmOutcome }> {
  try {
    return { detail: await clients.items.getWorkItem(itemId) };
  } catch (error) {
    const kind = classifyWorkError(error);
    if (kind === 'denied') {
      return { failure: refused('That work item is no longer available. Nothing was written.') };
    }
    if (kind === 'session') {
      return { failure: stale('Your session ended. Sign in again. Nothing was written.') };
    }
    return { failure: retryable("Couldn't load that work item. Nothing was written. Try again.") };
  }
}

async function fetchDestination(
  clients: CopilotClients,
  projectId: string,
  expectedVersion: number | null,
): Promise<{ failure?: ConfirmOutcome }> {
  let project;
  try {
    project = await clients.contexts.getProject(projectId);
  } catch (error) {
    const kind = classifyWorkError(error);
    if (kind === 'session') {
      return { failure: stale('Your session ended. Sign in again. Nothing was written.') };
    }
    if (kind === 'denied' || kind === 'conflict') {
      return { failure: stale('The destination project is no longer available. Nothing was written.') };
    }
    return {
      failure: retryable("Couldn't recheck the destination project. Nothing was written. Try again."),
    };
  }
  if (project.state === 'archived') {
    return { failure: stale('The destination project is archived. Nothing was written.') };
  }
  if (expectedVersion !== null && project.version !== expectedVersion) {
    return {
      failure: stale('The destination project changed since the preview. Nothing was written.'),
    };
  }
  return {};
}

function writeFailure(error: unknown, previewId: string, keys: IdempotencyKeyStore): ConfirmOutcome {
  const kind = classifyWorkError(error);
  if (kind === 'denied') {
    keys.reset(previewId);
    return refused("You don't have access to make that change. Nothing was written.");
  }
  if (kind === 'conflict') {
    keys.reset(previewId);
    return stale('This work changed or conflicts with another update. Nothing was written.');
  }
  if (kind === 'session') {
    keys.reset(previewId);
    return stale('Your session ended. Sign in again. Nothing was written.');
  }
  if (kind === 'invalid') {
    return retryable('Check the draft fields and try again. Nothing was written.');
  }
  return retryable("Couldn't confirm the change. Nothing was written. Try again.");
}

async function patchWorkItemWithKey(
  clients: CopilotClients,
  itemId: string,
  body: PatchWorkItem,
  key: string,
): Promise<WorkItemDetail> {
  // The typed client's PATCH helper has no options bag, so keep the same route/body shape and
  // attach the preview's stable Idempotency-Key explicitly.
  return clients.transport.request<WorkItemDetail>({
    method: 'PATCH',
    path: `/v1/work-items/${encodeURIComponent(itemId)}`,
    headers: { 'Idempotency-Key': key },
    body,
  });
}

export interface ConfirmInput {
  actor: CopilotActor;
  orgId: string;
  scopeKey: string;
  clients: CopilotClients;
  keys: IdempotencyKeyStore;
  now?: number;
}

export async function confirmCopilotPreview(
  preview: CopilotPreview,
  input: ConfirmInput,
): Promise<ConfirmOutcome> {
  const now = input.now ?? Date.now();
  if (
    preview.actorId !== input.actor.id ||
    preview.orgId !== input.orgId ||
    preview.scopeKey !== input.scopeKey
  ) {
    return stale('This draft belongs to another session. Ask again.', false);
  }
  if (now > preview.expiresAt) {
    return stale('This draft expired. Ask again to review a new one.', false);
  }
  if (preview.status !== 'open') {
    return retryable('This draft is no longer open.');
  }
  if (preview.validationError) {
    return retryable(preview.validationError);
  }

  if (preview.actionId === 'work.createTask') {
    const title = preview.draft.title.trim();
    if (!title || title.length > 160) {
      return retryable('Use a title of 1 to 160 characters.');
    }
    if (preview.draft.projectId) {
      const checked = await fetchDestination(
        input.clients,
        preview.draft.projectId,
        preview.destination.projectVersion,
      );
      if (checked.failure) return checked.failure;
    }
    const body: NewWorkItem = {
      title,
      typeKey: 'task',
      projectId: preview.draft.projectId ?? null,
      parentId: null,
      teamId: null,
      assigneeId: preview.draft.assigneeId,
      priority: preview.draft.priority,
      startOn: null,
      dueOn: preview.draft.dueOn?.trim() || null,
      publishOn: null,
      description: '',
      acceptance: '',
      labels: [],
      checklist: [],
      productIds: [],
      featureIds: [],
      fieldValues: {},
    };
    const key = input.keys.keyFor(preview.previewId, body);
    try {
      const created = await input.clients.items.createWorkItem(body, {
        idempotencyKey: key,
      });
      input.keys.reset(preview.previewId);
      return {
        ok: true,
        result: {
          itemId: created.id,
          key: created.key,
          title: created.title,
          summary: `Created ${created.key} · ${created.title}`,
        },
        detail: created,
      };
    } catch (error) {
      return writeFailure(error, preview.previewId, input.keys);
    }
  }

  const detailResult = await fetchDetail(input.clients, preview.target.itemId);
  if (detailResult.failure) return detailResult.failure;
  const detail = detailResult.detail!;
  if (detail.version !== preview.target.version) {
    return stale('This work changed since the preview. Nothing was written. Review it again.');
  }

  if (preview.actionId === 'work.assignTask') {
    const denied = assignPermissionError(detail, input.actor);
    if (denied) return refused(permissionText(denied));
    if (preview.draft.assigneeId === detail.assigneeId) {
      return stale('That work item is already assigned to that person. Nothing was written.');
    }
    const body: PatchWorkItem = {
      expectedVersion: detail.version,
      changes: { assigneeId: preview.draft.assigneeId },
    };
    const key = input.keys.keyFor(preview.previewId, body);
    try {
      const updated = await patchWorkItemWithKey(
        input.clients,
        detail.id,
        body,
        key,
      );
      input.keys.reset(preview.previewId);
      return {
        ok: true,
        result: {
          itemId: updated.id,
          key: updated.key,
          title: updated.title,
          summary: `Assigned ${updated.key} · ${updated.title}`,
        },
        detail: updated,
      };
    } catch (error) {
      return writeFailure(error, preview.previewId, input.keys);
    }
  }

  if (preview.actionId === 'work.moveTask') {
    const denied = movePermissionError(detail, input.actor);
    if (denied) return refused(permissionText(denied));
    if (
      (detail.projectId ?? null) === preview.draft.projectId &&
      (detail.teamId ?? null) === preview.draft.teamId
    ) {
      return stale('That work item is already in that destination. Nothing was written.');
    }
    if (preview.draft.projectId) {
      const checked = await fetchDestination(
        input.clients,
        preview.draft.projectId,
        preview.destination.projectVersion,
      );
      if (checked.failure) return checked.failure;
    }
    const body: MoveWorkItem = {
      expectedVersion: detail.version,
      projectId: preview.draft.projectId ?? null,
      teamId: preview.draft.teamId ?? null,
    };
    const key = input.keys.keyFor(preview.previewId, body);
    try {
      const updated = await input.clients.items.moveWorkItem(detail.id, body, {
        idempotencyKey: key,
      });
      input.keys.reset(preview.previewId);
      return {
        ok: true,
        result: {
          itemId: updated.id,
          key: updated.key,
          title: updated.title,
          summary: `Moved ${updated.key} to ${preview.destination.projectName}`,
        },
        detail: updated,
      };
    } catch (error) {
      return writeFailure(error, preview.previewId, input.keys);
    }
  }

  if (preview.actionId === 'work.completeTask') {
    const denied = completePermissionError(detail);
    if (denied) return refused(permissionText(denied));
    const body: TransitionWorkItem = {
      expectedVersion: detail.version,
      category: 'done',
      reason: null,
    };
    const key = input.keys.keyFor(preview.previewId, body);
    try {
      const updated = await input.clients.items.transitionWorkItem(detail.id, body, {
        idempotencyKey: key,
      });
      input.keys.reset(preview.previewId);
      return {
        ok: true,
        result: {
          itemId: updated.id,
          key: updated.key,
          title: updated.title,
          summary: `Completed ${updated.key} · ${updated.title}`,
        },
        detail: updated,
      };
    } catch (error) {
      return writeFailure(error, preview.previewId, input.keys);
    }
  }

  return refused('This action is not available through Work Copilot.');
}

export interface BlockersResult {
  ok: boolean;
  text?: string;
  error?: string;
  invalidate?: boolean;
}

function blockerReadFailure(error: unknown): BlockersResult {
  const kind = classifyWorkError(error);
  if (kind === 'session') {
    return { ok: false, error: 'Your session ended. Sign in again.', invalidate: true };
  }
  if (kind === 'denied') {
    return { ok: false, error: "You don't have access to blocked work.", invalidate: true };
  }
  return { ok: false, error: "Couldn't load blocked work. Try again.", invalidate: false };
}

export async function explainBlockers(input: {
  items: CopilotClients['items'];
  projectId?: string;
  productId?: string;
  projectName?: string;
  productName?: string;
  cachedItems?: readonly WorkItemSummary[];
}): Promise<BlockersResult> {
  let rows: WorkItemSummary[];
  try {
    rows = await collectWorkPages(
      (cursor) =>
        input.items.listWorkItems({
          isBlocked: true,
          archive: 'exclude',
          limit: 50,
          projectId: input.projectId,
          productId: input.productId,
          cursor,
        }),
      undefined,
    );
  } catch (error) {
    return blockerReadFailure(error);
  }
  const scopeLabel = input.projectName
    ? input.projectName
    : input.productName
      ? input.productName
      : input.projectId || input.productId
        ? 'this view'
        : 'the items you can read';
  if (rows.length === 0) {
    return {
      ok: true,
      text: `No blocked work in ${scopeLabel} that you can read.`,
    };
  }

  const cache = new Map<string, string>();
  for (const row of input.cachedItems ?? []) {
    cache.set(row.id, `${row.key} ${row.title}`);
  }
  const lines: string[] = [];
  for (const row of rows.slice(0, 5)) {
    let detail: WorkItemDetail;
    try {
      detail = await input.items.getWorkItem(row.id);
    } catch (error) {
      const kind = classifyWorkError(error);
      if (kind === 'denied') {
        lines.push(`• ${row.key} ${row.title} — details unavailable`);
        continue;
      }
      if (kind === 'session') {
        return { ok: false, error: 'Your session ended. Sign in again.', invalidate: true };
      }
      return { ok: false, error: "Couldn't load blocker details. Try again.", invalidate: false };
    }
    const blockerLabels: string[] = [];
    for (const blockerId of detail.blockedByIds.slice(0, 5)) {
      const known = cache.get(blockerId);
      if (known) {
        blockerLabels.push(known);
        continue;
      }
      try {
        const blocker = await input.items.getWorkItem(blockerId);
        const label = `${blocker.key} ${blocker.title}`;
        cache.set(blockerId, label);
        blockerLabels.push(label);
      } catch (error) {
        const kind = classifyWorkError(error);
        if (kind === 'session') {
          return { ok: false, error: 'Your session ended. Sign in again.', invalidate: true };
        }
        if (kind === 'denied') {
          blockerLabels.push('Restricted dependency');
        } else {
          blockerLabels.push('Dependency details unavailable');
        }
      }
    }
    if (detail.hasRestrictedBlockers && !blockerLabels.includes('Restricted dependency')) {
      blockerLabels.push('Restricted dependency');
    }
    if (blockerLabels.length === 0) {
      blockerLabels.push('Blocked by an unfinished prerequisite');
    }
    lines.push(`• ${detail.key} ${detail.title} — ${blockerLabels.join(', ')}`);
  }
  if (rows.length > 5) {
    lines.push(`…and ${rows.length - 5} more.`);
  }
  return {
    ok: true,
    text: `${scopeLabel === 'the items you can read' ? '' : `${scopeLabel}: `}${rows.length} blocked visible item${rows.length === 1 ? '' : 's'}:\n${lines.join('\n')}`,
  };
}
