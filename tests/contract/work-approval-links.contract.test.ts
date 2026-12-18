import { workFixtures } from './work-fixtures.ts';
import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { createTeam, deactivateInDb, json, orgWithRoles, person, type Person } from './org-fixtures.ts';
import { newItem, newProduct, newProject, type WorkRow } from './work-v7-fixtures.ts';
import type { ContractTarget } from './harness.ts';
import { WEB_ORIGIN, freshIp } from './fixtures.ts';

setDefaultTimeout(30000);

interface ApprovalLink {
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
  requestNumber: string;
  serviceId: string;
  title?: string;
  reporterId: string;
  sourceId?: string | null;
  answers?: Record<string, unknown>;
  decisionStatus: string;
  fulfillmentMode: string;
  fulfillmentStatus: string;
  fulfillmentStepId: string | null;
  resultItemId: string | null;
  revision: number;
  version: number;
  steps: Array<{
    id: string;
    revision: number;
    name: string;
    approverId: string | null;
    status: string;
  }>;
}

interface DetailRow {
  id: string;
  category: string;
  isBlocked: boolean;
  version: number;
  capabilities: { canTransition: boolean };
}

interface ReviewRow {
  isReady: boolean;
  blockers: Array<{ kind: string; itemId: string | null }>;
  reviewToken: string | null;
}

interface ReleaseRow {
  id: string;
  status: string;
  version: number;
}

