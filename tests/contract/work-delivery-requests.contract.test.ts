import { SQL } from 'bun';
import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { createTeam, deactivateInDb, json, orgWithRoles, person } from './org-fixtures.ts';
import { newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface RequestStep {
  id: string;
  revision: number;
  name: string;
  approverId: string | null;
  teamId: string | null;
  status: string;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
}

interface WorkRequestRow {
  id: string;
  requestNumber: string;
  serviceId: string;
  title: string;
  reporterId: string;
  projectId: string | null;
  destinationTeamId: string | null;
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
  steps: RequestStep[];
}

function testSql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is unset.');
  return new SQL(url);
}

async function taskRowsForOrg(orgId: string): Promise<{ id: string; key: string; reporter_id: string }[]> {
  const db = testSql();
  return (await db.unsafe(
    "WITH _ AS (SELECT set_config('achilles.work_org', $1, true)) " +
      'SELECT id::text, key, reporter_id::text FROM tasks WHERE org_id = $1::uuid ORDER BY id',
    [orgId],
  )) as { id: string; key: string; reporter_id: string }[];
}

describeContract('tasks', (target) => {
  test('work-requests triage enforces reporter invariant, permissions, stale versions and single-task replay', async () => {
    const { orgId, owner, member, guest } = await orgWithRoles(target());
    const teamLead = await person(target(), 'member', orgId);
    const assignee = await person(target(), 'member', orgId);
    const team = await createTeam(target(), owner, {
      leadId: teamLead.userId,
      memberIds: [teamLead.userId, member.userId, assignee.userId],
    });

    const memberApi = workApi(target(), member);
    const leadApi = workApi(target(), teamLead);
    const guestApi = workApi(target(), guest);

    await expectErrorEnvelope(
      await guestApi('POST', '/work-requests', {
        title: 'Guest request',
        description: '',
        projectId: null,
        destinationTeamId: team.id,
        priority: 'medium',
        sourceKind: null,
        sourceId: null,
      }),
      'permission_denied',
    );

    const createKey = Bun.randomUUIDv7();
    const createBody = {
      title: 'Fix billing webhook retry',
      description: 'Observed duplicate webhooks',
      projectId: null,
      destinationTeamId: team.id,
      priority: 'high',
      sourceKind: 'chat',
      sourceId: 'msg-1001',
    };
    const created = await json<WorkRequestRow>(await memberApi('POST', '/work-requests', createBody, createKey), 201);
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({
      serviceId: 'work_request',
      reporterId: member.userId,
      decisionStatus: 'pending',
      fulfillmentStatus: 'not_started',
      version: 1,
    });
    expect(created.requestNumber).toMatch(/^REQ-\d+$/);

    // Same Idempotency-Key replays identically; different body returns 409 conflict.
    expect(await json(await memberApi('POST', '/work-requests', createBody, createKey), 201)).toEqual(created);
    await expectErrorEnvelope(
      await memberApi('POST', '/work-requests', { ...createBody, title: 'Mutated body' }, createKey),
      'conflict',
    );

    // Regular team member cannot accept requests in team queue (SYS-07 / A01).
    await expectErrorEnvelope(
      await memberApi('POST', `/work-requests/${created.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        assigneeId: assignee.userId,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: null,
        duplicateOfId: null,
      }),
      'permission_denied',
    );

    // Stale version fails without creating tasks.
    await expectErrorEnvelope(
      await leadApi('POST', `/work-requests/${created.id}/decide`, {
        expectedVersion: 99,
        decision: 'accept',
        assigneeId: assignee.userId,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: null,
        duplicateOfId: null,
      }),
      'conflict',
    );

    const acceptKey = Bun.randomUUIDv7();
    const acceptBody = {
      expectedVersion: 1,
      decision: 'accept',
      assigneeId: assignee.userId,
      projectId: null,
      destinationTeamId: null,
      priority: 'urgent',
      reason: 'Accepted for sprint',
      duplicateOfId: null,
    };
    const accepted = await json<WorkRequestRow>(
      await leadApi('POST', `/work-requests/${created.id}/decide`, acceptBody, acceptKey),
      200,
    );
    expectCamelCaseKeys(accepted);
    expect(accepted).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      reporterId: member.userId,
      hasResultAccess: true,
      version: 2,
    });
    expect(accepted.resultItemId).toBeTruthy();
    expect(accepted.resultItemKey).toMatch(/^WRK-\d+$/);

    // Reporter invariant: created task keeps original reporter, never the reviewer.
    const tasks = await taskRowsForOrg(orgId);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: accepted.resultItemId,
      key: accepted.resultItemKey,
      reporter_id: member.userId,
    });

    // Replay with same key returns same result and creates zero duplicate tasks.
    expect(await json(await leadApi('POST', `/work-requests/${created.id}/decide`, acceptBody, acceptKey), 200)).toEqual(
      accepted,
    );
    expect(await taskRowsForOrg(orgId)).toHaveLength(1);

    // Second reviewer attempting to decide the already-accepted request gets 409 conflict.
    await expectErrorEnvelope(
      await workApi(target(), owner)('POST', `/work-requests/${created.id}/decide`, {
        ...acceptBody,
        expectedVersion: 2,
      }),
      'conflict',
    );
    expect(await taskRowsForOrg(orgId)).toHaveLength(1);

    // Decline requires a reason; duplicate links existing readable task without creating a new one.
    const dupReq = await json<WorkRequestRow>(
      await memberApi('POST', '/work-requests', { ...createBody, title: 'Duplicate webhook report' }),
      201,
    );
    await expectErrorEnvelope(
      await leadApi('POST', `/work-requests/${dupReq.id}/decide`, {
        expectedVersion: 1,
        decision: 'decline',
        assigneeId: null,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: '   ',
        duplicateOfId: null,
      }),
      'invalid_request',
    );
    const markedDup = await json<WorkRequestRow>(
      await leadApi('POST', `/work-requests/${dupReq.id}/decide`, {
        expectedVersion: 1,
        decision: 'duplicate',
        assigneeId: null,
        projectId: null,
        destinationTeamId: null,
        priority: null,
        reason: 'Already tracked',
        duplicateOfId: accepted.resultItemId,
      }),
      200,
    );
    expect(markedDup).toMatchObject({
      decisionStatus: 'duplicate',
      fulfillmentStatus: 'resolved',
      resultItemId: accepted.resultItemId,
    });
    expect(await taskRowsForOrg(orgId)).toHaveLength(1);

    // Cross-org tenant isolation: outsider receives 404.
    const outsider = await person(target(), 'owner');
    await expectErrorEnvelope(await workApi(target(), outsider)('GET', `/work-requests/${created.id}`), 'not_found');
    await expectErrorEnvelope(
      await workApi(target(), outsider)('POST', `/work-requests/${created.id}/decide`, acceptBody),
      'not_found',
    );
  });

  test('private project hides requests from non-member admin and redacts hidden results for reporter', async () => {
    const { owner, admin, member } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);

    const priv = await json<WorkRow>(
      await ownerApi('POST', '/projects', { ...newProject(owner.userId), key: 'SEC', visibility: 'private' }),
      201,
    );

    // Member submits a general request; owner accepts it into owner's private project.
    const req = await json<WorkRequestRow>(
      await memberApi('POST', '/work-requests', {
        title: 'Security incident follow-up',
        description: 'Needs triage',
        projectId: null,
        destinationTeamId: null,
        priority: 'high',
        sourceKind: null,
        sourceId: null,
      }),
      201,
    );
    const accepted = await json<WorkRequestRow>(
      await ownerApi('POST', `/work-requests/${req.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        assigneeId: owner.userId,
        projectId: priv.id,
        destinationTeamId: null,
        priority: null,
        reason: 'Handled privately',
        duplicateOfId: null,
      }),
      200,
    );
    expect(accepted.resultItemKey).toMatch(/^SEC-\d+$/);

    // Non-member org admin MUST NOT access the private project's request.
    await expectErrorEnvelope(await adminApi('GET', `/work-requests/${req.id}`), 'not_found');
    await expectErrorEnvelope(await adminApi('GET', `/requests/${req.id}`), 'not_found');
    const adminList = await json<{ data: WorkRequestRow[] }>(await adminApi('GET', '/requests'), 200);
    expect(adminList.data.some((r) => r.id === req.id)).toBe(false);

    // Reporter sees safe status summary with private project and result item redacted.
    const reporterView = await json<WorkRequestRow>(await memberApi('GET', `/requests/${req.id}`), 200);
    expect(reporterView).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      projectId: null,
      resultItemId: null,
      resultItemKey: null,
      hasResultAccess: false,
    });
  });

  test('service requests block self-approval, create zero tasks for time_off, and deduplicate fulfillment retries', async () => {
    const { orgId, owner, admin, member } = await orgWithRoles(target());
    const memberApi = workApi(target(), member);
    const adminApi = workApi(target(), admin);
    const ownerApi = workApi(target(), owner);

    // Time off resolves immediately on approval with zero tasks (REQ-03 / hubs.json boundary).
    const leave = await json<WorkRequestRow>(
      await memberApi('POST', '/requests', {
        serviceId: 'time_off',
        formVersion: 1,
        title: 'Annual leave 3 days',
        description: 'Family trip',
        answers: { days: 3 },
        projectId: null,
        destinationTeamId: null,
        priority: 'medium',
        sourceKind: null,
        sourceId: null,
        approvers: [{ name: 'Manager', approverId: owner.userId, teamId: null }],
      }),
      201,
    );
    const leaveStep = leave.steps[0];
    expect(leaveStep).toBeTruthy();

    // No self-approval even if reporter calls decisions endpoint.
    await expectErrorEnvelope(
      await memberApi('POST', `/requests/${leave.id}/decisions`, {
        stepId: leaveStep.id,
        expectedVersion: 1,
        decision: 'approve',
        reason: null,
      }),
      'permission_denied',
    );

    const leaveApproved = await json<WorkRequestRow>(
      await ownerApi('POST', `/requests/${leave.id}/decisions`, {
        stepId: leaveStep.id,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'Enjoy',
      }),
      200,
    );
    expect(leaveApproved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'resolved',
      resultItemId: null,
    });
    expect(await taskRowsForOrg(orgId)).toHaveLength(0);

    // Fulfill on a non-fulfillment service is rejected with 409.
    await expectErrorEnvelope(
      await ownerApi('POST', `/requests/${leave.id}/fulfill`, {
        fulfillmentStepId: Bun.randomUUIDv7(),
        assigneeId: owner.userId,
        projectId: null,
        teamId: null,
        priority: null,
      }),
      'conflict',
    );

    // Purchase equipment: parallel approvals -> request_changes -> resubmit -> approve -> replay -> fulfill retry.
    const purchase = await json<WorkRequestRow>(
      await memberApi('POST', '/requests', {
        serviceId: 'purchase_equipment',
        formVersion: 1,
        title: 'Purchase test laptop',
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
      201,
    );
    expect(purchase.steps).toHaveLength(2);
    const rev1AdminStep = purchase.steps.find((s) => s.approverId === admin.userId)!;

    // Request changes halts fulfillment.
    const changesReq = await json<WorkRequestRow>(
      await adminApi('POST', `/requests/${purchase.id}/decisions`, {
        stepId: rev1AdminStep.id,
        expectedVersion: 1,
        decision: 'request_changes',
        reason: 'Attach vendor quote',
      }),
      200,
    );
    expect(changesReq).toMatchObject({
      decisionStatus: 'changes_requested',
      fulfillmentStatus: 'halted',
      version: 2,
    });

    // Only reporter may resubmit.
    await expectErrorEnvelope(
      await adminApi('POST', `/requests/${purchase.id}/resubmit`, {
        expectedVersion: 2,
        revisionNote: 'Not reporter',
        answers: null,
      }),
      'permission_denied',
    );

    const resubmitted = await json<WorkRequestRow>(
      await memberApi('POST', `/requests/${purchase.id}/resubmit`, {
        expectedVersion: 2,
        revisionNote: 'Added quote Q-42',
        answers: { item: 'Laptop', quote: 'Q-42' },
      }),
      200,
    );
    expect(resubmitted).toMatchObject({
      decisionStatus: 'pending',
      revision: 2,
      version: 3,
    });

    // Stale revision-1 step decision MUST be rejected (SYS-08).
    await expectErrorEnvelope(
      await adminApi('POST', `/requests/${purchase.id}/decisions`, {
        stepId: rev1AdminStep.id,
        expectedVersion: 3,
        decision: 'approve',
        reason: null,
      }),
      'conflict',
    );

    const rev2AdminStep = resubmitted.steps.find((s) => s.revision === 2 && s.approverId === admin.userId)!;
    const rev2OwnerStep = resubmitted.steps.find((s) => s.revision === 2 && s.approverId === owner.userId)!;

    // Parallel approval step 1 keeps request pending until step 2 also approves.
    const partial = await json<WorkRequestRow>(
      await adminApi('POST', `/requests/${purchase.id}/decisions`, {
        stepId: rev2AdminStep.id,
        expectedVersion: 3,
        decision: 'approve',
        reason: null,
      }),
      200,
    );
    expect(partial).toMatchObject({ decisionStatus: 'pending', fulfillmentStatus: 'not_started', version: 4 });

    // Parallel approval step 2 transitions to approved + pending fulfillment (HUB-07).
    const decisionKey = Bun.randomUUIDv7();
    const decisionBody = {
      stepId: rev2OwnerStep.id,
      expectedVersion: 4,
      decision: 'approve',
      reason: 'Approved',
    };
    const approved = await json<WorkRequestRow>(
      await ownerApi('POST', `/requests/${purchase.id}/decisions`, decisionBody, decisionKey),
      200,
    );
    expect(approved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'pending',
      version: 5,
    });
    expect(approved.fulfillmentStepId).toBeTruthy();

    // Replay lost decision response (HUB-08): 200 and zero tasks created.
    expect(
      await json(await ownerApi('POST', `/requests/${purchase.id}/decisions`, decisionBody, decisionKey), 200),
    ).toEqual(approved);
    expect(await taskRowsForOrg(orgId)).toHaveLength(0);

    // Atomic fulfillment creates 1 task preserving reporter_id.
    const fulfillBody = {
      fulfillmentStepId: approved.fulfillmentStepId!,
      assigneeId: admin.userId,
      projectId: null,
      teamId: null,
      priority: 'high',
    };
    const fulfilled = await json<WorkRequestRow>(
      await ownerApi('POST', `/requests/${purchase.id}/fulfill`, fulfillBody, Bun.randomUUIDv7()),
      200,
    );
    expect(fulfilled).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentStatus: 'in_progress',
      hasResultAccess: true,
    });
    expect(fulfilled.resultItemId).toBeTruthy();

    // Retry fulfillment with a DIFFERENT Idempotency-Key for the same fulfillmentStepId creates zero duplicates (SYS-29).
    const retried = await json<WorkRequestRow>(
      await ownerApi('POST', `/requests/${purchase.id}/fulfill`, fulfillBody, Bun.randomUUIDv7()),
      200,
    );
    expect(retried.resultItemId).toBe(fulfilled.resultItemId);
    const createdTasks = await taskRowsForOrg(orgId);
    expect(createdTasks).toHaveLength(1);
    expect(createdTasks[0].reporter_id).toBe(member.userId);

    // Resolve confirms fulfillment completion.
    const resolved = await json<WorkRequestRow>(
      await ownerApi('POST', `/requests/${purchase.id}/resolve`, {
        expectedVersion: fulfilled.version,
        note: 'Laptop delivered',
      }),
      200,
    );
    expect(resolved).toMatchObject({ decisionStatus: 'approved', fulfillmentStatus: 'resolved' });

    // Permission recheck on replay: deactivating admin invalidates replay of admin's earlier decision key.
    const replayKey = Bun.randomUUIDv7();
    const checkReq = await json<WorkRequestRow>(
      await memberApi('POST', '/requests', {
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
      201,
    );
    const checkBody = {
      stepId: checkReq.steps[0].id,
      expectedVersion: 1,
      decision: 'approve',
      reason: null,
    };
    await json(await adminApi('POST', `/requests/${checkReq.id}/decisions`, checkBody, replayKey), 200);
    await deactivateInDb(target(), orgId, admin.userId);
    await expectErrorEnvelope(
      await adminApi('POST', `/requests/${checkReq.id}/decisions`, checkBody, replayKey),
      'unauthenticated',
    );
  });
});
