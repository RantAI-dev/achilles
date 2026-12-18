import { workFixtures } from './work-fixtures.ts';
import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { deactivateInDb, json, orgWithRoles, person, type Person } from './org-fixtures.ts';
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
  reporterId: string;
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
});