function call(
  target: ContractTarget,
  actor: Person,
  method: string,
  path: string,
  body?: unknown,
  key?: string | null,
) {
  const headers: Record<string, string> = {
    'x-forwarded-for': freshIp(),
    origin: WEB_ORIGIN,
    cookie: 'achilles_session=' + actor.cookie,
    'content-type': 'application/json',
  };
  if (method !== 'GET' && key !== null) {
    headers['idempotency-key'] = key ?? Bun.randomUUIDv7();
  }
  return target.fetch('/v1' + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describeContract('tasks', (target) => {
  const { taskRowsForOrg } = workFixtures(target);

  test('approval request links canonical request step/revision, validates ACL/version/key, and gates readiness and release hashes', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), owner, method, path, body, key);
    const memberApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), member, method, path, body, key);
    const outsider = await person(target(), 'owner');

    const item = await json<WorkRow & DetailRow>(
      await memberApi('POST', '/work-items', newItem(member.userId)),
      201,
    );

    // Idempotency-Key is required; guest is denied; outsider is hidden; stale version conflicts.
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }, null),
      'invalid_request',
    );
    // Guest cannot read a member's unscoped item (404); on a readable item a guest is denied (403).
    await expectErrorEnvelope(
      await call(target(), guest, 'POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }),
      'not_found',
    );
    const guestItem = await json<WorkRow>(
      await ownerApi('POST', '/work-items', { ...newItem(guest.userId) }),
      201,
    );
    await expectErrorEnvelope(
      await call(target(), guest, 'POST', `/work-items/${guestItem.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await call(target(), outsider, 'POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }),
      'not_found',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
        sourceKind: 'approved',
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: '0193b2c4-7a1e-7c3f-9d2a-5e8f1b6c4fff',
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: guest.userId,
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 99,
        approverId: owner.userId,
      }),
      'conflict',
    );
    expect((await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200)).version).toBe(1);

    const createBody = {
      expectedVersion: 1,
      approverId: owner.userId,
      title: 'Approve launch pricing',
      description: 'Confirm annual pricing before launch.',
      stepName: 'Finance approval',
    };
    const createKey = Bun.randomUUIDv7();
    const link = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, createBody, createKey),
      201,
    );
    expectCamelCaseKeys(link);
    expect(link).toMatchObject({
      itemId: item.id,
      approverId: owner.userId,
      stepName: 'Finance approval',
      revision: 1,
      status: 'pending',
      decidedBy: null,
      decidedAt: null,
      reason: null,
      version: 1,
      itemVersion: 2,
    });
    expect(link.requestNumber).toMatch(/^REQ-\d+$/);
    expect(link.stepId).toBeTruthy();

    // Same key + body replays; same key with another body conflicts; list has one link.
    expect(await json(await memberApi(
      'POST', `/work-items/${item.id}/approval-requests`, createBody, createKey,
    ), 201)).toEqual(link);
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        ...createBody,
        stepName: 'Other step',
      }, createKey),
      'conflict',
    );
    const listed = await json<{ data: ApprovalLink[]; nextCursor: string | null }>(
      await memberApi('GET', `/work-items/${item.id}/approval-requests`),
      200,
    );
    expect(listed).toEqual({ data: [link], nextCursor: null });

    const request = await json<RequestRow>(
      await memberApi('GET', `/requests/${link.requestId}`),
      200,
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
      id: link.stepId,
      revision: 1,
      approverId: owner.userId,
      status: 'pending',
    });

    // Pending approval blocks transitions and completion, while ordinary edits still work.
    for (const category of ['in_progress', 'in_review', 'done']) {
      await expectErrorEnvelope(
        await memberApi('POST', `/work-items/${item.id}/transition`, {
          expectedVersion: 2,
          category,
        }),
        'conflict',
      );
    }
    const patched = await json<DetailRow>(
      await memberApi('PATCH', `/work-items/${item.id}`, {
        expectedVersion: 2,
        changes: { description: 'Updated while waiting' },
      }),
      200,
    );
    expect(patched).toMatchObject({ version: 3, isBlocked: true, capabilities: { canTransition: false } });

    // Release readiness reports the pending approval blocker and issues no token.
    const product = await json<WorkRow>(
      await ownerApi('POST', '/products', newProduct(owner.userId)),
      201,
    );
    const linked = await json<DetailRow>(
      await memberApi('PUT', `/work-items/${item.id}/links`, {
        expectedVersion: 3,
        productIds: [product.id],
        featureIds: [],
        blockedByIds: [],
        relatedIds: [],
        duplicateOfId: null,
      }),
      200,
    );
    expect(linked.version).toBe(4);
    const release = await json<ReleaseRow>(
      await ownerApi('POST', `/products/${product.id}/releases`, {
        name: 'Approval gate release',
        ownerId: owner.userId,
        plannedOn: '2026-12-20',
        notes: 'Gate test',
        itemIds: [item.id],
      }),
      201,
    );
    const blockedReview = await json<ReviewRow>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(blockedReview.isReady).toBe(false);
    expect(blockedReview.reviewToken).toBeNull();
    expect(blockedReview.blockers.some((b) => b.kind === 'blocked_approval' && b.itemId === item.id)).toBe(true);

    // Reporter cannot decide their own request; approver can approve.
    const decisionPath = `/requests/${link.requestId}/decisions`;
    await expectErrorEnvelope(
      await memberApi('POST', decisionPath, {
        stepId: link.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: null,
      }),
      'permission_denied',
    );
    const approved = await json<RequestRow>(
      await ownerApi('POST', decisionPath, {
        stepId: link.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'Pricing confirmed',
      }),
      200,
    );
    expect(approved).toMatchObject({
      decisionStatus: 'approved',
      fulfillmentMode: 'none',
      fulfillmentStatus: 'resolved',
      fulfillmentStepId: null,
      resultItemId: null,
      version: 2,
    });
    const firstTasks = await taskRowsForOrg(orgId);
    expect(firstTasks.map(row => row.id).sort()).toEqual([item.id, guestItem.id].sort());

    // No fulfillment task can be created for an approval request.
    await expectErrorEnvelope(
      await ownerApi('POST', `/requests/${link.requestId}/fulfill`, {
        fulfillmentStepId: Bun.randomUUIDv7(),
        assigneeId: owner.userId,
        projectId: null,
        teamId: null,
        priority: null,
      }),
      'conflict',
    );
    expect(await taskRowsForOrg(orgId)).toEqual(firstTasks);

    const unblocked = await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200);
    expect(unblocked).toMatchObject({ version: 5, isBlocked: false });
    const approvedLinks = await json<{ data: ApprovalLink[] }>(
      await memberApi('GET', `/work-items/${item.id}/approval-requests`),
      200,
    );
    expect(approvedLinks.data[0]).toMatchObject({
      status: 'approved',
      decidedBy: owner.userId,
      reason: 'Pricing confirmed',
      revision: 1,
    });

    const done = await json<DetailRow>(
      await memberApi('POST', `/work-items/${item.id}/transition`, {
        expectedVersion: 5,
        category: 'done',
      }),
      200,
    );
    expect(done).toMatchObject({ category: 'done', version: 6, isBlocked: false });

    // Review is ready and the token binds the approval projection hash.
    const readyReview = await json<ReviewRow>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(readyReview.isReady).toBe(true);
    expect(readyReview.reviewToken).toBeTruthy();

    // A new pending gate after done changes the scope hash and rejects the earlier review token.
    await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 6,
        approverId: owner.userId,
        stepName: 'Second gate',
      }),
      201,
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/releases/${release.id}/confirm`, {
        expectedVersion: 1,
        reviewToken: readyReview.reviewToken,
      }),
      'conflict',
    );
    const reblocked = await json<ReviewRow>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(reblocked.isReady).toBe(false);
    expect(reblocked.reviewToken).toBeNull();
    expect(reblocked.blockers.some((b) => b.kind === 'blocked_approval')).toBe(true);

    // Stale or repeated decisions never unblock the wrong revision.
    await expectErrorEnvelope(
      await ownerApi('POST', decisionPath, {
        stepId: link.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'Repeated stale decision',
      }),
      'conflict',
    );
    const actions = await target().fixtures.auditActions(orgId);
    expect(actions.filter((a) => a === 'work.item_approval_requested')).toHaveLength(2);
    expect(actions.filter((a) => a === 'work.item_approval_decided')).toHaveLength(1);
    // Inactive approver is rejected.
    await deactivateInDb(target(), orgId, admin.userId);
    const other = await json<WorkRow>(
      await memberApi('POST', '/work-items', newItem(member.userId)),
      201,
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${other.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: admin.userId,
      }),
      'invalid_request',
    );
  });

  test('request changes and resubmission block stale revisions; explicit Approval transitions only on valid decisions', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const ownerApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), owner, method, path, body, key);
    const memberApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), member, method, path, body, key);

    const item = await json<DetailRow & WorkRow>(
      await memberApi('POST', '/work-items', { ...newItem(member.userId), typeKey: 'approval' }),
      201,
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/transition`, {
        expectedVersion: 1,
        category: 'done',
      }),
      'conflict',
    );
    const link = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
        stepName: 'Legal approval',
      }),
      201,
    );
    const decisionPath = `/requests/${link.requestId}/decisions`;
    const changed = await json<RequestRow>(
      await ownerApi('POST', decisionPath, {
        stepId: link.stepId,
        expectedVersion: 1,
        decision: 'request_changes',
        reason: 'Attach legal note',
      }),
      200,
    );
    expect(changed).toMatchObject({ decisionStatus: 'changes_requested', version: 2 });
    const afterChanges = await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200);
    expect(afterChanges).toMatchObject({ category: 'in_progress', version: 3, isBlocked: true });

    const resubmitted = await json<RequestRow>(
      await memberApi('POST', `/requests/${link.requestId}/resubmit`, {
        expectedVersion: 2,
        revisionNote: 'Legal note attached',
        answers: { note: 'Attached' },
      }),
      200,
    );
    expect(resubmitted).toMatchObject({ decisionStatus: 'pending', revision: 2, version: 3 });
    const rev2Step = resubmitted.steps.find(
      (step) => step.revision === 2 && step.approverId === owner.userId,
    );
    expect(rev2Step?.id).toBeTruthy();
    expect(rev2Step!.id).not.toBe(link.stepId);

    const afterResubmit = await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200);
    expect(afterResubmit).toMatchObject({ version: 4, isBlocked: true });
    const rev2Links = await json<{ data: ApprovalLink[] }>(
      await memberApi('GET', `/work-items/${item.id}/approval-requests`),
      200,
    );
    expect(rev2Links.data[0]).toMatchObject({
      status: 'pending',
      revision: 2,
      stepId: rev2Step!.id,
    });

    // Revision 1 step cannot decide revision 2.
    await expectErrorEnvelope(
      await ownerApi('POST', decisionPath, {
        stepId: link.stepId,
        expectedVersion: 3,
        decision: 'approve',
        reason: null,
      }),
      'conflict',
    );
    expect((await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200)).version).toBe(4);

    const approveKey = Bun.randomUUIDv7();
    const approveBody = {
      stepId: rev2Step!.id,
      expectedVersion: 3,
      decision: 'approve',
      reason: 'Legal approved',
    };
    const approved = await json<RequestRow>(
      await ownerApi('POST', decisionPath, approveBody, approveKey),
      200,
    );
    expect(approved).toMatchObject({ decisionStatus: 'approved', version: 4 });
    const finalItem = await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200);
    expect(finalItem).toMatchObject({ category: 'done', version: 5, isBlocked: false });

    // Replay with the same key is identical; a repeated/stale decision changes nothing.
    expect(await json(await ownerApi('POST', decisionPath, approveBody, approveKey), 200)).toEqual(approved);
    await expectErrorEnvelope(
      await ownerApi('POST', decisionPath, { ...approveBody, reason: 'Again' }),
      'conflict',
    );
    expect((await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200)).version).toBe(5);
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/transition`, {
        expectedVersion: 5,
        category: 'todo',
      }),
      'conflict',
    );
    const actions = await target().fixtures.auditActions(orgId);
    expect(actions.filter((a) => a === 'work.item_approval_decided')).toHaveLength(2);
    expect(actions.filter((a) => a === 'work.item_approval_resubmitted')).toHaveLength(1);
  });

  test('declined gates stay blocking and private-project approver ACL is enforced', async () => {
    const { owner, admin, member } = await orgWithRoles(target());
    const ownerApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), owner, method, path, body, key);
    const memberApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), member, method, path, body, key);

    // A private-project item cannot nominate an approver who cannot read that project.
    const privateProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'PRV',
        name: 'Private approval project',
        visibility: 'private',
      }),
      201,
    );
    const privateItem = await json<WorkRow>(
      await ownerApi('POST', '/work-items', {
        ...newItem(owner.userId),
        projectId: privateProject.id,
      }),
      201,
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/work-items/${privateItem.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: member.userId,
      }),
      'invalid_request',
    );

    const item = await json<WorkRow>(
      await memberApi('POST', '/work-items', newItem(member.userId)),
      201,
    );
    const link = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }),
      201,
    );
    const declined = await json<RequestRow>(
      await ownerApi('POST', `/requests/${link.requestId}/decisions`, {
        stepId: link.stepId,
        expectedVersion: 1,
        decision: 'decline',
        reason: 'Not approved',
      }),
      200,
    );
    expect(declined).toMatchObject({
      decisionStatus: 'declined',
      fulfillmentStatus: 'cancelled',
      fulfillmentMode: 'none',
    });
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/transition`, {
        expectedVersion: 2,
        category: 'done',
      }),
      'conflict',
    );
    const links = await json<{ data: ApprovalLink[] }>(
      await memberApi('GET', `/work-items/${item.id}/approval-requests`),
      200,
    );
    expect(links.data[0]).toMatchObject({
      status: 'declined',
      decidedBy: owner.userId,
      reason: 'Not approved',
    });
    const outsider = await person(target(), 'owner');
    await expectErrorEnvelope(
      await call(target(), outsider, 'GET', `/work-items/${item.id}/approval-requests`),
      'not_found',
    );
    expect(admin.userId).toBeTruthy();
  });

  test('self-nomination is rejected before writes and approval requests require source item access plus request ACL', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const approver = await person(target(), 'member', orgId);
    const teamLead = await person(target(), 'member', orgId);
    const teamMember = await person(target(), 'member', orgId);
    const otherLead = await person(target(), 'member', orgId);
    const ownerApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), owner, method, path, body, key);
    const memberApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), member, method, path, body, key);
    const approverApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), approver, method, path, body, key);

    const item = await json<WorkRow & DetailRow>(
      await memberApi('POST', '/work-items', newItem(member.userId)),
      201,
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: member.userId,
      }),
      'invalid_request',
    );
    expect((await json<DetailRow>(await memberApi('GET', `/work-items/${item.id}`), 200)).version).toBe(1);
    expect(
      await json<{ data: ApprovalLink[]; nextCursor: string | null }>(
        await memberApi('GET', `/work-items/${item.id}/approval-requests`),
        200,
      ),
    ).toEqual({ data: [], nextCursor: null });
    const untouchedHistory = await json<{ data: Array<{ event: string }> }>(
      await memberApi('GET', `/work-items/${item.id}/history`),
      200,
    );
    expect(untouchedHistory.data.some((entry) => entry.event.startsWith('approval_'))).toBe(false);
    expect((await target().fixtures.auditActions(orgId)).filter((a) => a === 'work.item_approval_requested')).toHaveLength(0);
    expect((await memberApi('GET', `/work-items/${item.id}`)).status).toBe(200);

    const selfNominationKey = Bun.randomUUIDv7();
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: member.userId,
      }, selfNominationKey),
      'invalid_request',
    );
    expect(
      await json<{ data: ApprovalLink[] }>(
        await memberApi('GET', `/work-items/${item.id}/approval-requests`),
        200,
      ),
    ).toEqual({ data: [], nextCursor: null });

    const project = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'ACL',
        name: 'Approval ACL project',
        visibility: 'private',
        memberIds: [member.userId, approver.userId],
      }),
      201,
    );
    const projectItem = await json<WorkRow>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        projectId: project.id,
      }),
      201,
    );
    const projectLink = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${projectItem.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: approver.userId,
      }),
      201,
    );
    expect((await approverApi('GET', `/requests/${projectLink.requestId}`)).status).toBe(200);
    expect(
      await json<{ data: ApprovalLink[] }>(
        await approverApi('GET', `/work-items/${projectItem.id}/approval-requests`),
        200,
      ),
    ).toMatchObject({ data: [{ id: projectLink.id }] });

    // Revoking the approver's private-project membership removes both item and request access.
    await json(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 1,
        changes: { memberIds: [member.userId] },
      }),
      200,
    );
    await expectErrorEnvelope(await approverApi('GET', `/requests/${projectLink.requestId}`), 'not_found');
    await expectErrorEnvelope(await approverApi('GET', `/work-requests/${projectLink.requestId}`), 'not_found');
    await expectErrorEnvelope(await approverApi('GET', `/work-items/${projectItem.id}/approval-requests`), 'not_found');
    const revokedList = await json<{ data: RequestRow[] }>(
      await approverApi('GET', '/requests?queue=approvals'),
      200,
    );
    expect(revokedList.data.some((row) => row.id === projectLink.requestId)).toBe(false);
    await expectErrorEnvelope(
      await approverApi('POST', `/requests/${projectLink.requestId}/decisions`, {
        stepId: projectLink.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: null,
      }),
      'not_found',
    );
    const stillPending = await json<RequestRow>(
      await memberApi('GET', `/requests/${projectLink.requestId}`),
      200,
    );
    expect(stillPending).toMatchObject({
      decisionStatus: 'pending',
      version: 1,
      title: 'Review onboarding copy',
    });
    expect(stillPending.sourceId).toBe(projectItem.id);
    expect(stillPending.answers).toMatchObject({ workItemId: projectItem.id });
    expect((await ownerApi('GET', `/requests/${projectLink.requestId}`)).status).toBe(200);

    // Destination-team members, destination leads, and unrelated team leads inherit no visibility.
    const team = await createTeam(target(), owner, {
      leadId: teamLead.userId,
      memberIds: [teamLead.userId, teamMember.userId, member.userId],
    });
    const teamItem = await json<WorkRow>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        teamId: team.id,
      }),
      201,
    );
    const teamLink = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${teamItem.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }),
      201,
    );
    await expectErrorEnvelope(
      await call(target(), teamMember, 'GET', `/requests/${teamLink.requestId}`),
      'not_found',
    );
    await expectErrorEnvelope(
      await call(target(), teamLead, 'GET', `/requests/${teamLink.requestId}`),
      'not_found',
    );
    const teamLeadRequests = await json<{ data: RequestRow[] }>(
      await call(target(), teamLead, 'GET', '/requests'),
      200,
    );
    expect(teamLeadRequests.data.some((row) => row.id === teamLink.requestId)).toBe(false);
    expect(
      await json<{ data: ApprovalLink[]; nextCursor: string | null }>(
        await call(target(), teamLead, 'GET', `/work-items/${teamItem.id}/approval-requests`),
        200,
      ),
    ).toEqual({ data: [], nextCursor: null });
    expect(
      (await json<DetailRow>(await call(target(), teamLead, 'GET', `/work-items/${teamItem.id}`), 200)).isBlocked,
    ).toBe(true);

    await createTeam(target(), owner, { leadId: otherLead.userId, memberIds: [otherLead.userId] });
    const generalItem = await json<WorkRow>(
      await memberApi('POST', '/work-items', newItem(member.userId)),
      201,
    );
    const generalLink = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${generalItem.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
      }),
      201,
    );
    await expectErrorEnvelope(
      await call(target(), otherLead, 'GET', `/requests/${generalLink.requestId}`),
      'not_found',
    );
    await expectErrorEnvelope(
      await call(target(), otherLead, 'POST', `/requests/${generalLink.requestId}/decisions`, {
        stepId: generalLink.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: null,
      }),
      'not_found',
    );

    // Replaying the creator's receipt after losing the item still returns not_found, not cached metadata.
    const replayKey = Bun.randomUUIDv7();
    const replayItem = await json<WorkRow>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        projectId: project.id,
      }),
      201,
    );
    const replayBody = {
      expectedVersion: 1,
      approverId: owner.userId,
      title: 'Replay should hide after revocation',
      description: 'Private replay metadata',
    };
    const replayLink = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${replayItem.id}/approval-requests`, replayBody, replayKey),
      201,
    );
    expect(replayLink.id).toBeTruthy();
    await json(
      await ownerApi('PATCH', `/projects/${project.id}`, {
        expectedVersion: 2,
        changes: { memberIds: [owner.userId] },
      }),
      200,
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${replayItem.id}/approval-requests`, replayBody, replayKey),
      'not_found',
    );
  });

  test('item readers outside Requests ACL get hidden approval links, safe blockers, and redacted history', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const lead = await person(target(), 'member', orgId);
    const teammate = await person(target(), 'member', orgId);
    const memberApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), member, method, path, body, key);
    const ownerApi = (method: string, path: string, body?: unknown, key?: string | null) =>
      call(target(), owner, method, path, body, key);
    const team = await createTeam(target(), owner, {
      leadId: lead.userId,
      memberIds: [lead.userId, teammate.userId, member.userId],
    });
    const item = await json<WorkRow & DetailRow>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        teamId: team.id,
        title: 'Secret launch pricing',
      }),
      201,
    );
    const link = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: 1,
        approverId: owner.userId,
        title: 'Private approval title',
        description: 'Private approval description',
      }),
      201,
    );
    expect(
      await json<{ data: ApprovalLink[] }>(
        await memberApi('GET', `/work-items/${item.id}/approval-requests`),
        200,
      ),
    ).toMatchObject({ data: [{ id: link.id, requestNumber: link.requestNumber, approverId: owner.userId }] });
    expect((await memberApi('GET', `/requests/${link.requestId}`)).status).toBe(200);

    // The team lead reads the item, but not the backing request or approval link.
    const leadItem = await json<DetailRow>(await call(target(), lead, 'GET', `/work-items/${item.id}`), 200);
    expect(leadItem).toMatchObject({ isBlocked: true });
    expect(
      await json<{ data: ApprovalLink[]; nextCursor: string | null }>(
        await call(target(), lead, 'GET', `/work-items/${item.id}/approval-requests`),
        200,
      ),
    ).toEqual({ data: [], nextCursor: null });
    await expectErrorEnvelope(await call(target(), lead, 'GET', `/requests/${link.requestId}`), 'not_found');
    await expectErrorEnvelope(
      await call(target(), teammate, 'POST', `/work-items/${item.id}/approval-requests`, {
        expectedVersion: item.version,
        approverId: owner.userId,
      }),
      'not_found',
    );

    await json(
      await ownerApi('POST', `/requests/${link.requestId}/decisions`, {
        stepId: link.stepId,
        expectedVersion: 1,
        decision: 'request_changes',
        reason: 'Private legal note',
      }),
      200,
    );
    expect(
      await json<{ data: ApprovalLink[] }>(
        await memberApi('GET', `/work-items/${item.id}/approval-requests`),
        200,
      ),
    ).toMatchObject({ data: [{ status: 'changes_requested', reason: 'Private legal note' }] });

    const resubmitted = await json<RequestRow>(
      await memberApi('POST', `/requests/${link.requestId}/resubmit`, {
        expectedVersion: 2,
        revisionNote: 'Private resubmit note',
        answers: null,
      }),
      200,
    );
    const rev2Step = resubmitted.steps.find(
      (step) => step.revision === 2 && step.approverId === owner.userId,
    )!;
    await json(
      await ownerApi('POST', `/requests/${link.requestId}/decisions`, {
        stepId: rev2Step.id,
        expectedVersion: 3,
        decision: 'approve',
        reason: 'Private approval note',
      }),
      200,
    );

    const leadHistory = await json<{ data: Array<{ event: string; reason: string | null }> }>(
      await call(target(), lead, 'GET', `/work-items/${item.id}/history`),
      200,
    );
    const leadHistoryText = JSON.stringify(leadHistory);
    for (const secret of ['Private legal note', 'Private resubmit note', 'Private approval note']) {
      expect(leadHistoryText).not.toContain(secret);
    }
    expect(leadHistory.data.some((entry) => entry.event === 'approval_decided' && entry.reason === null)).toBe(true);
    expect(leadHistory.data.some((entry) => entry.event === 'approval_resubmitted' && entry.reason === null)).toBe(true);

    const memberHistory = await json<{ data: Array<{ event: string; reason: string | null }> }>(
      await memberApi('GET', `/work-items/${item.id}/history`),
      200,
    );
    const memberHistoryText = JSON.stringify(memberHistory);
    expect(memberHistoryText).toContain('Private legal note');
    expect(memberHistoryText).toContain('Private resubmit note');
    expect(memberHistoryText).toContain('Private approval note');
    expect((await json<DetailRow>(await call(target(), lead, 'GET', `/work-items/${item.id}`), 200)).isBlocked).toBe(false);

    // Direct creation of the internal work_approval service remains rejected before writes.
    await expectErrorEnvelope(
      await memberApi('POST', '/requests', {
        serviceId: 'work_approval',
        formVersion: 1,
        title: 'Spoofed work approval',
        description: '',
        answers: {},
        projectId: null,
        destinationTeamId: null,
        priority: 'medium',
        sourceKind: null,
        sourceId: null,
        approvers: null,
      }),
      'invalid_request',
    );
  });
});
