import { expect, test } from 'bun:test';
import {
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

test('projects and products enforce ACL, replay, validation and per-id isolation', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const admin = addUser(store, orgId, 'admin', 'Admin');
  const member = addUser(store, orgId, 'member', 'Member');
  const guest = addUser(store, orgId, 'guest', 'Guest');
  const outsiderOrg = createOrg(store, 'Other');
  const outsider = addUser(store, outsiderOrg, 'owner', 'Outsider');

  const body = newProjectBody(owner.userId, { key: 'Q4L', memberIds: [member.userId] });
  const created = await json<{ id: string; key: string; memberIds: string[]; version: number; baselineTargetOn: null }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body,
      headers: { 'Idempotency-Key': 'proj-key' },
    }),
    201
  );
  expect(created.key).toBe('Q4L');
  expect(created.version).toBe(1);
  expect(created.memberIds).toEqual([owner.userId, member.userId].sort());
  expect(created.baselineTargetOn).toBeNull();

  const replay = await json<typeof created>(
    await call(store, owner, 'POST', '/v1/projects', {
      body,
      headers: { 'Idempotency-Key': 'proj-key' },
    }),
    201
  );
  expect(replay).toEqual(created);
  await errorCode(
    await call(store, owner, 'POST', '/v1/projects', {
      body: { ...body, name: 'Changed' },
      headers: { 'Idempotency-Key': 'proj-key' },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'POST', '/v1/projects', {
      body,
      headers: { 'Idempotency-Key': 'other-key' },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'POST', '/v1/projects', { body, headers: { 'Idempotency-Key': ' ' } }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, owner, 'POST', '/v1/projects', {
      body: { ...body, key: 'NEW', extra: true },
      headers: { 'Idempotency-Key': 'extra' },
    }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, guest, 'POST', '/v1/projects', {
      body: newProjectBody(guest.userId),
      headers: { 'Idempotency-Key': 'guest-proj' },
    }),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, member, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId),
      headers: { 'Idempotency-Key': 'member-lead' },
    }),
    403,
    'permission_denied'
  );

  const privateProject = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'PRIV', visibility: 'private' }),
      headers: { 'Idempotency-Key': 'private-proj' },
    }),
    201
  );
  await errorCode(
    await call(store, admin, 'GET', `/v1/projects/${privateProject.id}`),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, member, 'GET', `/v1/projects/${privateProject.id}`),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, outsider, 'GET', `/v1/projects/${created.id}`),
    404,
    'not_found'
  );
  const ownerProject = await json<{ id: string }>(
    await call(store, owner, 'GET', `/v1/projects/${created.id}`),
    200
  );
  expect(ownerProject.id).toBe(created.id);

  // Replay rechecks current access: a private project the actor can no longer read is 404.
  const hidden = workState(store, orgId).projects.get(created.id)!;
  hidden.visibility = 'private';
  hidden.memberIds = [];
  hidden.leadId = member.userId;
  await errorCode(
    await call(store, owner, 'POST', '/v1/projects', {
      body,
      headers: { 'Idempotency-Key': 'proj-key' },
    }),
    404,
    'not_found'
  );
  hidden.visibility = 'company';
  hidden.leadId = owner.userId;
  hidden.memberIds = [owner.userId, member.userId].sort();

  // Paging uses the raw UUID cursor and rejects unknown query keys.
  const page1 = await json<{ data: Array<{ id: string }>; nextCursor: string | null }>(
    await call(store, owner, 'GET', '/v1/projects?limit=1'),
    200
  );
  expect(page1.data).toHaveLength(1);
  expect(page1.nextCursor).toBeTruthy();
  const page2 = await json<{ data: Array<{ id: string }>; nextCursor: string | null }>(
    await call(store, owner, 'GET', `/v1/projects?limit=1&cursor=${page1.nextCursor}`),
    200
  );
  expect(page2.data).toHaveLength(1);
  expect(page2.data[0].id).not.toBe(page1.data[0].id);
  await errorCode(await call(store, owner, 'GET', '/v1/projects?bad=1'), 400, 'invalid_request');
  await errorCode(
    await call(store, owner, 'GET', '/v1/projects?cursor=not-a-uuid'),
    400,
    'invalid_request'
  );

  const productBody = newProductBody(member.userId, { name: 'Achilles' });
  const product = await json<{ id: string; ownerId: string; memberIds: string[] }>(
    await call(store, member, 'POST', '/v1/products', {
      body: productBody,
      headers: { 'Idempotency-Key': 'prod-key' },
    }),
    201
  );
  expect(product.ownerId).toBe(member.userId);
  expect(product.memberIds).toEqual([member.userId]);
  await errorCode(
    await call(store, member, 'POST', '/v1/products', {
      body: { ...productBody, name: '  achilles  ' },
      headers: { 'Idempotency-Key': 'prod-dup' },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, member, 'POST', '/v1/products', {
      body: { ...productBody, name: 'Other' },
      headers: { 'Idempotency-Key': 'prod-key' },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, guest, 'POST', '/v1/products', {
      body: newProductBody(guest.userId),
      headers: { 'Idempotency-Key': 'guest-prod' },
    }),
    403,
    'permission_denied'
  );
  const privateProduct = await json<{ id: string }>(
    await call(store, member, 'POST', '/v1/products', {
      body: newProductBody(member.userId, { name: 'Secret', visibility: 'private' }),
      headers: { 'Idempotency-Key': 'secret-prod' },
    }),
    201
  );
  await errorCode(
    await call(store, owner, 'GET', `/v1/products/${privateProduct.id}`),
    404,
    'not_found'
  );
  const guestProducts = await json<{ data: unknown[] }>(
    await call(store, guest, 'GET', '/v1/products'),
    200
  );
  expect(guestProducts.data).toHaveLength(0);
});

