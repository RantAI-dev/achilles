import { SQL } from 'bun';
import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { deactivateInDb, json, orgWithRoles, person } from './org-fixtures.ts';
import { newProduct, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

let db: SQL | undefined;
function sql(): SQL {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is unset.');
  db ??= new SQL(url);
  return db;
}

async function seedTask(orgId: string, actorId: string, opts: { key: string; title: string; category?: string }) {
  const id = Bun.randomUUIDv7();
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe(
      `INSERT INTO tasks(id, org_id, key, title, type_key, category, priority, assignee_id, reporter_id)
       VALUES($1, $2, $3, $4, 'task', $5, 'medium', $6, $6)`,
      [id, orgId, opts.key, opts.title, opts.category ?? 'todo', actorId],
    );
  });
  return id;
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

async function setTaskCategory(orgId: string, itemId: string, category: string) {
  await sql().begin(async (tx) => {
    await tx.unsafe("SELECT set_config('achilles.work_org', $1, true)", [orgId]);
    await tx.unsafe(
      'UPDATE tasks SET category=$3, version=version+1, updated_at=now() WHERE org_id=$1 AND id=$2',
      [orgId, itemId, category],
    );
  });
}

type AreaRow = { id: string; productId: string; name: string; isDefault: boolean; isArchived: boolean; version: number };
type FeatureRow = {
  id: string;
  productId: string;
  areaId: string;
  parentId: string | null;
  name: string;
  stage: string;
  version: number;
  subfeatureIds?: string[];
  dependencyIds?: string[];
  usedByIds?: string[];
  documents?: { id: string; sourceId: string; revision: string }[];
  decisions?: { id: string; title: string; isSuperseded: boolean; supersedesId: string | null }[];
};

