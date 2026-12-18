import { expect, test } from 'bun:test';
import type { Schema } from '../../state';
import {
  addTeam,
  addUser,
  call,
  createOrg,
  createStore,
  errorCode,
  json,
  newItemRow,
  newProductBody,
  newProjectBody,
  workState,
} from './harness';

function headers(key: string): Record<string, string> {
  return { 'Idempotency-Key': key };
}

test('PATCH products enforces strict bodies, ownership, versions, uniqueness and revocation', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const admin = addUser(store, orgId, 'admin', 'Admin');
  const member = addUser(store, orgId, 'member', 'Member');
  const guest = addUser(store, orgId, 'guest', 'Guest');
  const invited = addUser(store, orgId, 'member', 'Invited');
  store.users.get(invited.userId)!.status = 'invited';
  const outsiderOrg = createOrg(store, 'Other');
  const outsider = addUser(store, outsiderOrg, 'owner', 'Outsider');

  const product = await json<{
    id: string;
    name: string;
    memberIds: string[];
    vision: string;
    audience: string;
    version: number;
    isArchived: boolean;
  }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, {
        name: 'Context Product',
        visibility: 'private',
        memberIds: [member.userId],
      }),
      headers: headers('product-a'),
    }),
    201
  );
  const other = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Other Product' }),
      headers: headers('product-b'),
    }),
    201
  );

  await errorCode(await call(store, admin, 'GET', `/v1/products/${product.id}`), 404, 'not_found');
  await errorCode(await call(store, guest, 'GET', `/v1/products/${product.id}`), 404, 'not_found');
  await errorCode(await call(store, outsider, 'GET', `/v1/products/${product.id}`), 404, 'not_found');
  await json(await call(store, member, 'GET', `/v1/products/${product.id}`), 200);
  await errorCode(
    await call(store, member, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { name: 'Nope' } },
    }),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 99, changes: { name: 'Stale' } },
    }),
    409,
    'conflict'
  );
  // Stale versions win over change semantics, matching server deserialization + check order.
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 99, changes: { name: null } },
    }),
    409,
    'conflict'
  );

  for (const body of [
    { expectedVersion: 1, changes: { name: null } },
    { expectedVersion: 1, changes: { visibility: 'team' } },
    { expectedVersion: 1, changes: { memberIds: [member.userId, member.userId] } },
    { expectedVersion: 1, changes: { memberIds: [invited.userId] } },
    { expectedVersion: 1, changes: { budgetAccess: 'manage' } },
    { expectedVersion: 1, changes: { name: 'Unknown', extra: true } },
    { expectedVersion: 1, changes: {} },
    { expectedVersion: 1, changes: 'nope' },
    { expectedVersion: 1 },
  ]) {
    await errorCode(
      await call(store, owner, 'PATCH', `/v1/products/${product.id}`, { body }),
      400,
      'invalid_request'
    );
  }

  const patched = await json<typeof product>(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: {
        expectedVersion: 1,
        changes: {
          name: '  Renamed Product  ',
          vision: '  Ship faster  ',
          audience: 'Teams',
          ownerId: owner.userId,
          memberIds: [member.userId],
          isArchived: false,
        },
      },
    }),
    200
  );
  expect(patched).toMatchObject({
    name: 'Renamed Product',
    vision: '  Ship faster  ',
    audience: 'Teams',
    version: 2,
    isArchived: false,
  });
  const actions = store.auditLogs.filter((a) => a.orgId === orgId).map((a) => a.action);
  expect(actions).toContain('work.product_updated');

  // Duplicate active names conflict atomically, without applying other changes.
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${other.id}`, {
      body: {
        expectedVersion: 1,
        changes: { name: 'renamed product', memberIds: [member.userId] },
      },
    }),
    409,
    'conflict'
  );
  const otherAfter = await json<typeof other & { memberIds: string[]; version: number }>(
    await call(store, owner, 'GET', `/v1/products/${other.id}`),
    200
  );
  expect(otherAfter).toMatchObject({ version: 1, memberIds: [owner.userId] });

  // Revoking membership takes effect immediately for reads, while the owner can still manage.
  await json(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 2, changes: { memberIds: [] } },
    }),
    200
  );
  await errorCode(await call(store, member, 'GET', `/v1/products/${product.id}`), 404, 'not_found');
  await json(await call(store, owner, 'GET', `/v1/products/${product.id}`), 200);

  // A replay checks current access and returns the saved snapshot after that check.
  const receiptKey = 'product-replay';
  const replayBody = newProductBody(admin.userId, {
    name: 'Replay Product',
    visibility: 'private',
  });
  const created = await json<{ id: string; name: string; version: number }>(
    await call(store, admin, 'POST', '/v1/products', {
      body: replayBody,
      headers: headers(receiptKey),
    }),
    201
  );
  await json(
    await call(store, admin, 'PATCH', `/v1/products/${created.id}`, {
      body: {
        expectedVersion: 1,
        changes: {
          name: 'Moved Product',
          ownerId: member.userId,
          memberIds: [],
        },
      },
    }),
    200
  );
  await errorCode(await call(store, admin, 'GET', `/v1/products/${created.id}`), 404, 'not_found');
  await errorCode(
    await call(store, admin, 'POST', '/v1/products', {
      body: replayBody,
      headers: headers(receiptKey),
    }),
    404,
    'not_found'
  );
  expect(orgId).toBeTruthy();
});

test('PATCH products guards archival through links, open work and planned releases', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');

  const product = await json<{ id: string; version: number; isArchived: boolean }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Archivable Product' }),
      headers: headers('archive-product'),
    }),
    201
  );
  const project = await json<{ id: string; version: number }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'ARC', visibility: 'company' }),
      headers: headers('archive-project'),
    }),
    201
  );
  const linked = await json<{ version: number }>(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: {
        expectedVersion: 1,
        links: [{ productId: product.id, mode: 'all', itemIds: [] }],
      },
    }),
    200
  );
  expect(linked.version).toBe(2);

  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    409,
    'conflict'
  );
  await json(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: { expectedVersion: 2, links: [] },
    }),
    200
  );

  // Direct and feature attribution both keep open work from archiving.
  const item = newItemRow(store, orgId, {
    projectId: project.id,
    assigneeId: owner.userId,
  });
  item.productIds = [product.id];
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    409,
    'conflict'
  );
  item.productIds = [];
  const now = new Date().toISOString();
  const feature: Schema['FeatureDetail'] = {
    id: '00000000-0000-7000-8000-000000000001',
    productId: product.id,
    areaId: '00000000-0000-7000-8000-000000000002',
    ownerId: owner.userId,
    name: 'Feature',
    description: '',
    stage: 'discovery',
    stageReason: '',
    migrationMessage: '',
    version: 1,
    createdAt: now,
    updatedAt: now,
    subfeatureIds: [],
    dependencyIds: [],
    usedByIds: [],
    linkedWorkItemIds: [],
    documents: [],
    decisions: [],
    parentId: null,
    effectiveOn: null,
  };
  workState(store, orgId).features.set(feature.id, feature);
  item.featureIds = [feature.id];
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    409,
    'conflict'
  );
  item.featureIds = [];
  item.category = 'done';

  // A selected project link still attributes its item while open.
  const item2 = newItemRow(store, orgId, {
    projectId: project.id,
    assigneeId: owner.userId,
  });
  await json(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: {
        expectedVersion: 3,
        links: [{ productId: product.id, mode: 'selected', itemIds: [item2.id] }],
      },
    }),
    200
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    409,
    'conflict'
  );
  await json(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: { expectedVersion: 4, links: [] },
    }),
    200
  );

  const release: Schema['ReleaseDetail'] = {
    id: '00000000-0000-7000-8000-000000000003',
    productId: product.id,
    name: '1.0',
    ownerId: owner.userId,
    notes: '',
    plannedOn: '2026-12-15',
    releasedAt: null,
    status: 'planned',
    version: 1,
    itemIds: [],
    featureIds: [],
    createdAt: now,
    updatedAt: now,
    correctsReleaseId: null,
    snapshot: null,
  };
  workState(store, orgId).releases.set(release.id, release);
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    409,
    'conflict'
  );
  release.status = 'released';
  const archived = await json<typeof product>(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    200
  );
  expect(archived).toMatchObject({ isArchived: true, version: 2 });

  // Archived products accept only an unarchive patch.
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 2, changes: { name: 'Blocked' } },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 2, changes: { isArchived: true } },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 2, changes: {} },
    }),
    400,
    'invalid_request'
  );
  const restored = await json<typeof product>(
    await call(store, owner, 'PATCH', `/v1/products/${product.id}`, {
      body: { expectedVersion: 2, changes: { isArchived: false } },
    }),
    200
  );
  expect(restored).toMatchObject({ isArchived: false, version: 3 });
});

test('PATCH projects enforces strict bodies, owner teams, revocation and current budget access', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const admin = addUser(store, orgId, 'admin', 'Admin');
  const member = addUser(store, orgId, 'member', 'Member');
  const guest = addUser(store, orgId, 'guest', 'Guest');
  const invited = addUser(store, orgId, 'member', 'Invited');
  store.users.get(invited.userId)!.status = 'invited';
  const outsiderOrg = createOrg(store, 'Other');
  const outsider = addUser(store, outsiderOrg, 'owner', 'Outsider');

  const project = await json<{
    id: string;
    version: number;
    leadId: string;
    memberIds: string[];
    budgetAccess: string | null;
    ownerTeamId: string | null;
  }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, {
        key: 'PCH',
        name: 'Patch Project',
        visibility: 'private',
        memberIds: [member.userId],
      }),
      headers: headers('patch-project'),
    }),
    201
  );
  expect(project.budgetAccess).toBeNull();

  const memberProject = await json<typeof project>(
    await call(store, member, 'GET', `/v1/projects/${project.id}`),
    200
  );
  expect(memberProject.budgetAccess).toBeNull();
  await errorCode(await call(store, admin, 'GET', `/v1/projects/${project.id}`), 404, 'not_found');
  await errorCode(await call(store, guest, 'GET', `/v1/projects/${project.id}`), 404, 'not_found');
  await errorCode(await call(store, outsider, 'GET', `/v1/projects/${project.id}`), 404, 'not_found');
  await errorCode(
    await call(store, member, 'PATCH', `/v1/projects/${project.id}`, {
      body: { expectedVersion: 1, changes: { name: 'No access' } },
    }),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/projects/${project.id}`, {
      body: { expectedVersion: 99, changes: { name: 'Stale' } },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/projects/${project.id}`, {
      body: { expectedVersion: 99, changes: { name: null } },
    }),
    409,
    'conflict'
  );

  const team = addTeam(store, orgId, owner.userId, [owner.userId], { name: 'Ops' });
  for (const body of [
    { expectedVersion: 1, changes: { name: null } },
    { expectedVersion: 1, changes: { visibility: 'secret' } },
    { expectedVersion: 1, changes: { leadId: invited.userId } },
    { expectedVersion: 1, changes: { memberIds: [member.userId, member.userId] } },
    { expectedVersion: 1, changes: { memberIds: [invited.userId] } },
    { expectedVersion: 1, changes: { color: '   ' } },
    { expectedVersion: 1, changes: { budgetAccess: 'manage' } },
    { expectedVersion: 1, changes: { targetOn: '2026-12-31' } },
    { expectedVersion: 1, changes: { state: 'closed' } },
    { expectedVersion: 1, changes: { key: 'NEW' } },
    { expectedVersion: 1, changes: { isArchived: true } },
    { expectedVersion: 1, changes: {} },
  ]) {
    await errorCode(
      await call(store, owner, 'PATCH', `/v1/projects/${project.id}`, { body }),
      400,
      'invalid_request'
    );
  }
  expect(workState(store, orgId).budgetGrants.size).toBe(0);
  await errorCode(
    await call(store, member, 'PATCH', `/v1/projects/${project.id}`, {
      body: { expectedVersion: 1, changes: { ownerTeamId: team.id } },
    }),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/projects/${project.id}`, {
      body: {
        expectedVersion: 1,
        changes: { ownerTeamId: '00000000-0000-7000-8000-000000000099' },
      },
    }),
    404,
    'not_found'
  );

  const grants = workState(store, orgId).budgetGrants;
  grants.set(project.id, new Map([[member.userId, 'read']]));
  expect(
    (await json<typeof project>(await call(store, member, 'GET', `/v1/projects/${project.id}`), 200))
      .budgetAccess
  ).toBe('read');
  grants.get(project.id)!.set(member.userId, 'manage');
  grants.get(project.id)!.set(owner.userId, 'manage');
  expect(
    (await json<typeof project>(await call(store, member, 'GET', `/v1/projects/${project.id}`), 200))
      .budgetAccess
  ).toBe('manage');

  const patched = await json<typeof project>(
    await call(store, owner, 'PATCH', `/v1/projects/${project.id}`, {
      body: {
        expectedVersion: 1,
        changes: {
          name: '  Patched Project  ',
          description: 'Brief',
          color: '#112233',
          visibility: 'company',
          leadId: member.userId,
          ownerTeamId: team.id,
          memberIds: [member.userId],
        },
      },
    }),
    200
  );
  expect(patched).toMatchObject({
    name: 'Patched Project',
    description: 'Brief',
    color: '#112233',
    visibility: 'company',
    leadId: member.userId,
    ownerTeamId: team.id,
    memberIds: [member.userId],
    version: 2,
    budgetAccess: 'manage',
  });
  // Explicit member grant remains after becoming lead.
  const asLead = await json<typeof project>(
    await call(store, member, 'GET', `/v1/projects/${project.id}`),
    200
  );
  expect(asLead.budgetAccess).toBe('manage');

  grants.get(project.id)?.delete(member.userId);
  await json(
    await call(store, owner, 'PATCH', `/v1/projects/${project.id}`, {
      body: {
        expectedVersion: 2,
        changes: { leadId: owner.userId, ownerTeamId: null, memberIds: [] },
      },
    }),
    200
  );
  const afterRevoke = await json<typeof project>(
    await call(store, member, 'GET', `/v1/projects/${project.id}`),
    200
  );
  expect(afterRevoke.budgetAccess).toBeNull();
  expect(afterRevoke.memberIds).toEqual([]);

  const privateProject = await json<typeof project>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, {
        key: 'PRV',
        name: 'Private Revoke',
        visibility: 'private',
        memberIds: [member.userId],
      }),
      headers: headers('private-revoke'),
    }),
    201
  );
  await json(
    await call(store, owner, 'PATCH', `/v1/projects/${privateProject.id}`, {
      body: { expectedVersion: 1, changes: { memberIds: [] } },
    }),
    200
  );
  await errorCode(
    await call(store, member, 'GET', `/v1/projects/${privateProject.id}`),
    404,
    'not_found'
  );

  // Closed projects reject patches even with stale or invalid changes.
  const closedProject = await json<typeof project>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'CLS', name: 'Closed Project' }),
      headers: headers('closed-project'),
    }),
    201
  );
  workState(store, orgId).projects.get(closedProject.id)!.state = 'closed';
  await errorCode(
    await call(store, owner, 'PATCH', `/v1/projects/${closedProject.id}`, {
      body: { expectedVersion: 99, changes: { name: 'Closed edit' } },
    }),
    409,
    'conflict'
  );

  // Receipt replay returns the saved creation snapshot with current budget access.
  const receiptKey = 'project-replay';
  const createBody = newProjectBody(member.userId, {
    key: 'RPL',
    name: 'Original Name',
    visibility: 'company',
  });
  const created = await json<typeof project>(
    await call(store, member, 'POST', '/v1/projects', {
      body: createBody,
      headers: headers(receiptKey),
    }),
    201
  );
  expect(created.budgetAccess).toBeNull();
  const transferred = await json<typeof project>(
    await call(store, member, 'PATCH', `/v1/projects/${created.id}`, {
      body: {
        expectedVersion: 1,
        changes: { name: 'Renamed Name', leadId: owner.userId, memberIds: [] },
      },
    }),
    200
  );
  expect(transferred).toMatchObject({ name: 'Renamed Name', version: 2, budgetAccess: null });
  workState(store, orgId).budgetGrants.set(created.id, new Map([[member.userId, 'manage']]));
  const replayedGranted = await json<typeof project>(
    await call(store, member, 'POST', '/v1/projects', {
      body: createBody,
      headers: headers(receiptKey),
    }),
    201
  );
  expect(replayedGranted).toMatchObject({
    id: created.id,
    name: 'Original Name',
    version: 1,
    budgetAccess: 'manage',
  });
  workState(store, orgId).budgetGrants.get(created.id)!.delete(member.userId);
  const replayed = await json<typeof project>(
    await call(store, member, 'POST', '/v1/projects', {
      body: createBody,
      headers: headers(receiptKey),
    }),
    201
  );
  expect(replayed).toMatchObject({
    id: created.id,
    name: 'Original Name',
    version: 1,
    budgetAccess: null,
  });
  expect(
    (await json<typeof project>(await call(store, member, 'GET', `/v1/projects/${created.id}`), 200))
      .name
  ).toBe('Renamed Name');
});
