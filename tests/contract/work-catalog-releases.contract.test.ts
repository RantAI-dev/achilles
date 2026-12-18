import { SQL } from 'bun';
import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person } from './org-fixtures.ts';
import { newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

let db: SQL | undefined;
function sql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is unset.');
  db ??= new SQL(url);
  return db;
}

async function seedTask(
  orgId: string,
  actorId: string,
  opts: { key: string; title: string; category?: string; projectId?: string | null },
) {
  const id = Bun.randomUUIDv7();
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe(
      `INSERT INTO tasks(id, org_id, key, title, type_key, category, priority, project_id, assignee_id, reporter_id)
       VALUES($1, $2, $3, $4, 'task', $5, 'medium', $6, $7, $7)`,
      [id, orgId, opts.key, opts.title, opts.category ?? 'todo', opts.projectId ?? null, actorId],
    );
  });
  return id;
}

async function linkWorkProduct(orgId: string, itemId: string, productId: string) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe(
      'INSERT INTO work_products(id, org_id, item_id, product_id) VALUES($1, $2, $3, $4)',
      [Bun.randomUUIDv7(), orgId, itemId, productId],
    );
  });
}

async function unlinkWorkProduct(orgId: string, itemId: string, productId: string) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe('DELETE FROM work_products WHERE org_id=$1 AND item_id=$2 AND product_id=$3', [
      orgId,
      itemId,
      productId,
    ]);
  });
}

async function linkWorkFeature(orgId: string, itemId: string, featureId: string) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe(
      'INSERT INTO work_features(id, org_id, item_id, feature_id) VALUES($1, $2, $3, $4)',
      [Bun.randomUUIDv7(), orgId, itemId, featureId],
    );
  });
}

async function unlinkWorkFeature(orgId: string, itemId: string, featureId: string) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe('DELETE FROM work_features WHERE org_id=$1 AND item_id=$2 AND feature_id=$3', [
      orgId,
      itemId,
      featureId,
    ]);
  });
}

async function mutateTask(orgId: string, itemId: string, change: { title?: string; category?: string }) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    if (change.title !== undefined && change.category !== undefined) {
      await tx.unsafe(
        'UPDATE tasks SET title=$3, category=$4, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
        [orgId, itemId, change.title, change.category],
      );
    } else if (change.title !== undefined) {
      await tx.unsafe(
        'UPDATE tasks SET title=$3, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
        [orgId, itemId, change.title],
      );
    } else if (change.category !== undefined) {
      await tx.unsafe(
        'UPDATE tasks SET category=$3, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
        [orgId, itemId, change.category],
      );
    }
  });
}

async function closeProject(orgId: string, projectId: string) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe("UPDATE task_projects SET state='closed', version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2", [
      orgId,
      projectId,
    ]);
  });
}

type OppRow = {
  id: string;
  stage: string;
  evidenceCount: number;
  requiredItemIds: string[];
  resolvedReleaseId: string | null;
  contributingReleaseIds: string[];
  version: number;
};

type ReleaseRow = {
  id: string;
  status: string;
  version: number;
  itemIds: string[];
  featureIds: string[];
  snapshot: {
    releaseName: string;
    items: { itemId: string; itemTitle: string; itemVersion: number }[];
    features: { featureId: string; featureName: string }[];
    decisions: { decisionId: string; title: string }[];
    opportunities: { opportunityId: string; wasResolved: boolean }[];
  } | null;
};

type ReviewRow = {
  releaseId: string;
  version: number;
  isReady: boolean;
  blockers: { kind: string; itemId: string | null }[];
  reviewToken: string | null;
};

type MetricRow = {
  id: string;
  status: string;
  latestValue: number | null;
  absoluteDelta: number | null;
  relativeProgressPercent: number | null;
  clampedProgressPercent: number | null;
};