describeContract('tasks', (target) => {
  test('areas, two-level features, sibling uniqueness, area move and atomic merge (CAT-02)', async () => {
    const owner = await person(target(), 'owner');
    const client = workApi(target(), owner);
    const product = await json<WorkRow>(await client('POST', '/products', newProduct(owner.userId)), 201);

    const general = await json<AreaRow>(
      await client('POST', `/products/${product.id}/areas`, { name: 'General', isDefault: true }),
      201,
    );
    expectCamelCaseKeys(general);
    expect(general.isDefault).toBe(true);

    const prodArea = await json<AreaRow>(
      await client('POST', `/products/${product.id}/areas`, { name: 'Productivity', description: 'Core work' }),
      201,
    );
    // Default area cannot be deleted or merged away while default.
    await expectErrorEnvelope(await client('DELETE', `/product-areas/${general.id}?expectedVersion=1`), 'conflict');
    await expectErrorEnvelope(
      await client('POST', `/product-areas/${general.id}/merge`, { expectedVersion: 1, targetAreaId: prodArea.id }),
      'conflict',
    );

    const root = await json<FeatureRow>(
      await client('POST', `/products/${product.id}/features`, { name: 'Work', areaId: prodArea.id }),
      201,
    );
    // Duplicate sibling name after case folding & trim rejected.
    await expectErrorEnvelope(
      await client('POST', `/products/${product.id}/features`, { name: '  work ', areaId: prodArea.id }),
      'conflict',
    );
    const sub = await json<FeatureRow>(
      await client('POST', `/products/${product.id}/features`, {
        name: 'Task Management',
        areaId: prodArea.id,
        parentId: root.id,
      }),
      201,
    );
    // Third level is forbidden.
    await expectErrorEnvelope(
      await client('POST', `/products/${product.id}/features`, {
        name: 'Subtask Engine',
        areaId: prodArea.id,
        parentId: sub.id,
      }),
      'conflict',
    );

    // Rename subfeature and verify parent detail lists it.
    const renamed = await json<FeatureRow>(
      await client('PATCH', `/features/${sub.id}`, { expectedVersion: 1, name: 'Tasks Core' }),
      200,
    );
    expect(renamed.name).toBe('Tasks Core');
    const rootDetail = await json<FeatureRow>(await client('GET', `/features/${root.id}`), 200);
    expect(rootDetail.subfeatureIds).toEqual([sub.id]);

    // Move root feature to another area; child follows atomically.
    const moved = await json<FeatureRow>(
      await client('PATCH', `/features/${root.id}`, { expectedVersion: 1, areaId: general.id }),
      200,
    );
    expect(moved.areaId).toBe(general.id);
    const childAfterMove = await json<FeatureRow>(await client('GET', `/features/${sub.id}`), 200);
    expect(childAfterMove.areaId).toBe(general.id);

    // Move subfeature to root is allowed.
    const promoted = await json<FeatureRow>(
      await client('PATCH', `/features/${sub.id}`, { expectedVersion: childAfterMove.version, parentId: null }),
      200,
    );
    expect(promoted.parentId).toBeNull();

    // Merge non-default area into General atomically and verify replay safety.
    const mergeKey = Bun.randomUUIDv7();
    const extra = await json<FeatureRow>(
      await client('POST', `/products/${product.id}/features`, { name: 'Board', areaId: prodArea.id }),
      201,
    );
    const merged = await json<AreaRow>(
      await client('POST', `/product-areas/${prodArea.id}/merge`, { expectedVersion: 1, targetAreaId: general.id }, mergeKey),
      200,
    );
    expect(merged.id).toBe(general.id);
    expect(
      await json<AreaRow>(
        await client('POST', `/product-areas/${prodArea.id}/merge`, { expectedVersion: 1, targetAreaId: general.id }, mergeKey),
        200,
      ),
    ).toEqual(merged);
    const extraAfter = await json<FeatureRow>(await client('GET', `/features/${extra.id}`), 200);
    expect(extraAfter.areaId).toBe(general.id);
  });

  test('feature dependency cycles, lifecycle transitions and retirement blockers (CAT-03, CAT-05)', async () => {
    const { owner, member } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const memberApi = workApi(target(), member);

    const prodA = await json<WorkRow>(await ownerApi('POST', '/products', newProduct(owner.userId)), 201);
    const prodB = await json<WorkRow>(
      await ownerApi('POST', '/products', { ...newProduct(owner.userId), name: 'Identity' }),
      201,
    );

    const featA = await json<FeatureRow>(
      await ownerApi('POST', `/products/${prodA.id}/features`, { name: 'Task Management', stage: 'live' }),
      201,
    );
    const featB = await json<FeatureRow>(
      await ownerApi('POST', `/products/${prodB.id}/features`, {
        name: 'Team Management',
        ownerId: member.userId,
        stage: 'live',
      }),
      201,
    );
    const featC = await json<FeatureRow>(
      await ownerApi('POST', `/products/${prodB.id}/features`, {
        name: 'Directory Sync',
        dependencyIds: [featA.id],
      }),
      201,
    );

    // Cross-product dependency A -> B succeeds; reverse cycle B -> A and transitive B -> C -> A -> B fail.
    const aLinked = await json<FeatureRow>(
      await ownerApi('PATCH', `/features/${featA.id}`, { expectedVersion: 1, dependencyIds: [featB.id] }),
      200,
    );
    expect(aLinked.dependencyIds).toEqual([featB.id]);
    const bDetail = await json<FeatureRow>(await ownerApi('GET', `/features/${featB.id}`), 200);
    expect(bDetail.usedByIds).toEqual([featA.id]);

    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: 1, dependencyIds: [featB.id] }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: 1, dependencyIds: [featA.id] }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: 1, dependencyIds: [featC.id] }),
      'conflict',
    );

    // Lifecycle: live -> deprecated requires stageReason and effectiveOn.
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: 1, stage: 'deprecated' }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, {
        expectedVersion: 1,
        stage: 'deprecated',
        stageReason: 'Replaced by v2',
      }),
      'invalid_request',
    );
    const bDep = await json<FeatureRow>(
      await ownerApi('PATCH', `/features/${featB.id}`, {
        expectedVersion: 1,
        stage: 'deprecated',
        stageReason: 'Replaced by v2',
        effectiveOn: '2026-12-31',
        migrationMessage: 'Use Teams v2',
      }),
      200,
    );
    expect(bDep.stage).toBe('deprecated');

    // Retirement blocked by active incoming dependency (A -> B).
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: bDep.version, stage: 'retired' }),
      'conflict',
    );

    // Clear incoming dependency, then block retirement by open work item.
    await json<FeatureRow>(
      await ownerApi('PATCH', `/features/${featA.id}`, { expectedVersion: aLinked.version, dependencyIds: [] }),
      200,
    );
    const openItem = await seedTask(owner.orgId, owner.userId, { key: 'WRK-101', title: 'Fix team bug', category: 'in_progress' });
    await linkWorkFeature(owner.orgId, openItem, featB.id);
    await expectErrorEnvelope(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: bDep.version, stage: 'retired' }),
      'conflict',
    );

    // Mark work done, now retirement succeeds.
    await setTaskCategory(owner.orgId, openItem, 'done');
    const bRetired = await json<FeatureRow>(
      await ownerApi('PATCH', `/features/${featB.id}`, { expectedVersion: bDep.version, stage: 'retired' }),
      200,
    );
    expect(bRetired.stage).toBe('retired');

    // Retired -> Deprecated requires product manager (not non-manager feature owner) and reason.
    await expectErrorEnvelope(
      await memberApi('PATCH', `/features/${featB.id}`, {
        expectedVersion: bRetired.version,
        stage: 'deprecated',
        stageReason: 'Need patch',
      }),
      'permission_denied',
    );
    const bRestored = await json<FeatureRow>(
      await ownerApi('PATCH', `/features/${featB.id}`, {
        expectedVersion: bRetired.version,
        stage: 'deprecated',
        stageReason: 'Security maintenance window',
      }),
      200,
    );
    expect(bRestored.stage).toBe('deprecated');
  });

  test('feature documents and logically superseding decisions (CAT-04)', async () => {
    const owner = await person(target(), 'owner');
    const client = workApi(target(), owner);
    const product = await json<WorkRow>(await client('POST', '/products', newProduct(owner.userId)), 201);
    const feat = await json<FeatureRow>(
      await client('POST', `/products/${product.id}/features`, { name: 'Docs Spec' }),
      201,
    );

    const docId = Bun.randomUUIDv7();
    const docKey = Bun.randomUUIDv7();
    const doc = await json<{ id: string; sourceId: string; revision: string }>(
      await client('POST', `/features/${feat.id}/documents`, { sourceId: docId, revision: 'r1', title: 'RFC-1' }, docKey),
      201,
    );
    expect(
      await json(
        await client('POST', `/features/${feat.id}/documents`, { sourceId: docId, revision: 'r1', title: 'RFC-1' }, docKey),
        201,
      ),
    ).toEqual(doc);
    await expectErrorEnvelope(
      await client('POST', `/features/${feat.id}/documents`, { sourceId: docId, revision: 'r1', title: 'RFC-1' }),
      'conflict',
    );

    const dec1 = await json<{ id: string; isSuperseded: boolean }>(
      await client('POST', `/features/${feat.id}/decisions`, {
        title: 'Use flat list',
        reason: 'Simpler MVP',
        supersedesId: null,
      }),
      201,
    );
    const dec2 = await json<{ id: string; supersedesId: string | null; isSuperseded: boolean }>(
      await client('POST', `/features/${feat.id}/decisions`, {
        title: 'Use two-level hierarchy',
        reason: 'Matches product taxonomy',
        supersedesId: dec1.id,
      }),
      201,
    );
    expect(dec2.supersedesId).toBe(dec1.id);
    const detail = await json<FeatureRow>(await client('GET', `/features/${feat.id}`), 200);
    expect(detail.documents?.map((d) => d.id)).toEqual([doc.id]);
    const d1View = detail.decisions?.find((d) => d.id === dec1.id);
    const d2View = detail.decisions?.find((d) => d.id === dec2.id);
    expect(d1View?.isSuperseded).toBe(true);
    expect(d2View?.isSuperseded).toBe(false);
  });

  test('tenant isolation, hidden dependency protection, and permission recheck on replay (SYS-01, SYS-02, SYS-06)', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);
    const guestApi = workApi(target(), guest);
    const outsider = await person(target(), 'owner');
    const outsiderApi = workApi(target(), outsider);

    const companyProd = await json<WorkRow>(await ownerApi('POST', '/products', newProduct(owner.userId)), 201);
    const privateProd = await json<WorkRow>(
      await ownerApi('POST', '/products', {
        ...newProduct(owner.userId),
        name: 'Secret Core',
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );

    const privFeat = await json<FeatureRow>(
      await ownerApi('POST', `/products/${privateProd.id}/features`, { name: 'Private Kernel' }),
      201,
    );
    const pubFeat = await json<FeatureRow>(
      await ownerApi('POST', `/products/${companyProd.id}/features`, {
        name: 'Public API',
        dependencyIds: [privFeat.id],
      }),
      201,
    );

    // Non-member admin and other-org user get 404 on private product & feature.
    await expectErrorEnvelope(await adminApi('GET', `/products/${privateProd.id}/features`), 'not_found');
    await expectErrorEnvelope(await adminApi('GET', `/features/${privFeat.id}`), 'not_found');
    await expectErrorEnvelope(await outsiderApi('GET', `/features/${pubFeat.id}`), 'not_found');
    await expectErrorEnvelope(await guestApi('GET', `/features/${pubFeat.id}`), 'not_found');

    // Admin sees Public API without hidden private dependency ID, and cannot overwrite hidden links.
    const adminView = await json<FeatureRow>(await adminApi('GET', `/features/${pubFeat.id}`), 200);
    expect(adminView.dependencyIds).toEqual([]);
    await expectErrorEnvelope(
      await adminApi('PATCH', `/features/${pubFeat.id}`, { expectedVersion: 1, dependencyIds: [] }),
      'conflict',
    );

    // Permission recheck on idempotent replay after membership deactivation.
    const replayKey = Bun.randomUUIDv7();
    const oppBody = { problem: 'Slow search on mobile' };
    await json(await memberApi('POST', `/products/${companyProd.id}/opportunities`, oppBody, replayKey), 201);
    await deactivateInDb(target(), orgId, member.userId);
    await expectErrorEnvelope(
      await memberApi('POST', `/products/${companyProd.id}/opportunities`, oppBody, replayKey),
      'unauthenticated',
    );
  });
});
