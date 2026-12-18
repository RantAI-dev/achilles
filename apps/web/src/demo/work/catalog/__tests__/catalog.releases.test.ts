import { describe, expect, test } from 'bun:test';
import { createHarness, seedItem } from './harness';

interface Opp {
  id: string;
  stage: string;
  evidenceCount: number;
  requiredItemIds: string[];
  resolvedReleaseId: string | null;
  contributingReleaseIds: string[];
  version: number;
}
interface Release {
  id: string;
  status: string;
  version: number;
  itemIds: string[];
  featureIds: string[];
  snapshot: {
    items: { itemId: string; itemTitle: string; itemVersion: number }[];
    features: { featureId: string; featureName: string }[];
    decisions: { decisionId: string; title: string }[];
    opportunities: { opportunityId: string; wasResolved: boolean }[];
  } | null;
}
interface Review {
  releaseId: string;
  version: number;
  isReady: boolean;
  blockers: { kind: string; itemId: string | null }[];
  reviewToken: string | null;
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('work catalog demo: discovery and releases', () => {
  test('opportunities, evidence dedup and needs_relink recovery', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const guest = await h.person('guest', owner.orgId);
    const product = h.product(owner.orgId, owner.userId);
    const item = seedItem(h.store, owner.orgId, owner.userId, {
      key: 'WRK-1',
      title: 'Fix export',
      productIds: [product.id],
    });
    await expect(
      errorCode(
        await h.call('POST', `/v1/products/${product.id}/opportunities`, guest, {
          body: { problem: 'Guest cannot contribute' },
        }),
      ),
    ).resolves.toBe('not_found');
    const opp = await h.json<Opp>(
      await h.call('POST', `/v1/products/${product.id}/opportunities`, owner, {
        body: { problem: 'Customers cannot export reports', requiredItemIds: [item.id] },
      }),
      201,
    );
    expect(opp.stage).toBe('in_delivery');
    expect(opp.evidenceCount).toBe(0);
    await h.json(
      await h.call('POST', `/v1/opportunities/${opp.id}/evidence`, owner, {
        body: { sourceKind: 'manual', summary: 'Call note 1' },
      }),
      201,
    );
    await h.json(
      await h.call('POST', `/v1/opportunities/${opp.id}/evidence`, owner, {
        body: { sourceKind: 'manual', summary: 'Call note 2' },
      }),
      201,
    );
    await h.json(
      await h.call('POST', `/v1/opportunities/${opp.id}/evidence`, owner, {
        body: {
          sourceKind: 'chat',
          sourceId: 'msg-9001',
          senderLabel: 'Account team',
          summary: 'Requested CSV export',
        },
      }),
      201,
    );
    await expect(
      errorCode(
        await h.call('POST', `/v1/opportunities/${opp.id}/evidence`, owner, {
          body: { sourceKind: 'chat', sourceId: 'msg-9001', summary: 'Duplicate' },
        }),
      ),
    ).resolves.toBe('conflict');
    const evidence = await h.json<{ data: unknown[] }>(
      await h.call('GET', `/v1/opportunities/${opp.id}/evidence`, owner),
      200,
    );
    expect(evidence.data).toHaveLength(3);

    item.productIds = [];
    const degraded = await h.json<Opp>(await h.call('GET', `/v1/opportunities/${opp.id}`, owner), 200);
    expect(degraded.stage).toBe('needs_relink');
    expect(degraded.evidenceCount).toBe(3);
    item.productIds = [product.id];
    const recovered = await h.json<Opp>(await h.call('GET', `/v1/opportunities/${opp.id}`, owner), 200);
    expect(recovered.stage).toBe('in_delivery');
  });

  test('release review/confirm, stale token, idempotent replay, immutable snapshot and multi-release resolution', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const prodA = h.product(owner.orgId, owner.userId);
    const prodB = h.product(owner.orgId, owner.userId, { name: 'TokenHub' });
    const feat = await h.json<{ id: string; version: number }>(
      await h.call('POST', `/v1/products/${prodA.id}/features`, owner, {
        body: { name: 'Task Management', stage: 'live' },
      }),
      201,
    );
    const dec = await h.json<{ id: string }>(
      await h.call('POST', `/v1/features/${feat.id}/decisions`, owner, {
        body: { title: 'Freeze v1.8 contract', reason: 'Audit traceability', supersedesId: null },
      }),
      201,
    );
    const itemA = seedItem(h.store, owner.orgId, owner.userId, {
      key: 'WRK-10',
      title: 'Ship A',
      category: 'todo',
      featureIds: [feat.id],
    });
    const itemB = seedItem(h.store, owner.orgId, owner.userId, {
      key: 'WRK-11',
      title: 'Ship B',
      category: 'done',
      productIds: [prodA.id, prodB.id],
    });
    const opp = await h.json<Opp>(
      await h.call('POST', `/v1/products/${prodA.id}/opportunities`, owner, {
        body: { problem: 'Deliver A and B together', requiredItemIds: [itemA.id, itemB.id] },
      }),
      201,
    );
    const rel18 = await h.json<Release>(
      await h.call('POST', `/v1/products/${prodA.id}/releases`, owner, {
        body: {
          name: '1.8',
          ownerId: owner.userId,
          plannedOn: '2026-12-15',
          notes: 'First wave',
          itemIds: [itemA.id],
        },
      }),
      201,
    );
    expect(rel18).toMatchObject({ status: 'planned', version: 1 });
    const blocked = await h.json<Review>(
      await h.call('POST', `/v1/releases/${rel18.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    expect(blocked.isReady).toBe(false);
    expect(blocked.reviewToken).toBeNull();
    expect(blocked.blockers.some((b) => b.kind === 'not_done' && b.itemId === itemA.id)).toBe(true);

    itemA.category = 'done';
    itemA.version += 1;
    const ready = await h.json<Review>(
      await h.call('POST', `/v1/releases/${rel18.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    expect(ready.isReady).toBe(true);
    expect(ready.blockers).toEqual([]);
    expect(ready.reviewToken).toBeTruthy();

    itemA.title = 'Ship A updated';
    itemA.version += 1;
    await expect(
      errorCode(
        await h.call('POST', `/v1/releases/${rel18.id}/confirm`, owner, {
          body: { expectedVersion: 1, reviewToken: ready.reviewToken },
        }),
      ),
    ).resolves.toBe('conflict');
    const stillPlanned = await h.json<Release>(await h.call('GET', `/v1/releases/${rel18.id}`, owner), 200);
    expect(stillPlanned.status).toBe('planned');
    expect(stillPlanned.snapshot).toBeNull();

    const fresh = await h.json<Review>(
      await h.call('POST', `/v1/releases/${rel18.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    const confirmKey = Bun.randomUUIDv7();
    const confirmBody = { expectedVersion: 1, reviewToken: fresh.reviewToken };
    const confirmed = await h.json<Release>(
      await h.call('POST', `/v1/releases/${rel18.id}/confirm`, owner, {
        body: confirmBody,
        key: confirmKey,
      }),
      200,
    );
    expect(confirmed).toMatchObject({
      status: 'released',
      version: 2,
      itemIds: [itemA.id],
      featureIds: [feat.id],
    });
    expect(confirmed.snapshot?.decisions.map((row) => row.decisionId)).toContain(dec.id);
    const replayed = await h.json<Release>(
      await h.call('POST', `/v1/releases/${rel18.id}/confirm`, owner, {
        body: confirmBody,
        key: confirmKey,
      }),
      200,
    );
    expect(replayed).toEqual(confirmed);
    const actions = await h.store.contractFixtures().auditActions(owner.orgId);
    expect(actions.filter((action) => action === 'release.confirmed')).toHaveLength(1);
    await expect(
      errorCode(
        await h.call('PATCH', `/v1/releases/${rel18.id}`, owner, {
          body: { expectedVersion: 2, notes: 'Tamper' },
        }),
      ),
    ).resolves.toBe('conflict');
    await h.json(
      await h.call('PATCH', `/v1/features/${feat.id}`, owner, {
        body: { expectedVersion: feat.version, name: 'Work Engine' },
      }),
      200,
    );
    itemA.featureIds = [];
    const frozen = await h.json<Release>(await h.call('GET', `/v1/releases/${rel18.id}`, owner), 200);
    expect(frozen.snapshot?.features[0]?.featureName).toBe('Task Management');
    expect(frozen.snapshot?.items[0]?.itemTitle).toBe('Ship A updated');

    const relOther = await h.json<Release>(
      await h.call('POST', `/v1/products/${prodB.id}/releases`, owner, {
        body: { name: '1.0', ownerId: owner.userId, plannedOn: null, notes: '', itemIds: [itemB.id] },
      }),
      201,
    );
    const revOther = await h.json<Review>(
      await h.call('POST', `/v1/releases/${relOther.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    await h.json(
      await h.call('POST', `/v1/releases/${relOther.id}/confirm`, owner, {
        body: { expectedVersion: 1, reviewToken: revOther.reviewToken },
      }),
      200,
    );
    const partial = await h.json<Opp>(await h.call('GET', `/v1/opportunities/${opp.id}`, owner), 200);
    expect(partial.stage).toBe('in_delivery');
    expect(partial.resolvedReleaseId).toBeNull();
    expect(partial.contributingReleaseIds).toEqual([rel18.id]);

    const rel19 = await h.json<Release>(
      await h.call('POST', `/v1/products/${prodA.id}/releases`, owner, {
        body: {
          name: '1.9',
          ownerId: owner.userId,
          plannedOn: '2026-12-20',
          notes: 'Second wave',
          itemIds: [itemB.id],
        },
      }),
      201,
    );
    const rev19 = await h.json<Review>(
      await h.call('POST', `/v1/releases/${rel19.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    await h.json(
      await h.call('POST', `/v1/releases/${rel19.id}/confirm`, owner, {
        body: { expectedVersion: 1, reviewToken: rev19.reviewToken },
      }),
      200,
    );
    const done = await h.json<Opp>(await h.call('GET', `/v1/opportunities/${opp.id}`, owner), 200);
    expect(done.stage).toBe('released');
    expect(done.resolvedReleaseId).toBe(rel19.id);
    expect(done.contributingReleaseIds).toEqual([rel18.id, rel19.id]);
    await expect(
      errorCode(
        await h.call('PATCH', `/v1/opportunities/${opp.id}`, owner, {
          body: { expectedVersion: done.version, requiredItemIds: [itemA.id] },
        }),
      ),
    ).resolves.toBe('conflict');
  });

  test('release eligibility checks open children and blocked dependencies, and snapshot items respect live ACL', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const member = await h.person('member', owner.orgId);
    const product = h.product(owner.orgId, owner.userId);
    const project = h.project(owner.orgId, owner.userId);
    h.state(owner.orgId).projectLinks.set(project.id, [
      { productId: product.id, mode: 'all', itemIds: [] },
    ]);
    const blocker = seedItem(h.store, owner.orgId, owner.userId, {
      title: 'Blocker',
      category: 'in_progress',
      projectId: project.id,
    });
    const parent = seedItem(h.store, owner.orgId, owner.userId, {
      key: 'Q4L-1',
      title: 'Parent',
      category: 'done',
      projectId: project.id,
      blockedByIds: [blocker.id],
    });
    seedItem(h.store, owner.orgId, owner.userId, {
      title: 'Open child',
      category: 'todo',
      projectId: project.id,
      parentId: parent.id,
    });
    const release = await h.json<Release>(
      await h.call('POST', `/v1/products/${product.id}/releases`, owner, {
        body: { name: '2.0', ownerId: owner.userId, itemIds: [parent.id] },
      }),
      201,
    );
    const blocked = await h.json<Review>(
      await h.call('POST', `/v1/releases/${release.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    expect(blocked.blockers.map((row) => row.kind).sort()).toEqual(['blocked_dependency', 'open_child']);
    for (const child of h.state(owner.orgId).items.values()) {
      if (child.parentId === parent.id) child.category = 'done';
    }
    blocker.category = 'done';
    const ready = await h.json<Review>(
      await h.call('POST', `/v1/releases/${release.id}/review`, owner, { body: { expectedVersion: 1 } }),
      200,
    );
    expect(ready.isReady).toBe(true);
    await h.json(
      await h.call('POST', `/v1/releases/${release.id}/confirm`, owner, {
        body: { expectedVersion: 1, reviewToken: ready.reviewToken },
      }),
      200,
    );
    const ownerView = await h.json<Release>(await h.call('GET', `/v1/releases/${release.id}`, owner), 200);
    expect(ownerView.snapshot?.items.map((row) => row.itemId)).toEqual([parent.id]);
    const memberView = await h.json<Release>(await h.call('GET', `/v1/releases/${release.id}`, member), 200);
    expect(memberView.itemIds).toEqual([]);
    expect(memberView.snapshot?.items).toEqual([]);
    expect(memberView.snapshot?.features).toEqual([]);
    await expect(
      errorCode(
        await h.call('POST', `/v1/releases/${release.id}/confirm`, member, {
          body: { expectedVersion: 1, reviewToken: ready.reviewToken },
        }),
      ),
    ).resolves.toBe('permission_denied');
  });
});
