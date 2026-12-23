import { canDecideApproval, canViewApproval } from '../../lib/permissions';
import { nowTimeStr } from '../../store/helpers';
import {
  canMutateTaskForUser,
  findTaskForRequest,
  fulfillmentRequiredFor,
  serviceFromApproval,
} from './requestsModel';
import {
  baseFormalRecord,
  ensureFulfillment,
  entry,
  fail,
  getRecord,
  guardWrite,
  readReceipt,
  remember,
  reporterName,
  saveRecord,
  withHistory,
} from './requestsOperationSupport';
import type {
  RequestOperationResult,
  RequestRecord,
  RequestsHost,
  RequestsOperations,
} from './requestsTypes';

export function createApprovalOperations(host: RequestsHost) {
  const store = host.store;

  const decideApproval: RequestsOperations['decideApproval'] = (
    requestId,
    decision,
    opts = {}
  ) => {
    const denied = guardWrite(host);
    if (denied) return denied;
    const approval = host.approvals.find((a) => a.id === requestId);
    if (!approval) return fail('This request is no longer available.');
    const record = getRecord(store, requestId);
    const stepIndex = approval.chain.findIndex((s) => s.state === 'current');
    const receiptKey = opts.receiptKey ?? `${requestId}:decision:${stepIndex}:${decision}`;
    const replay = readReceipt(store, receiptKey);
    if (replay) return replay;

    if (approval.requesterId === host.actorId) {
      return fail('You can’t approve or reject your own request.');
    }
    if (!canViewApproval(host.actor, approval) || !canDecideApproval(host.actor, approval)) {
      return fail('Only the current approver can decide this request.');
    }
    if (approval.status !== 'pending' || stepIndex < 0) {
      return fail('This request is no longer waiting for a decision.');
    }
    if (record?.reviewRequest) {
      return fail('This request needs a revision before a decision can be made.');
    }

    const reason = opts.reason?.trim() || undefined;
    host.decideApproval(
      approval.id,
      decision === 'approve' ? 'approved' : 'rejected',
      reason
    );

    const service = record?.service ?? serviceFromApproval(approval);
    let next = record ?? baseFormalRecord(approval, service);
    const nextWaitingIdx =
      decision === 'approve'
        ? approval.chain.findIndex((s, idx) => s.state === 'waiting' && idx > stepIndex)
        : -1;
    const nextApprover =
      nextWaitingIdx >= 0
        ? host.users.find((u) => u.id === approval.chain[nextWaitingIdx].approverId)
        : undefined;
    const finalApprove = decision === 'approve' && nextWaitingIdx === -1;
    let summary = decision === 'approve' ? 'Approved' : reason ? `Rejected: ${reason}` : 'Rejected';
    if (decision === 'approve' && nextApprover) {
      summary = `Step approved · Routed to ${nextApprover.name}`;
    }
    next = {
      ...withHistory(
        next,
        host.actorId,
        decision === 'approve' ? 'approved' : 'rejected',
        summary
      ),
      decision: 'pending',
      reviewRequest: null,
      reason: decision === 'reject' ? reason : undefined,
    };
    const saved = saveRecord(store, next);

    let resultItemId: string | undefined;
    if (finalApprove && fulfillmentRequiredFor(service, approval)) {
      const fulfilled = ensureFulfillment(
        host,
        approval,
        service,
        saved,
        `fulfill:${approval.id}`
      );
      resultItemId = fulfilled.taskId;
    }
    const result: RequestOperationResult = { ok: true, requestId, resultItemId };
    remember(store, receiptKey, result);
    return result;
  };

  const requestChanges: RequestsOperations['requestChanges'] = (
    requestId,
    reasonRaw,
    receiptKey
  ) => {
    const denied = guardWrite(host);
    if (denied) return denied;
    const approval = host.approvals.find((a) => a.id === requestId);
    if (!approval) return fail('This request is no longer available.');
    const record = getRecord(store, requestId);
    const key = receiptKey ?? `${requestId}:changes:v${record?.version ?? 1}`;
    const replay = readReceipt(store, key);
    if (replay) return replay;
    if (approval.requesterId === host.actorId) {
      return fail('You can’t request changes on your own request.');
    }
    if (approval.status !== 'pending' || !canDecideApproval(host.actor, approval)) {
      return fail('Only the current approver can request changes.');
    }
    if (record?.reviewRequest) {
      return fail('This request already has a pending revision request.');
    }
    const reason = reasonRaw.trim();
    if (!reason) return fail('Add a reason for the change request.');

    const service = record?.service ?? serviceFromApproval(approval);
    let next = record ?? baseFormalRecord(approval, service);
    const version = next.version;
    next = {
      ...withHistory(next, host.actorId, 'changes_requested', `Changes requested: ${reason}`),
      reviewRequest: {
        kind: 'changes',
        reason,
        actorId: host.actorId,
        at: nowTimeStr(),
        version,
      },
      reason,
    };
    saveRecord(store, next);
    if (approval.requesterId !== host.actorId) {
      host.notify({
        recipientId: approval.requesterId,
        kind: 'approval',
        actorId: host.actorId,
        target: { type: 'approval', id: approval.id, parentId: null },
        preview: `${approval.code} · Changes requested: ${next.title} — ${reason}`,
      });
    }
    const result: RequestOperationResult = { ok: true, requestId };
    remember(store, key, result);
    host.showToast(
      'Changes requested',
      `${approval.code} returned to ${reporterName(host, approval.requesterId)}.`,
      'info'
    );
    return result;
  };

  const reviseRequest: RequestsOperations['reviseRequest'] = (
    requestId,
    patch,
    noteRaw,
    receiptKey
  ) => {
    const denied = guardWrite(host);
    if (denied) return denied;
    const approval = host.approvals.find((a) => a.id === requestId);
    const record = getRecord(store, requestId);
    if (!record || !record.reviewRequest) {
      return fail('This request is not waiting for a revision.');
    }
    if (record.reporterId !== host.actorId) {
      return fail('Only the reporter can revise and resubmit this request.');
    }
    if (approval && approval.status !== 'pending') {
      return fail('This request is no longer waiting for a revision.');
    }
    const key = receiptKey ?? `${requestId}:revise:v${record.version}`;
    const replay = readReceipt(store, key);
    if (replay) return replay;

    const title = (patch.title ?? record.title).trim();
    const summary = (patch.summary ?? record.summary).trim();
    const amount =
      patch.amount !== undefined ? patch.amount.trim() || undefined : record.amount;
    const note = noteRaw.trim();
    if (!title) return fail('Enter a title for the request.');
    if (title.length > 160) return fail('Use a title of 1 to 160 characters.');
    if (!summary) return fail('Add context for the reviewer.');
    if (!note) return fail('Add a revision note for the reviewer.');

    const newVersion = record.version + 1;
    const next: RequestRecord = {
      ...record,
      title,
      summary,
      amount,
      version: newVersion,
      decision: 'pending',
      reviewRequest: null,
      reason: undefined,
      history: [
        ...record.history,
        entry(host.actorId, 'revised', `Revised v${newVersion}: ${note}`, newVersion),
      ],
    };
    saveRecord(store, next);
    if (approval) {
      const current = approval.chain.find((s) => s.state === 'current');
      if (current && current.approverId !== host.actorId) {
        host.notify({
          recipientId: current.approverId,
          kind: 'approval',
          actorId: host.actorId,
          target: { type: 'approval', id: approval.id, parentId: null },
          preview: `${approval.code} · Revision submitted (v${newVersion}): ${title}`,
        });
      }
    }
    const result: RequestOperationResult = { ok: true, requestId };
    remember(store, key, result);
    host.showToast(
      'Revision submitted',
      `${next.code} v${newVersion} is back with the reviewer.`,
      'success'
    );
    return result;
  };


  const retryFulfillment: RequestsOperations['retryFulfillment'] = (
    requestId,
    receiptKey
  ) => {
    const denied = guardWrite(host);
    if (denied) return denied;
    const approval = host.approvals.find((a) => a.id === requestId);
    if (!approval) return fail('This request is no longer available.');
    if (approval.status !== 'approved') {
      return fail('Fulfillment can start only after approval.');
    }
    if (!canViewApproval(host.actor, approval)) {
      return fail('You do not have access to this request.');
    }
    const service = getRecord(store, requestId)?.service ?? serviceFromApproval(approval);
    if (!fulfillmentRequiredFor(service, approval)) {
      return fail('This request has no fulfillment step.');
    }
    const key = receiptKey ?? `fulfill:${approval.id}`;
    const fulfilled = ensureFulfillment(
      host,
      approval,
      service,
      getRecord(store, requestId) ?? baseFormalRecord(approval, service),
      key
    );
    if (!fulfilled.ok) return fail(fulfilled.error ?? 'Fulfillment could not start yet.');
    host.showToast(
      'Fulfillment ready',
      `${approval.code} has one fulfillment task in Work.`,
      'success'
    );
    return { ok: true, requestId, resultItemId: fulfilled.taskId };
  };

  const confirmFulfillment: RequestsOperations['confirmFulfillment'] = (requestId) => {
    const denied = guardWrite(host);
    if (denied) return denied;
    const approval = host.approvals.find((a) => a.id === requestId);
    if (!approval) return fail('This request is no longer available.');
    const record = getRecord(store, requestId);
    const task =
      findTaskForRequest(host.tasks, requestId) ??
      (record?.resultItemId
        ? host.tasks.find((t) => t.id === record.resultItemId)
        : undefined) ??
      (record?.fulfillment?.taskId
        ? host.tasks.find((t) => t.id === record.fulfillment?.taskId)
        : undefined);
    if (!task) return fail('No fulfillment task exists yet.');
    if (!canMutateTaskForUser(host.actor, task, host.projects, host.teams)) {
      return fail('You don’t have permission to confirm this fulfillment task.');
    }
    if (!task.completed && task.status !== 'done') {
      const updated = host.updateTask(task.id, { status: 'done' });
      if (!updated) return fail('The fulfillment task could not be completed.');
    }
    const service = record?.service ?? serviceFromApproval(approval);
    let next = record ?? baseFormalRecord(approval, service);
    next = {
      ...withHistory(
        next,
        host.actorId,
        'fulfillment_confirmed',
        `Fulfillment confirmed by ${host.actor.name}.`
      ),
      decision: 'pending',
      fulfillment: {
        status: 'resolved',
        taskId: task.id,
        attempts: next.fulfillment?.attempts ?? 1,
      },
    };
    saveRecord(store, next);
    host.showToast(
      `Fulfilled ${approval.code}`,
      'The request is now Resolved.',
      'success'
    );
    return { ok: true, requestId, resultItemId: task.id };
  };

  return { decideApproval, requestChanges, reviseRequest, retryFulfillment, confirmFulfillment };
}