test('product-links replacement is optimistic, scoped to managed products and items', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const member = addUser(store, orgId, 'member', 'Member');
  const project = await json<{ id: string; version: number }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'LNK' }),
      headers: { 'Idempotency-Key': 'lnk-proj' },
    }),
    201
  );
  const prodA = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Prod A' }),
      headers: { 'Idempotency-Key': 'lnk-a' },
    }),
    201
  );
  const prodB = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Prod B' }),
      headers: { 'Idempotency-Key': 'lnk-b' },
    }),
    201
  );
  const hiddenProduct = await json<{ id: string }>(
    await call(store, member, 'POST', '/v1/products', {
      body: newProductBody(member.userId, { name: 'Hidden', visibility: 'private' }),
      headers: { 'Idempotency-Key': 'lnk-hidden' },
    }),
    201
  );
  const item = newItemRow(store, orgId, {
    projectId: project.id,
    assigneeId: owner.userId,
  });
  const updated = await json<{ version: number }>(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: {
        expectedVersion: 1,
        links: [
          { productId: prodA.id, mode: 'all', itemIds: [] },
          { productId: prodB.id, mode: 'selected', itemIds: [item.id] },
        ],
      },
    }),
    200
  );
  expect(updated.version).toBe(2);
  const links = workState(store, orgId).projectLinks.get(project.id)!;
  expect(links).toHaveLength(2);
  await errorCode(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: { expectedVersion: 1, links: [] },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: {
        expectedVersion: 2,
        links: [{ productId: prodA.id, mode: 'all', itemIds: [item.id] }],
      },
    }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: {
        expectedVersion: 2,
        links: [{ productId: hiddenProduct.id, mode: 'all', itemIds: [] }],
      },
    }),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, member, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: { expectedVersion: 2, links: [] },
    }),
    403,
    'permission_denied'
  );
  // Replacing with an empty array unlinks all products.
  const cleared = await json<{ version: number }>(
    await call(store, owner, 'PUT', `/v1/projects/${project.id}/product-links`, {
      body: { expectedVersion: 2, links: [] },
    }),
    200
  );
  expect(cleared.version).toBe(3);
  expect(workState(store, orgId).projectLinks.get(project.id) ?? []).toHaveLength(0);
});
