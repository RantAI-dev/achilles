import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, type Person } from './org-fixtures.ts';
import { newItem, newProduct, workApi, type WorkRow } from './work-v7-fixtures.ts';
import type { ContractTarget } from './harness.ts';

setDefaultTimeout(30000);

interface ItemDetail extends WorkRow {
  title: string;
  category: string;
  isBlocked: boolean;
  parentId: string | null;
  version: number;
}

interface ApprovalLink {
  id: string;
  itemId: string;
  requestId: string;
  stepId: string;
  status: string;
}

interface RequestRow {
  id: string;
  decisionStatus: string;
  version: number;
}

interface BlockedReview {
  releaseId: string;
  version: number;
  isReady: boolean;
  blockers: Array<{ kind: string; itemId: string | null; message: string }>;
  reviewToken: string | null;
}

interface ReleaseRow {
  id: string;
  status: string;
  version: number;
  itemIds: string[];
  snapshot: { items: Array<{ itemId: string }> } | null;
}

function apiFor(target: ContractTarget, actor: Person) {
  return workApi(target, actor);
}

describeContract('tasks', (target) => {
  test('descendant gates block completion and release until a distinct approver resolves them, and stale tokens reject', async () => {
    const { owner, admin, member } = await orgWithRoles(target());
    const ownerApi = apiFor(target(), owner);
    const adminApi = apiFor(target(), admin);
    const memberApi = apiFor(target(), member);

    const product = await json<WorkRow>(
      await ownerApi('POST', '/products', newProduct(owner.userId)),
      201,
    );
    const productIds = [product.id];
    const parent = await json<ItemDetail>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        title: 'Release parent T',
        productIds,
      }),
      201,
    );
    const child = await json<ItemDetail>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        title: 'Release child C',
        parentId: parent.id,
        productIds,
      }),
      201,
    );
    const grandchild = await json<ItemDetail>(
      await memberApi('POST', '/work-items', {
        ...newItem(member.userId),
        title: 'Release grandchild G',
        parentId: child.id,
        productIds,
      }),
      201,
    );

    const doneGrandchild = await json<ItemDetail>(
      await memberApi('POST', `/work-items/${grandchild.id}/transition`, {
        expectedVersion: grandchild.version,
        category: 'done',
      }),
      200,
    );
    expect(doneGrandchild.category).toBe('done');

    // A pending approval gate added to the completed grandchild must block C and T completions.
    const firstGate = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${grandchild.id}/approval-requests`, {
        expectedVersion: doneGrandchild.version,
        approverId: admin.userId,
        stepName: 'Grandchild launch approval',
      }),
      201,
    );
    expect(firstGate).toMatchObject({ itemId: grandchild.id, status: 'pending' });

    const blockedChild = await json<ItemDetail>(
      await memberApi('GET', `/work-items/${child.id}`),
      200,
    );
    const blockedParent = await json<ItemDetail>(
      await memberApi('GET', `/work-items/${parent.id}`),
      200,
    );
    expect(blockedChild.isBlocked).toBe(true);
    expect(blockedParent.isBlocked).toBe(true);
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${child.id}/transition`, {
        expectedVersion: blockedChild.version,
        category: 'done',
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/work-items/${parent.id}/transition`, {
        expectedVersion: blockedParent.version,
        category: 'done',
      }),
      'conflict',
    );

    const release = await json<ReleaseRow>(
      await ownerApi('POST', `/products/${product.id}/releases`, {
        name: '1.0',
        ownerId: owner.userId,
        plannedOn: '2026-12-20',
        notes: 'Descendant gate release',
        itemIds: [parent.id],
      }),
      201,
    );

    // Non-managing members are denied both review and confirm before any token is considered.
    await expectErrorEnvelope(
      await memberApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await memberApi('POST', `/releases/${release.id}/confirm`, {
        expectedVersion: 1,
        reviewToken: 'rev_not_a_token',
      }),
      'permission_denied',
    );

    const blockedReview = await json<BlockedReview>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(blockedReview.isReady).toBe(false);
    expect(blockedReview.reviewToken).toBeNull();
    expect(
      blockedReview.blockers.some(
        (blocker) => blocker.kind === 'blocked_approval' && blocker.itemId === parent.id,
      ),
    ).toBe(true);
    // Descendant blocker output names only the readable release row, never hidden descendant ids.
    expect(
      blockedReview.blockers.every(
        (blocker) => blocker.itemId === null || blocker.itemId === parent.id,
      ),
    ).toBe(true);

    // The reporter cannot approve their own gate; the distinct admin approver can.
    await expectErrorEnvelope(
      await memberApi('POST', `/requests/${firstGate.requestId}/decisions`, {
        stepId: firstGate.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: null,
      }),
      'permission_denied',
    );
    const firstApproved = await json<RequestRow>(
      await adminApi('POST', `/requests/${firstGate.requestId}/decisions`, {
        stepId: firstGate.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'First gate approved',
      }),
      200,
    );
    expect(firstApproved.decisionStatus).toBe('approved');

    const readyChild = await json<ItemDetail>(
      await memberApi('GET', `/work-items/${child.id}`),
      200,
    );
    expect(readyChild.isBlocked).toBe(false);
    await json(
      await memberApi('POST', `/work-items/${child.id}/transition`, {
        expectedVersion: readyChild.version,
        category: 'done',
      }),
      200,
    );
    const readyParent = await json<ItemDetail>(
      await memberApi('GET', `/work-items/${parent.id}`),
      200,
    );
    expect(readyParent.isBlocked).toBe(false);
    await json(
      await memberApi('POST', `/work-items/${parent.id}/transition`, {
        expectedVersion: readyParent.version,
        category: 'done',
      }),
      200,
    );

    const readyReview = await json<BlockedReview>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(readyReview.isReady).toBe(true);
    expect(readyReview.blockers).toEqual([]);
    expect(readyReview.reviewToken).toBeTruthy();

    // A new gate added after completion changes readiness and invalidates the earlier token.
    const grandchildNow = await json<ItemDetail>(
      await memberApi('GET', `/work-items/${grandchild.id}`),
      200,
    );
    const secondGate = await json<ApprovalLink>(
      await memberApi('POST', `/work-items/${grandchild.id}/approval-requests`, {
        expectedVersion: grandchildNow.version,
        approverId: admin.userId,
        stepName: 'Post-completion grandchild gate',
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
    const stillPlanned = await json<ReleaseRow>(
      await ownerApi('GET', `/releases/${release.id}`),
      200,
    );
    expect(stillPlanned).toMatchObject({ status: 'planned', snapshot: null });

    const reblockedReview = await json<BlockedReview>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(reblockedReview.isReady).toBe(false);
    expect(reblockedReview.reviewToken).toBeNull();
    expect(
      reblockedReview.blockers.some(
        (blocker) => blocker.kind === 'blocked_approval' && blocker.itemId === parent.id,
      ),
    ).toBe(true);

    const secondApproved = await json<RequestRow>(
      await adminApi('POST', `/requests/${secondGate.requestId}/decisions`, {
        stepId: secondGate.stepId,
        expectedVersion: 1,
        decision: 'approve',
        reason: 'Second gate approved',
      }),
      200,
    );
    expect(secondApproved.decisionStatus).toBe('approved');

    const finalReview = await json<BlockedReview>(
      await ownerApi('POST', `/releases/${release.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(finalReview.isReady).toBe(true);
    expect(finalReview.reviewToken).toBeTruthy();
    const confirmed = await json<ReleaseRow>(
      await ownerApi('POST', `/releases/${release.id}/confirm`, {
        expectedVersion: 1,
        reviewToken: finalReview.reviewToken,
      }),
      200,
    );
    expect(confirmed).toMatchObject({ status: 'released', version: 2, itemIds: [parent.id] });
    expect(confirmed.snapshot?.items.map((item) => item.itemId)).toEqual([parent.id]);
  });
});
