import { canViewProject } from '../../lib/permissions';
import { addDaysIso, WORKSPACE_TODAY_ISO } from '../../lib/taskDates';
import { createUniqueId, nowTimeStr } from '../../store/helpers';
import type { ApprovalRequest } from '../../types/achilles';
import { findTaskForRequest, fulfillmentTarget } from './requestsModel';
import type {
  RequestHistoryEntry,
  RequestHistoryKind,
  RequestOperationResult,
  RequestRecord,
  RequestService,
  RequestsHost,
  RequestStoreApi,
} from './requestsTypes';

export function fail(error: string): RequestOperationResult {
  return { ok: false, error };
}

export function entry(
  actorId: string,
  kind: RequestHistoryKind,
  summary: string,
  version: number
): RequestHistoryEntry {
  return { id: createUniqueId('reqh'), at: nowTimeStr(), actorId, kind, summary, version };
}

export function readReceipt(store: RequestStoreApi, key: string): RequestOperationResult | null {
  const receipt = store.snapshot().receipts[key];
  if (!receipt) return null;
  return {
    ok: receipt.ok,
    requestId: receipt.requestId,
    resultItemId: receipt.resultItemId,
    error: receipt.error,
    replayed: true,
  };
}

export function remember(store: RequestStoreApi, key: string, result: RequestOperationResult): void {
  const receipts = store.snapshot().receipts;
  store.patch({
    receipts: {
      ...receipts,
      [key]: {
        ok: result.ok,
        requestId: result.requestId,
        resultItemId: result.resultItemId,
        error: result.error,
      },
    },
  });
}

export function getRecord(store: RequestStoreApi, id: string): RequestRecord | undefined {
  return store
    .snapshot()
    .records.find((r) => r.id === id || r.approvalId === id);
}

export function saveRecord(store: RequestStoreApi, record: RequestRecord): RequestRecord {
  const rows = store.snapshot().records;
  const index = rows.findIndex(
    (r) => r.id === record.id || (record.approvalId && r.approvalId === record.approvalId)
  );
  const next = index >= 0 ? rows.map((r, i) => (i === index ? record : r)) : [record, ...rows];
  store.patch({ records: next });
  return record;
}

export function guardWrite(host: RequestsHost): RequestOperationResult | null {
  if (host.canWrite) return null;
  return fail(
    host.guest
      ? 'External guest accounts cannot submit or decide requests.'
      : 'Requests are read-only in this workspace.'
  );
}

export function baseFormalRecord(
  approval: ApprovalRequest,
  service: RequestService
): RequestRecord {
  return {
    id: approval.id,
    code: approval.code,
    service,
    title: approval.title,
    summary: approval.summary,
    amount: approval.amount,
    reporterId: approval.requesterId,
    submittedAt: approval.submittedAt,
    projectId: null,
    teamId: null,
    approvalId: approval.id,
    formVersion: 1,
    version: 1,
    decision: 'pending',
    reviewRequest: null,
    history: [],
  };
}

export function withHistory(
  record: RequestRecord,
  actorId: string,
  kind: RequestHistoryKind,
  summary: string
): RequestRecord {
  return {
    ...record,
    history: [...record.history, entry(actorId, kind, summary, record.version)],
  };
}

export function validateDestinationProject(
  host: RequestsHost,
  projectId: string | null | undefined
): string | null {
  if (!projectId) return null;
  const project = host.projects.find((p) => p.id === projectId);
  if (
    !project ||
    project.status === 'archived' ||
    !canViewProject(host.actor, project, host.teams)
  ) {
    return 'Choose an active project you can access.';
  }
  return null;
}

export function reporterName(host: RequestsHost, id: string): string {
  return host.users.find((u) => u.id === id)?.name ?? 'Requester';
}

export function ensureFulfillment(
  host: RequestsHost,
  approval: ApprovalRequest,
  service: RequestService,
  inputRecord: RequestRecord | undefined,
  receiptKey: string
): { ok: boolean; taskId?: string; error?: string } {
  const store = host.store;
  const replay = readReceipt(store, receiptKey);
  if (replay?.ok) return { ok: true, taskId: replay.resultItemId };

  let record = inputRecord ?? getRecord(store, approval.id) ?? baseFormalRecord(approval, service);
  const existingTask =
    findTaskForRequest(host.tasks, approval.id) ??
    (record.fulfillment?.taskId
      ? host.tasks.find((t) => t.id === record.fulfillment?.taskId)
      : undefined);
  if (existingTask) {
    const done = existingTask.completed || existingTask.status === 'done';
    saveRecord(store, {
      ...record,
      decision: 'pending',
      fulfillment: {
        status: done ? 'resolved' : 'in_progress',
        taskId: existingTask.id,
        attempts: record.fulfillment?.attempts ?? 1,
      },
    });
    const result: RequestOperationResult = {
      ok: true,
      requestId: approval.id,
      resultItemId: existingTask.id,
    };
    remember(store, receiptKey, result);
    return { ok: true, taskId: existingTask.id };
  }

  const attempts = (record.fulfillment?.attempts ?? 0) + 1;
  const destinationLabel = service === 'purchase' ? 'Operations' : 'IT';
  const projectError = validateDestinationProject(host, record.projectId);
  if (projectError) {
    const error = 'The destination project is unavailable. Choose another destination before retrying.';
    saveRecord(store, {
      ...record,
      decision: 'pending',
      fulfillment: { status: 'pending', attempts, error },
      history: [
        ...record.history,
        entry(host.actorId, 'fulfillment_failed', `${destinationLabel} task not created: ${error}`, record.version),
      ],
    });
    return { ok: false, error };
  }

  let next: RequestRecord = {
    ...record,
    decision: 'pending',
    fulfillment: { status: 'pending', attempts },
  };
  saveRecord(store, next);

  const target = fulfillmentTarget(host.users, host.teams);
  const title = record.title || approval.title;
  const taskId = host.addTask({
    teamId: record.teamId ?? undefined,
    title,
    projectId: record.projectId ?? undefined,
    assigneeId: target.assignee?.id ?? host.actorId,
    reporterId: approval.requesterId,
    priority: 'medium',
    status: 'in_progress',
    startDate: WORKSPACE_TODAY_ISO,
    dueDate: addDaysIso(WORKSPACE_TODAY_ISO, 3),
    issueType: 'task',
    labels: ['fulfillment', approval.code],
    sourceType: 'personal',
    sourceLabel: 'Requests',
    sourceModule: 'approvals',
    sourceEntityId: approval.id,
    notes: `Fulfillment for ${approval.code} · ${title}. Requested by ${reporterName(
      host,
      approval.requesterId
    )}.`,
  });
  if (!taskId) {
    const error = 'Work could not be created yet. Retry fulfillment with the same request.';
    next = {
      ...next,
      fulfillment: { status: 'pending', attempts, error },
      history: [
        ...next.history,
        entry(host.actorId, 'fulfillment_failed', `${destinationLabel} task not created. Retry with the same request.`, record.version),
      ],
    };
    saveRecord(store, next);
    return { ok: false, error };
  }
  next = {
    ...next,
    fulfillment: { status: 'in_progress', taskId, attempts },
    history: [
      ...next.history,
      entry(host.actorId, 'fulfillment_started', `Opened one ${destinationLabel} fulfillment task.`, record.version),
    ],
  };
  saveRecord(store, next);
  const result: RequestOperationResult = {
    ok: true,
    requestId: approval.id,
    resultItemId: taskId,
  };
  remember(store, receiptKey, result);
  return { ok: true, taskId };
}
