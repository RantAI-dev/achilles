import { describe, expect, test } from 'bun:test';
import {
  actorFor,
  createHarness,
  createOutsider,
  errorOf,
  json,
  orgFixture,
  seedProject,
  type Actor,
  type Harness,
} from './harness';

interface RequestRow {
  id: string;
  requestNumber: string;
  serviceId: string;
  reporterId: string;
  projectId: string | null;
  decisionStatus: string;
  decisionReason: string | null;
  fulfillmentMode: string;
  fulfillmentStatus: string;
  fulfillmentStepId: string | null;
  resultItemId: string | null;
  resultItemKey: string | null;
  hasResultAccess: boolean;
  revision: number;
  version: number;
  steps: Array<{
    id: string;
    revision: number;
    approverId: string | null;
    status: string;
  }>;
}

async function createWorkRequest(
  h: Harness,
  api: Actor,
  body: Record<string, unknown>,
  key?: string | null
): Promise<Response> {
  return h.call(
    api,
    'POST',
    '/v1/work-requests',
    body,
    key === undefined ? undefined : { key }
  );
}

describe('work delivery requests on the demo handlers', () => {
  test('intake triage, reporter invariant, replay and ACL isolation', async () => {
    const h = createHarness();
    const lead = actorFor(h.store, 'jordan@rantai.test');
    const member = actorFor(h.store, 'david@rantai.test');
    const guest = actorFor(h.store, 'taylor@northstar.test');
    const outsider = createOutsider(h.store);
    const teamId = 'abba459e-8f2d-5ac3-900c-5b961a21b6ff';

    const createBody = {
      title: 'Fix webhook retry',
      description: 'Duplicates observed',
      projectId: null,
      destinationTeamId: teamId,
      priority: 'high',
      sourceKind: 'chat',
      sourceId: 'msg-1',
    };
    expect(
      (
        await errorOf(
          await createWorkRequest(h, guest, createBody),
          403
        )
      ).code
    ).toBe('permission_denied');
    expect(
      (await errorOf(await createWorkRequest(h, member, createBody, null), 400)).code
    ).toBe('invalid_request');

    const createKey = crypto.randomUUID();
    const created = await json<RequestRow>(
      await createWorkRequest(h, member, createBody, createKey),
      201
    );
    expect(created).toMatchObject({
      serviceId: 'work_request',
      reporterId: member.userId,
      decisionStatus: 'pending',
      fulfillmentStatus: 'not_started',
      version: 1,
    });
    expect(created.requestNumber).toMatch(/^REQ-\d+$/);
    expect(
      await json(
        await createWorkRequest(h, member, createBody, createKey),
        201
      )
    ).toEqual(created);
    expect(
      (
        await errorOf(
          await createWorkRequest(h, member, { ...createBody, title: 'Other' }, createKey),
          409
        )
      ).code
    ).toBe('conflict');

    const decideBody = {
      expectedVersion: 1,
      decision: 'accept',
      assigneeId: member.userId,
      projectId: null,
      destinationTeamId: null,
      priority: 'urgent',
      reason: 'Accepted',
      duplicateOfId: null,
    };
    expect(
      (
        await errorOf(
          await h.call(member, 'POST', `/v1/work-requests/${created.id}/decide`, decideBody),
          403
        )
      ).code
    ).toBe('permission_denied');
    expect(
      (
        await errorOf(
          await h.call(lead, 'POST', `/v1/work-requests/${created.id}/decide`, {
            ...decideBody,
            expectedVersion: 99,
          }),
          409
        )
      ).code
    ).toBe('conflict');

    const acceptKey = crypto.randomUUID();
    const accepted = await json<RequestRow>(
      await h.call(lead, 'POST', `/v1/work-requests/${created.id}/decide`, decideBody, {
        key: acceptKey,
      }),
      200
    );
    expect(accepted).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      reporterId: member.userId,
      hasResultAccess: true,
      version: 2,
    });
    expect(accepted.resultItemId).toBeTruthy();
    expect(accepted.resultItemKey).toMatch(/^WRK-\d+$/);
    const item = h.state().items.get(accepted.resultItemId!)!;
    expect(item).toMatchObject({
      reporterId: member.userId,
      assigneeId: member.userId,
      teamId,
      priority: 'urgent',
      typeKey: 'request',
    });
    expect(
      await json(
        await h.call(lead, 'POST', `/v1/work-requests/${created.id}/decide`, decideBody, {
          key: acceptKey,
        }),
        200
      )
    ).toEqual(accepted);
    expect(h.state().items.size).toBe(1);
    expect(
      (
        await errorOf(
          await h.call(lead, 'POST', `/v1/work-requests/${created.id}/decide`, {
            ...decideBody,
            expectedVersion: 2,
          }),
          409
        )
      ).code
    ).toBe('conflict');

    const dup = await json<RequestRow>(
      await createWorkRequest(h, member, { ...createBody, title: 'Duplicate report' }),
      201
    );
    expect(
      (
        await errorOf(
          await h.call(lead, 'POST', `/v1/work-requests/${dup.id}/decide`, {
            ...decideBody,
            decision: 'decline',
            reason: '   ',
          }),
          400
        )
      ).errors?.[0]?.field
    ).toBe('/reason');
    const marked = await json<RequestRow>(
      await h.call(lead, 'POST', `/v1/work-requests/${dup.id}/decide`, {
        expectedVersion: 1,
        decision: 'duplicate',
        assigneeId: null,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: 'Already tracked',
        duplicateOfId: accepted.resultItemId,
      }),
      200
    );
    expect(marked).toMatchObject({
      decisionStatus: 'duplicate',
      fulfillmentStatus: 'resolved',
      resultItemId: accepted.resultItemId,
      resultItemKey: accepted.resultItemKey,
    });
    expect(h.state().items.size).toBe(1);

    expect((await h.call(outsider, 'GET', `/v1/work-requests/${created.id}`)).status).toBe(404);
    expect(
      (await h.call(outsider, 'POST', `/v1/work-requests/${created.id}/decide`, decideBody))
        .status
    ).toBe(404);
  });

  test('private project hides request metadata and redacts the result for the reporter', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const admin = actorFor(h.store, 'chris@rantai.test');
    const reporter = actorFor(h.store, 'jordan@rantai.test');
    const priv = seedProject(h, {
      key: 'SEC',
      leadId: owner.userId,
      visibility: 'private',
      memberIds: [],
    });
    const req = await json<RequestRow>(
      await createWorkRequest(h, reporter, {
        title: 'Security follow-up',
        description: '',
        projectId: null,
        destinationTeamId: null,
        priority: 'high',
        sourceKind: null,
        sourceId: null,
      }),
      201
    );
    const accepted = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/work-requests/${req.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        assigneeId: owner.userId,
        projectId: priv.id,
        destinationTeamId: null,
        priority: null,
        reason: 'Handled privately',
        duplicateOfId: null,
      }),
      200
    );
    expect(accepted.resultItemKey).toMatch(/^SEC-\d+$/);

    expect((await h.call(admin, 'GET', `/v1/work-requests/${req.id}`)).status).toBe(404);
    expect((await h.call(admin, 'GET', `/v1/requests/${req.id}`)).status).toBe(404);
    const adminList = await json<{ data: RequestRow[] }>(
      await h.call(admin, 'GET', '/v1/requests'),
      200
    );
    expect(adminList.data.some((row) => row.id === req.id)).toBe(false);

    const reporterView = await json<RequestRow>(
      await h.call(reporter, 'GET', `/v1/requests/${req.id}`),
      200
    );
    expect(reporterView).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      projectId: null,
      resultItemId: null,
      resultItemKey: null,
      hasResultAccess: false,
    });
    const submitted = await json<{ data: RequestRow[] }>(
      await h.call(reporter, 'GET', '/v1/requests?queue=submitted'),
      200
    );
    expect(submitted.data.map((row) => row.id)).toContain(req.id);
  });

  test('service approvals forbid self-approval, revision resubmits, and fulfill atomically', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const admin = actorFor(h.store, 'chris@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');

    const leave = await json<RequestRow>(
      await h.call(member, 'POST', '/v1/requests', {
        serviceId: 'time_off',
        formVersion: 1,
        title: 'Annual leave',
        description: 'Family trip',
        answers: { days: 3 },
        projectId: null,
        destinationTeamId: null,
        priority: 'medium',
        sourceKind: null,
        sourceId: null,
        approvers: [{ name: 'Manager', approverId: owner.userId, teamId: null }],
      }),
      201
    );
    const leaveStep = leave.steps[0]!;
    expect(
      (
        await errorOf(
          await h.call(member, 'POST', `/v1/requests/${leave.id}/decisions`, {
            stepId: leaveStep.id,
            expectedVersion: 1,
            decision: 'approve',
            reason: null,
          }),
          403
        )
      ).code
    ).toBe('permission_denied');
    const leaveApproved = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${leave.id}/decisions`, {
        stepId: leaveStep.id,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'Enjoy',
      }),
      200
    );
    expect(leaveApproved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'resolved',
      resultItemId: null,
    });
    expect(h.state().items.size).toBe(0);
    expect(
      (
        await errorOf(
          await h.call(owner, 'POST', `/v1/requests/${leave.id}/fulfill`, {
            fulfillmentStepId: crypto.randomUUID(),
            assigneeId: owner.userId,
            projectId: null,
            teamId: null,
            priority: null,
          }),
          409
        )
      ).code
    ).toBe('conflict');

    const purchase = await json<RequestRow>(
      await h.call(member, 'POST', '/v1/requests', {
        serviceId: 'purchase_equipment',
        formVersion: 1,
        title: 'Purchase laptop',
        description: 'For QA lab',
        answers: { item: 'Laptop' },
        projectId: null,
        destinationTeamId: null,
        priority: 'high',
        sourceKind: null,
        sourceId: null,
        approvers: [
          { name: 'Finance', approverId: admin.userId, teamId: null },
          { name: 'Executive', approverId: owner.userId, teamId: null },
        ],
      }),
      201
    );
    expect(purchase.steps).toHaveLength(2);
    const rev1Admin = purchase.steps.find((step) => step.approverId === admin.userId)!;
    const changes = await json<RequestRow>(
      await h.call(admin, 'POST', `/v1/requests/${purchase.id}/decisions`, {
        stepId: rev1Admin.id,
        expectedVersion: 1,
        decision: 'request_changes',
        reason: 'Attach quote',
      }),
      200
    );
    expect(changes).toMatchObject({
      decisionStatus: 'changes_requested',
      fulfillmentStatus: 'halted',
      version: 2,
    });
    expect(
      (
        await errorOf(
          await h.call(admin, 'POST', `/v1/requests/${purchase.id}/resubmit`, {
            expectedVersion: 2,
            revisionNote: 'Not reporter',
            answers: null,
          }),
          403
        )
      ).code
    ).toBe('permission_denied');
    const resubmitted = await json<RequestRow>(
      await h.call(member, 'POST', `/v1/requests/${purchase.id}/resubmit`, {
        expectedVersion: 2,
        revisionNote: 'Added quote',
        answers: { item: 'Laptop', quote: 'Q-42' },
      }),
      200
    );
    expect(resubmitted).toMatchObject({
      decisionStatus: 'pending',
      revision: 2,
      version: 3,
    });
    expect(
      (
        await errorOf(
          await h.call(admin, 'POST', `/v1/requests/${purchase.id}/decisions`, {
            stepId: rev1Admin.id,
            expectedVersion: 3,
            decision: 'approve',
            reason: null,
          }),
          409
        )
      ).code
    ).toBe('conflict');
    const rev2Admin = resubmitted.steps.find(
      (step) => step.revision === 2 && step.approverId === admin.userId
    )!;
    const rev2Owner = resubmitted.steps.find(
      (step) => step.revision === 2 && step.approverId === owner.userId
    )!;
    const partial = await json<RequestRow>(
      await h.call(admin, 'POST', `/v1/requests/${purchase.id}/decisions`, {
        stepId: rev2Admin.id,
        expectedVersion: 3,
        decision: 'approve',
        reason: null,
      }),
      200
    );
    expect(partial).toMatchObject({
      decisionStatus: 'pending',
      fulfillmentStatus: 'not_started',
      version: 4,
    });
    const decisionKey = crypto.randomUUID();
    const decisionBody = {
      stepId: rev2Owner.id,
      expectedVersion: 4,
      decision: 'approve',
      reason: 'Approved',
    };
    const approved = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${purchase.id}/decisions`, decisionBody, {
        key: decisionKey,
      }),
      200
    );
    expect(approved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'pending',
      version: 5,
    });
    expect(approved.fulfillmentStepId).toBeTruthy();
    expect(
      await json(
        await h.call(owner, 'POST', `/v1/requests/${purchase.id}/decisions`, decisionBody, {
          key: decisionKey,
        }),
        200
      )
    ).toEqual(approved);
    expect(h.state().items.size).toBe(0);

    const fulfillBody = {
      fulfillmentStepId: approved.fulfillmentStepId!,
      assigneeId: admin.userId,
      projectId: null,
      teamId: null,
      priority: 'high',
    };
    const fulfilled = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${purchase.id}/fulfill`, fulfillBody),
      200
    );
    expect(fulfilled).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      hasResultAccess: true,
    });
    const fulfilledItem = h.state().items.get(fulfilled.resultItemId!)!;
    expect(fulfilledItem.reporterId).toBe(member.userId);
    const retried = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${purchase.id}/fulfill`, fulfillBody),
      200
    );
    expect(retried.resultItemId).toBe(fulfilled.resultItemId);
    expect(h.state().items.size).toBe(1);
    const resolved = await json<RequestRow>(
      await h.call(owner, 'POST', `/v1/requests/${purchase.id}/resolve`, {
        expectedVersion: fulfilled.version,
        note: 'Laptop delivered',
      }),
      200
    );
    expect(resolved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'resolved',
    });

    const check = await json<RequestRow>(
      await h.call(member, 'POST', '/v1/requests', {
        serviceId: 'time_off',
        formVersion: 1,
        title: 'Recheck leave',
        description: '',
        answers: {},
        projectId: null,
        destinationTeamId: null,
        priority: 'low',
        sourceKind: null,
        sourceId: null,
        approvers: [{ name: 'Admin', approverId: admin.userId, teamId: null }],
      }),
      201
    );
    const checkKey = crypto.randomUUID();
    const checkBody = {
      stepId: check.steps[0]!.id,
      expectedVersion: 1,
      decision: 'approve',
      reason: null,
    };
    await json(
      await h.call(admin, 'POST', `/v1/requests/${check.id}/decisions`, checkBody, {
        key: checkKey,
      }),
      200
    );
    const membership = h.store.findMembership(orgFixture.id, admin.userId)!;
    membership.deactivatedAt = h.store.nowIso();
    expect(
      (
        await errorOf(
          await h.call(admin, 'POST', `/v1/requests/${check.id}/decisions`, checkBody, {
            key: checkKey,
          }),
          401
        )
      ).code
    ).toBe('unauthenticated');
  });
});
