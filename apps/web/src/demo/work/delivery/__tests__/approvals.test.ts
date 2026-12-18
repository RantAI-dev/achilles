import { describe, expect, test } from 'bun:test';
import {
  actorFor,
  createHarness,
  createOutsider,
  errorOf,
  json,
  orgFixture,
  type Actor,
  type Harness,
} from './harness';
import { activeBlockers } from '../../items/graph';

interface ApprovalLinkRow {
  id: string;
  itemId: string;
  requestId: string;
  requestNumber: string;
  requestVersion: number;
  stepId: string;
  stepName: string;
  approverId: string | null;
  revision: number;
  status: string;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  version: number;
  itemVersion: number;
}

interface RequestRow {
  id: string;
  serviceId: string;
  reporterId: string;
  decisionStatus: string;
  fulfillmentMode: string;
  fulfillmentStatus: string;
  fulfillmentStepId: string | null;
  resultItemId: string | null;
  revision: number;
  version: number;
  steps: Array<{ id: string; revision: number; approverId: string | null; status: string }>;
}

async function createApproval(
  h: Harness,
  actor: Actor,
  itemId: string,
  approverId: string,
  expectedVersion: number,
  key?: string
): Promise<Response> {
  return h.call(
    actor,
    'POST',
    `/v1/work-items/${itemId}/approval-requests`,
    { expectedVersion, approverId, stepName: 'Launch approval' },
    key === undefined ? undefined : { key }
  );
}