describeContract('tasks', (target) => {
  test('opportunities, evidence dedup, and needs_relink recovery (P02, REL-05)', async () => {
    const owner = await person(target(), 'owner');
    const client = workApi(target(), owner);
    const product = await json<WorkRow>(await client('POST', '/products', newProduct(owner.userId)), 201);
    const item = await seedTask(owner.orgId, owner.userId, { key: 'WRK-1', title: 'Fix export' });
    await linkWorkProduct(owner.orgId, item, product.id);

    const opp = await json<OppRow>(
      await client('POST', `/products/${product.id}/opportunities`, {
        problem: 'Customers cannot export reports',
        requiredItemIds: [item],
      }),
      201,
    );
    expectCamelCaseKeys(opp);
    expect(opp.stage).toBe('in_delivery');
    expect(opp.evidenceCount).toBe(0);

    // Manual signals generate unique IDs; non-manual signals deduplicate by (sourceKind, sourceId).
    await json(
      await client('POST', `/opportunities/${opp.id}/evidence`, {
        sourceKind: 'manual',
        summary: 'Enterprise call note 1',
      }),
      201,
    );
    await json(
      await client('POST', `/opportunities/${opp.id}/evidence`, {
        sourceKind: 'manual',
        summary: 'Enterprise call note 2',
      }),
      201,
    );
    await json(
      await client('POST', `/opportunities/${opp.id}/evidence`, {
        sourceKind: 'chat',
        sourceId: 'msg-9001',
        senderLabel: 'Account team',
        summary: 'Requested CSV export',
      }),
      201,
    );
    await expectErrorEnvelope(
      await client('POST', `/opportunities/${opp.id}/evidence`, {
        sourceKind: 'chat',
        sourceId: 'msg-9001',
        summary: 'Duplicate chat signal',
      }),
      'conflict',
    );

    // Dropping attribution flips opportunity to needs_relink; restoring direct link recovers in_delivery.
    await unlinkWorkProduct(owner.orgId, item, product.id);
    const degraded = await json<OppRow>(await client('GET', `/opportunities/${opp.id}`), 200);
    expect(degraded.stage).toBe('needs_relink');
    expect(degraded.evidenceCount).toBe(3);

    await linkWorkProduct(owner.orgId, item, product.id);
    const recovered = await json<OppRow>(await client('GET', `/opportunities/${opp.id}`), 200);
    expect(recovered.stage).toBe('in_delivery');
  });

  test('release review/confirm, stale token rejection, idempotent replay, immutable snapshot and multi-release resolution (REL-02, REL-03, REL-06, SYS-10)', async () => {
    const owner = await person(target(), 'owner');
    const client = workApi(target(), owner);
    const prodA = await json<WorkRow>(await client('POST', '/products', newProduct(owner.userId)), 201);
    const prodB = await json<WorkRow>(
      await client('POST', '/products', { ...newProduct(owner.userId), name: 'TokenHub' }),
      201,
    );
    const feat = await json<{ id: string; version: number }>(
      await client('POST', `/products/${prodA.id}/features`, { name: 'Task Management', stage: 'live' }),
      201,
    );
    const dec = await json<{ id: string }>(
      await client('POST', `/features/${feat.id}/decisions`, {
        title: 'Freeze v1.8 contract',
        reason: 'Audit traceability',
        supersedesId: null,
      }),
      201,
    );

    const itemA = await seedTask(owner.orgId, owner.userId, { key: 'WRK-10', title: 'Ship A', category: 'todo' });
    const itemB = await seedTask(owner.orgId, owner.userId, { key: 'WRK-11', title: 'Ship B', category: 'done' });
    await linkWorkFeature(owner.orgId, itemA, feat.id);
    await linkWorkProduct(owner.orgId, itemB, prodA.id);
    await linkWorkProduct(owner.orgId, itemB, prodB.id);

    const opp = await json<OppRow>(
      await client('POST', `/products/${prodA.id}/opportunities`, {
        problem: 'Deliver A and B together',
        requiredItemIds: [itemA, itemB],
      }),
      201,
    );

    const rel18 = await json<ReleaseRow>(
      await client('POST', `/products/${prodA.id}/releases`, {
        name: '1.8',
        ownerId: owner.userId,
        plannedOn: '2026-12-15',
        notes: 'First wave',
        itemIds: [itemA],
      }),
      201,
    );
    expect(rel18).toMatchObject({ status: 'planned', version: 1 });

    // Review while itemA is not done -> blocked with no token.
    const blockedReview = await json<ReviewRow>(
      await client('POST', `/releases/${rel18.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(blockedReview.isReady).toBe(false);
    expect(blockedReview.reviewToken).toBeNull();
    expect(blockedReview.blockers.some((b) => b.kind === 'not_done' && b.itemId === itemA)).toBe(true);

    // Complete itemA and review -> ready token issued.
    await mutateTask(owner.orgId, itemA, { category: 'done' });
    const readyReview = await json<ReviewRow>(
      await client('POST', `/releases/${rel18.id}/review`, { expectedVersion: 1 }),
      200,
    );
    expect(readyReview.isReady).toBe(true);
    expect(readyReview.blockers).toEqual([]);
    expect(readyReview.reviewToken).toBeTruthy();

    // Mutate itemA after review -> stale token MUST be rejected with 409 and no snapshot.
    await mutateTask(owner.orgId, itemA, { title: 'Ship A updated' });
    await expectErrorEnvelope(
      await client('POST', `/releases/${rel18.id}/confirm`, {
        expectedVersion: 1,
        reviewToken: readyReview.reviewToken,
      }),
      'conflict',
    );
    const stillPlanned = await json<ReleaseRow>(await client('GET', `/releases/${rel18.id}`), 200);
    expect(stillPlanned.status).toBe('planned');
    expect(stillPlanned.snapshot).toBeNull();

    // Fresh review + confirm succeeds, and replay with same Idempotency-Key returns identical snapshot with 1 audit event.
    const freshReview = await json<ReviewRow>(
      await client('POST', `/releases/${rel18.id}/review`, { expectedVersion: 1 }),
      200,
    );
    const confirmKey = Bun.randomUUIDv7();
    const confirmed18 = await json<ReleaseRow>(
      await client(
        'POST',
        `/releases/${rel18.id}/confirm`,
        { expectedVersion: 1, reviewToken: freshReview.reviewToken },
        confirmKey,
      ),
      200,
    );
    expectCamelCaseKeys(confirmed18);
    expect(confirmed18).toMatchObject({ status: 'released', version: 2, itemIds: [itemA], featureIds: [feat.id] });
    expect(confirmed18.snapshot?.decisions.map((d) => d.decisionId)).toContain(dec.id);

    const replayed18 = await json<ReleaseRow>(
      await client(
        'POST',
        `/releases/${rel18.id}/confirm`,
        { expectedVersion: 1, reviewToken: freshReview.reviewToken },
        confirmKey,
      ),
      200,
    );
    expect(replayed18).toEqual(confirmed18);
    const actions = await target().fixtures.auditActions(owner.orgId);
    expect(actions.filter((a) => a === 'release.confirmed')).toHaveLength(1);

    // Released version is read-only; renaming feature or unlinking work_features never alters snapshot.
    await expectErrorEnvelope(
      await client('PATCH', `/releases/${rel18.id}`, { expectedVersion: 2, notes: 'Tamper' }),
      'conflict',
    );
    await json(
      await client('PATCH', `/features/${feat.id}`, { expectedVersion: feat.version, name: 'Work Engine' }),
      200,
    );
    await unlinkWorkFeature(owner.orgId, itemA, feat.id);
    const frozen18 = await json<ReleaseRow>(await client('GET', `/releases/${rel18.id}`), 200);
    expect(frozen18.snapshot?.features[0]?.featureName).toBe('Task Management');
    expect(frozen18.snapshot?.items[0]?.itemTitle).toBe('Ship A updated');

    // Release 1.8 only delivered A, and releasing B in ANOTHER product does NOT resolve opportunity in prodA.
    const relOther = await json<ReleaseRow>(
      await client('POST', `/products/${prodB.id}/releases`, {
        name: '1.0',
        ownerId: owner.userId,
        plannedOn: null,
        notes: 'Other product',
        itemIds: [itemB],
      }),
      201,
    );
    const revOther = await json<ReviewRow>(
      await client('POST', `/releases/${relOther.id}/review`, { expectedVersion: 1 }),
      200,
    );
    await json(
      await client('POST', `/releases/${relOther.id}/confirm`, { expectedVersion: 1, reviewToken: revOther.reviewToken }),
      200,
    );
    const oppPartial = await json<OppRow>(await client('GET', `/opportunities/${opp.id}`), 200);
    expect(oppPartial.stage).toBe('in_delivery');
    expect(oppPartial.resolvedReleaseId).toBeNull();
    expect(oppPartial.contributingReleaseIds).toEqual([rel18.id]);

    // Release 1.9 in prodA ships B -> completes opportunity in prodA, locks requiredItemIds.
    const rel19 = await json<ReleaseRow>(
      await client('POST', `/products/${prodA.id}/releases`, {
        name: '1.9',
        ownerId: owner.userId,
        plannedOn: '2026-12-20',
        notes: 'Second wave',
        itemIds: [itemB],
      }),
      201,
    );
    const rev19 = await json<ReviewRow>(
      await client('POST', `/releases/${rel19.id}/review`, { expectedVersion: 1 }),
      200,
    );
    await json(
      await client('POST', `/releases/${rel19.id}/confirm`, { expectedVersion: 1, reviewToken: rev19.reviewToken }),
      200,
    );
    const oppDone = await json<OppRow>(await client('GET', `/opportunities/${opp.id}`), 200);
    expect(oppDone.stage).toBe('released');
    expect(oppDone.resolvedReleaseId).toBe(rel19.id);
    expect(oppDone.contributingReleaseIds).toEqual([rel18.id, rel19.id]);
    await expectErrorEnvelope(
      await client('PATCH', `/opportunities/${opp.id}`, { expectedVersion: oppDone.version, requiredItemIds: [itemA] }),
      'conflict',
    );
  });

  test('goals, SYS-11 metric math, closed project observations, and REL-07 follow-ups', async () => {
    const { owner } = await orgWithRoles(target());
    const client = workApi(target(), owner);

    const prod1 = await json<WorkRow>(await client('POST', '/products', newProduct(owner.userId)), 201);
    const prod2 = await json<WorkRow>(
      await client('POST', '/products', { ...newProduct(owner.userId), name: 'TokenHub' }),
      201,
    );
    const multiProj = await json<WorkRow>(await client('POST', '/projects', newProject(owner.userId)), 201);
    await json(
      await client('PUT', `/projects/${multiProj.id}/product-links`, {
        expectedVersion: 1,
        links: [
          { productId: prod1.id, mode: 'all', itemIds: [] },
          { productId: prod2.id, mode: 'all', itemIds: [] },
        ],
      }),
      200,
    );
    const soloProj = await json<WorkRow>(
      await client('POST', '/projects', { ...newProject(owner.userId), key: 'SOLO', name: 'Ops Cleanup' }),
      201,
    );

    // Active goal requires at least one key result.
    await expectErrorEnvelope(
      await client('POST', '/goals', {
        title: 'Speed up delivery',
        periodLabel: '2026-Q4',
        startsOn: '2026-10-01',
        endsOn: '2026-12-31',
        status: 'active',
        keyResults: [],
      }),
      'conflict',
    );
    const goal = await json<{ id: string; outcomeStatus: string; keyResults: { id: string }[] }>(
      await client('POST', '/goals', {
        title: 'Speed up delivery',
        periodLabel: '2026-Q4',
        startsOn: '2026-10-01',
        endsOn: '2026-12-31',
        status: 'active',
        keyResults: [{ title: 'Cut cycle time' }],
      }),
      201,
    );
    expect(goal.outcomeStatus).toBe('pending');
    const krId = goal.keyResults[0]!.id;

    // SYS-11: lower_is_better 12 -> 6 with actual 8 => 66.7%; baseline==target 0->0 with 0 => met & null relative; empty => pending.
    const mDown = await json<MetricRow>(
      await client('POST', '/metrics', {
        name: 'Lead time',
        unit: 'days',
        direction: 'lower_is_better',
        baseline: 12,
        target: 6,
        projectId: multiProj.id,
      }),
      201,
    );
    const mEqual = await json<MetricRow>(
      await client('POST', '/metrics', {
        name: 'Critical incidents',
        unit: 'count',
        direction: 'lower_is_better',
        baseline: 0,
        target: 0,
        keyResultId: krId,
      }),
      201,
    );
    const mEmpty = await json<MetricRow>(
      await client('POST', '/metrics', {
        name: 'Conversion rate',
        unit: 'proportion_percent',
        direction: 'higher_is_better',
        baseline: 8,
        target: 12,
        projectId: soloProj.id,
      }),
      201,
    );

    // Closed project still accepts observations.
    await closeProject(owner.orgId, multiProj.id);
    const obsDown = await json<{ id: string }>(
      await client('POST', `/metrics/${mDown.id}/observations`, {
        value: 8,
        observedOn: '2026-12-10',
        learning: 'SSO handoff caused 2 days delay',
      }),
      201,
    );
    await json(
      await client('POST', `/metrics/${mEqual.id}/observations`, { value: 0, observedOn: '2026-12-10' }),
      201,
    );
    // Out-of-bounds proportion_percent rejected.
    await expectErrorEnvelope(
      await client('POST', `/metrics/${mEmpty.id}/observations`, { value: 120, observedOn: '2026-12-10' }),
      'invalid_request',
    );

    const mDownNow = await json<MetricRow>(await client('GET', `/metrics/${mDown.id}`), 200);
    expect(mDownNow.status).toBe('missed');
    expect(Math.round((mDownNow.relativeProgressPercent ?? 0) * 10) / 10).toBe(66.7);

    const mEqualNow = await json<MetricRow>(await client('GET', `/metrics/${mEqual.id}`), 200);
    expect(mEqualNow.status).toBe('met');
    expect(mEqualNow.latestValue).toBe(0);
    expect(mEqualNow.relativeProgressPercent).toBeNull();

    const mEmptyNow = await json<MetricRow>(await client('GET', `/metrics/${mEmpty.id}`), 200);
    expect(mEmptyNow.status).toBe('pending');
    expect(mEmptyNow.latestValue).toBeNull();

    // REL-07: multi-product project requires explicit productId; chosen product receives opportunity with learning.
    await expectErrorEnvelope(
      await client('POST', `/observations/${obsDown.id}/follow-ups`, { productId: null, title: 'Fix SSO lag' }),
      'invalid_request',
    );
    const fuKey = Bun.randomUUIDv7();
    const fu = await json<{ id: string; targetKind: string; productId: string; opportunityId: string }>(
      await client(
        'POST',
        `/observations/${obsDown.id}/follow-ups`,
        { productId: prod2.id, title: 'Fix SSO lag' },
        fuKey,
      ),
      201,
    );
    expect(fu.targetKind).toBe('opportunity');
    expect(fu.productId).toBe(prod2.id);
    // Replay returns same follow-up; duplicate to same product with different key rejected.
    expect(
      await json(
        await client(
          'POST',
          `/observations/${obsDown.id}/follow-ups`,
          { productId: prod2.id, title: 'Fix SSO lag' },
          fuKey,
        ),
        201,
      ),
    ).toEqual(fu);
    await expectErrorEnvelope(
      await client('POST', `/observations/${obsDown.id}/follow-ups`, { productId: prod2.id, title: 'Fix SSO lag' }),
      'conflict',
    );
    const createdOpp = await json<{ productId: string; evidenceContext: string }>(
      await client('GET', `/opportunities/${fu.opportunityId}`),
      200,
    );
    expect(createdOpp.productId).toBe(prod2.id);
    expect(createdOpp.evidenceContext).toBe('SSO handoff caused 2 days delay');

    // Project with zero linked products creates a standalone follow-up work item.
    const obsSolo = await json<{ id: string }>(
      await client('POST', `/metrics/${mEmpty.id}/observations`, {
        value: 9,
        observedOn: '2026-12-11',
        learning: 'Needs copy tweak',
      }),
      201,
    );
    const soloFu = await json<{ targetKind: string; workItemId: string | null }>(
      await client('POST', `/observations/${obsSolo.id}/follow-ups`, { productId: null, title: 'Update CTA copy' }),
      201,
    );
    expect(soloFu.targetKind).toBe('work_item');
    expect(soloFu.workItemId).toBeTruthy();
  });
});
