import { createUniqueId } from '../../store/helpers';
import { approvalCategoryForService } from './requestsModel';
import {
  entry,
  fail,
  guardWrite,
  readReceipt,
  remember,
  saveRecord,
  validateDestinationProject,
} from './requestsOperationSupport';
import type {
  RequestOperationResult,
  RequestRecord,
  RequestsHost,
  RequestsOperations,
} from './requestsTypes';

export function createSubmitServiceOperation(host: RequestsHost) {
  const store = host.store;

  const submitService: RequestsOperations['submitService'] = (input) => {
    const denied = guardWrite(host);
    if (denied) return denied;

    const receiptKey = input.clientRequestId ? `submit:${input.clientRequestId}` : '';
    if (receiptKey) {
      const replay = readReceipt(store, receiptKey);
      if (replay) return replay;
    }

    const title = input.title.trim();
    const summary = input.summary.trim();
    const amount = input.amount?.trim() || undefined;
    if (!title) return fail('Enter a title for the request.');
    if (title.length > 160) return fail('Use a title of 1 to 160 characters.');
    if (!summary) return fail('Add context for the reviewer.');

    const projectError = validateDestinationProject(host, input.projectId);
    if (projectError) return fail(projectError);
    const projectId = input.projectId || null;

    if (input.service === 'work') {
      const team = host.teams.find((t) => t.id === input.teamId);
      if (!team) return fail('Choose a destination team for intake.');
      const codeNum = store.snapshot().seq;
      const code = `REQ-2026-${String(codeNum).padStart(3, '0')}`;
      const id = createUniqueId('req');
      const record: RequestRecord = {
        id,
        code,
        service: 'work',
        title,
        summary,
        amount,
        reporterId: host.actorId,
        submittedAt: 'Just now',
        projectId,
        teamId: team.id,
        source: input.source,
        formVersion: input.formVersion ?? 1,
        version: 1,
        decision: 'pending',
        reviewRequest: null,
        history: [
          entry(host.actorId, 'submitted', `Submitted to ${team.name} intake.`, 1),
        ],
      };
      store.patch({ records: [record, ...store.snapshot().records], seq: codeNum + 1 });
      const result: RequestOperationResult = { ok: true, requestId: id };
      if (receiptKey) remember(store, receiptKey, result);
      host.showToast(`Submitted ${code}`, `Sent to ${team.name} intake.`, 'success');
      return result;
    }

    if (input.service === 'feedback') {
      const productLabel =
        input.productLabel?.trim() || input.productKey?.trim() || '';
      if (!productLabel) return fail('Choose a product for feedback.');
      const codeNum = store.snapshot().seq;
      const code = `REQ-2026-${String(codeNum).padStart(3, '0')}`;
      const id = createUniqueId('req');
      const record: RequestRecord = {
        id,
        code,
        service: 'feedback',
        title,
        summary,
        reporterId: host.actorId,
        submittedAt: 'Just now',
        projectId,
        teamId: null,
        productKey: input.productKey ?? null,
        productLabel,
        source: input.source,
        formVersion: input.formVersion ?? 1,
        version: 1,
        decision: 'routed',
        reviewRequest: null,
        history: [
          entry(host.actorId, 'submitted', `Sent evidence to ${productLabel} Discovery.`, 1),
        ],
      };
      store.patch({ records: [record, ...store.snapshot().records], seq: codeNum + 1 });
      const result: RequestOperationResult = { ok: true, requestId: id };
      if (receiptKey) remember(store, receiptKey, result);
      host.showToast(`Submitted ${code}`, `Sent to ${productLabel} Discovery.`, 'success');
      return result;
    }

    const category = approvalCategoryForService(input.service);
    if (!category) return fail('This service is not configured.');
    const created = host.createApprovalRequest({
      title,
      category,
      amount,
      summary,
    });
    if (!created) return fail('The request could not be submitted right now.');
    const record: RequestRecord = {
      id: created.id,
      code: created.code,
      service: input.service,
      title,
      summary,
      amount,
      reporterId: host.actorId,
      submittedAt: created.submittedAt,
      projectId,
      teamId: input.teamId || null,
      productKey: input.productKey ?? null,
      productLabel: input.productLabel,
      source: input.source,
      approvalId: created.id,
      formVersion: input.formVersion ?? 1,
      version: 1,
      decision: 'pending',
      reviewRequest: null,
      history: [
        entry(host.actorId, 'submitted', 'Submitted for approval.', 1),
      ],
    };
    saveRecord(store, record);
    const result: RequestOperationResult = { ok: true, requestId: created.id };
    if (receiptKey) remember(store, receiptKey, result);
    const approverId = created.chain.find((s) => s.state === 'current')?.approverId;
    const approver = approverId ? host.users.find((u) => u.id === approverId) : undefined;
    host.showToast(
      `Submitted ${created.code}`,
      approver ? `Waiting for ${approver.name}.` : 'Waiting for approval.',
      'success'
    );
    return result;
  };
  return submitService;
}