describe('work item approval gates on the demo handlers', () => {
  test('requests link canonical step/revision, block readiness and never create fulfillment tasks', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');
    const guest = actorFor(h.store, 'taylor@northstar.test');
    const outsider = createOutsider(h.store);
    const item = h.state().createItem('Approve launch pricing', member.userId, member.userId, null, null);

    const missingKey = await h.call(
      guest,
      'POST',
      `/v1/work-items/${item.id}/approval-requests`,
      { expectedVersion: 1, approverId: owner.userId },
      { key: null }
    );
    expect((await errorOf(missingKey, 400)).code).toBe('invalid_request');

    expect(
      (await errorOf(await createApproval(h, guest, item.id, owner.userId, 1), 404)).code
    ).toBe('not_found');
    const guestItem = h.state().createItem('Guest owned item', guest.userId, member.userId, null, null);
    expect(
      (await errorOf(await createApproval(h, guest, guestItem.id, owner.userId, 1), 403)).code
    ).toBe('permission_denied');
    expect(
      (await errorOf(await createApproval(h, outsider, item.id, owner.userId, 1), 404)).code
    ).toBe('not_found');
    expect(
      (await errorOf(await createApproval(h, member, item.id, owner.userId, 9), 409)).code
    ).toBe('conflict');
    expect(
      (await errorOf(await createApproval(h, member, item.id, 'not-a-uuid', 1), 400)).code
    ).toBe('invalid_request');
    expect(
      (await errorOf(await createApproval(h, member, item.id, guest.userId, 1), 400)).code
    ).toBe('invalid_request');
    expect(h.state().items.get(item.id)?.version).toBe(1);

    const key = crypto.randomUUID();
    const created = await json<ApprovalLinkRow>(
      await createApproval(h, member, item.id, owner.userId, 1, key),
      201
    );
    expect(created).toMatchObject({
      itemId: item.id,
      approverId: owner.userId,
      revision: 1,
      status: 'pending',
      version: 1,
      itemVersion: 2,
    });
    expect(created.requestNumber).toMatch(/^REQ-\d+$/);
    expect(created.stepId).toBeTruthy();
    // Replaying the identical body/key returns the first response and creates nothing new.
    const replay = await createApproval(h, member, item.id, owner.userId, 1, key);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(created);
    expect(
      (await errorOf(await createApproval(h, member, item.id, owner.userId, 2, key), 409)).code
    ).toBe('conflict');

    const list = await json<{ data: ApprovalLinkRow[]; nextCursor: string | null }>(
      await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`),
      200
    );
    expect(list.nextCursor).toBeNull();
    expect(list.data).toHaveLength(1);
    expect(list.data[0]!.id).toBe(created.id);

    const request = await json<RequestRow>(
      await h.call(member, 'GET', `/v1/requests/${created.requestId}`),
      200
    );
    expect(request).toMatchObject({
      serviceId: 'work_approval',
      reporterId: member.userId,
      decisionStatus: 'pending',
      fulfillmentMode: 'none',
      fulfillmentStatus: 'not_started',
      fulfillmentStepId: null,
      resultItemId: null,
      revision: 1,
      version: 1,
    });
    expect(request.steps).toHaveLength(1);
    expect(request.steps[0]).toMatchObject({
      id: created.stepId,
      revision: 1,
      approverId: owner.userId,
      status: 'pending',
    });

    const stored = h.state().items.get(item.id)!;
    expect(stored.version).toBe(2);
    expect(activeBlockers(h.state(), stored).length).toBeGreaterThan(0);

    // The reporter cannot decide their own request.
    const selfDecision = await h.call(member, 'POST', `/v1/requests/${created.requestId}/decisions`, {
      stepId: created.stepId,
      expectedVersion: 1,
      decision: 'approve',
      reason: null,
    });
    expect((await errorOf(selfDecision, 403)).code).toBe('permission_denied');

    const approved = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${created.requestId}/decisions`, {
        stepId: created.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'Approved',
      }),
      200
    );
    expect(approved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentMode: 'none',
      fulfillmentStatus: 'resolved',
      fulfillmentStepId: null,
      resultItemId: null,
    });
    expect(h.state().items.size).toBe(2);
    const afterApproval = h.state().items.get(item.id)!;
    expect(afterApproval.version).toBe(3);
    expect(activeBlockers(h.state(), afterApproval)).toHaveLength(0);

    const approvals = await json<{ data: ApprovalLinkRow[] }>(
      await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`),
      200
    );
    expect(approvals.data[0]).toMatchObject({
      status: 'approved',
      decidedBy: owner.userId,
      reason: 'Approved',
      revision: 1,
    });

    // Time off/approval requests never receive a fulfillment task.
    const fulfill = await h.call(owner, 'POST', `/v1/requests/${created.requestId}/fulfill`, {
      fulfillmentStepId: crypto.randomUUID(),
      assigneeId: owner.userId,
      projectId: null,
      teamId: null,
      priority: null,
    });
    expect((await errorOf(fulfill, 409)).code).toBe('conflict');
    expect(h.state().items.size).toBe(2);

    // Stale decision version is rejected and the projection stays approved.
    const stale = await h.call(owner, 'POST', `/v1/requests/${created.requestId}/decisions`, {
      stepId: created.stepId,
      expectedVersion: 1,
      decision: 'approve',
      reason: 'Again',
    });
    expect((await errorOf(stale, 409)).code).toBe('conflict');

    const actions = await h.store.contractFixtures().auditActions(orgFixture.id);
    expect(actions.filter((action) => action === 'work.item_approval_requested')).toHaveLength(1);
    expect(actions.filter((action) => action === 'work.item_approval_decided')).toHaveLength(1);
  });

  test('changes requested and resubmission keep the item blocked until the new revision is approved', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');
    const item = h.state().createItem('Approve campaign copy', member.userId, member.userId, null, null, {
      typeKey: 'approval',
    });

    const created = await json<ApprovalLinkRow>(
      await createApproval(h, member, item.id, owner.userId, 1),
      201
    );
    const request = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${created.requestId}/decisions`, {
        stepId: created.stepId,
        expectedVersion: 1,
        decision: 'request_changes',
        reason: 'Confirm legal wording',
      }),
      200
    );
    expect(request).toMatchObject({ decisionStatus: 'changes_requested', version: 2 });
    expect(h.state().items.get(item.id)).toMatchObject({ category: 'in_progress', version: 3 });
    expect(
      activeBlockers(h.state(), h.state().items.get(item.id)!).length
    ).toBeGreaterThan(0);

    const changed = await json<{ data: ApprovalLinkRow[] }>(
      await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`),
      200
    );
    expect(changed.data[0]).toMatchObject({
      status: 'changes_requested',
      revision: 1,
      reason: 'Confirm legal wording',
    });

    const resubmitted = await json<RequestRow>(
      await h.call(member, 'POST', `/v1/requests/${created.requestId}/resubmit`, {
        expectedVersion: 2,
        revisionNote: 'Legal wording confirmed',
        answers: null,
      }),
      200
    );
    expect(resubmitted).toMatchObject({
      decisionStatus: 'pending',
      revision: 2,
      version: 3,
    });
    const rev2Step = resubmitted.steps.find(
      (step) => step.revision === 2 && step.approverId === owner.userId
    )!;
    expect(rev2Step.id).not.toBe(created.stepId);

    const afterResubmit = await json<{ data: ApprovalLinkRow[] }>(
      await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`),
      200
    );
    expect(afterResubmit.data[0]).toMatchObject({
      status: 'pending',
      revision: 2,
      stepId: rev2Step.id,
    });

    // A stale revision-1 step cannot approve revision 2.
    const stale = await h.call(owner, 'POST', `/v1/requests/${created.requestId}/decisions`, {
      stepId: created.stepId,
      expectedVersion: 3,
      decision: 'approve',
      reason: null,
    });
    expect((await errorOf(stale, 409)).code).toBe('conflict');
    expect((await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`)).status).toBe(200);

    const approved = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${created.requestId}/decisions`, {
        stepId: rev2Step.id,
        expectedVersion: 3,
        decision: 'approve',
        reason: 'Legal approved',
      }),
      200
    );
    expect(approved).toMatchObject({ decisionStatus: 'approved', version: 4 });
    expect(h.state().items.get(item.id)).toMatchObject({ category: 'done', version: 5 });
    const finalList = await json<{ data: ApprovalLinkRow[] }>(
      await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`),
      200
    );
    expect(finalList.data[0]).toMatchObject({
      status: 'approved',
      revision: 2,
      decidedBy: owner.userId,
      reason: 'Legal approved',
    });
    const actions = await h.store.contractFixtures().auditActions(orgFixture.id);
    expect(actions.filter((action) => action === 'work.item_approval_decided')).toHaveLength(2);
    expect(actions.filter((action) => action === 'work.item_approval_resubmitted')).toHaveLength(1);
  });

  test('declined approvals stay blocking and unknown sourceKind cannot decide an item', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');
    const item = h.state().createItem('Approve budget', member.userId, member.userId, null, null);

    const spoofed = await h.call(
      member,
      'POST',
      `/v1/work-items/${item.id}/approval-requests`,
      { expectedVersion: 1, approverId: owner.userId, sourceKind: 'approved' }
    );
    expect((await errorOf(spoofed, 400)).code).toBe('invalid_request');
    expect(h.state().items.get(item.id)?.version).toBe(1);

    const created = await json<ApprovalLinkRow>(
      await createApproval(h, member, item.id, owner.userId, 1),
      201
    );
    const declined = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${created.requestId}/decisions`, {
        stepId: created.stepId,
        expectedVersion: 1,
        decision: 'decline',
        reason: 'Over budget',
      }),
      200
    );
    expect(declined).toMatchObject({
      decisionStatus: 'declined',
      fulfillmentStatus: 'cancelled',
    });
    const stored = h.state().items.get(item.id)!;
    expect(activeBlockers(h.state(), stored).length).toBeGreaterThan(0);
    const list = await json<{ data: ApprovalLinkRow[] }>(
      await h.call(member, 'GET', `/v1/work-items/${item.id}/approval-requests`),
      200
    );
    expect(list.data[0]).toMatchObject({
      status: 'declined',
      decidedBy: owner.userId,
      reason: 'Over budget',
    });
  });
});
