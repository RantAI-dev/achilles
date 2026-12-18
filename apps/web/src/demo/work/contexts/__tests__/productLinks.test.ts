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

function headers(key: string): Record<string, string> {
  return { 'Idempotency-Key': key };
}

interface LinkView {
  id: string;
  productId: string;
  mode: string;
  itemIds: string[];
}

test('GET product-links filters ACL before paging and keeps stable link ids', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const admin = addUser(store, orgId, 'admin', 'Admin');
  const member = addUser(store, orgId, 'member', 'Member');
  const guest = addUser(store, orgId, 'guest', 'Guest');
  const outsiderOrg = createOrg(store, 'Other');
  const outsider = addUser(store, outsiderOrg, 'owner', 'Outsider');

  const prodCompany = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Company Product' }),
      headers: headers('link-company'),
    }),
    201
  );
  const prodCompany2 = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Second Company Product' }),
      headers: headers('link-company-2'),
    }),
    201
  );
  const prodPrivate = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, {
        name: 'Private Product',
        visibility: 'private',
      }),
      headers: headers('link-private'),
    }),
    201
  );
  const project = await json<{ id: string; version: number }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, {
        key: 'LNK',
        name: 'Link Project',
        visibility: 'private',
        memberIds: [member.userId],
      }),
      headers: headers('link-project'),
    }),
    201
  );
  const otherProject = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'OTH', name: 'Other Project' }),
      headers: headers('other-project'),
    }),
    201
  );
  const task = newItemRow(store, orgId, {
    projectId: project.id,
    assigneeId: owner.userId,
  });
  const foreignTask = newItemRow(store, orgId, {
    projectId: otherProject.id,
    assigneeId: owner.userId,
  });

  const linkPath = `/v1/projects/${project.id}/product-links`;
  await json(
    await call(store, owner, 'PUT', linkPath, {
      body: {
        expectedVersion: 1,
        links: [
          { productId: prodCompany.id, mode: 'all', itemIds: [] },
          { productId: prodPrivate.id, mode: 'selected', itemIds: [task.id] },
          { productId: prodCompany2.id, mode: 'all', itemIds: [] },
        ],
      },
    }),
    200
  );

  const ownerLinks = await json<{ data: LinkView[]; nextCursor: string | null }>(
    await call(store, owner, 'GET', linkPath),
    200
  );
  expect(ownerLinks.data).toHaveLength(3);
  expect(ownerLinks.nextCursor).toBeNull();
  expect(ownerLinks.data.find((l) => l.productId === prodPrivate.id)).toMatchObject({
    mode: 'selected',
    itemIds: [task.id],
  });
  const repeated = await json<{ data: LinkView[] }>(await call(store, owner, 'GET', linkPath), 200);
  expect(new Set(repeated.data.map((l) => l.id))).toEqual(
    new Set(ownerLinks.data.map((l) => l.id))
  );

  // The hidden private link is removed before limit=1 paging, so member sees two visible rows.
  const memberPage1 = await json<{ data: LinkView[]; nextCursor: string | null }>(
    await call(store, member, 'GET', `${linkPath}?limit=1`),
    200
  );
  expect(memberPage1.data).toHaveLength(1);
  expect(memberPage1.nextCursor).not.toBeNull();
  const memberPage2 = await json<{ data: LinkView[]; nextCursor: string | null }>(
    await call(
      store,
      member,
      'GET',
      `${linkPath}?limit=1&cursor=${encodeURIComponent(memberPage1.nextCursor ?? '')}`
    ),
    200
  );
  expect(memberPage2.data).toHaveLength(1);
  expect(memberPage2.nextCursor).toBeNull();
  const memberPayload = JSON.stringify([memberPage1.data, memberPage2.data]);
  expect(memberPayload).not.toContain(prodPrivate.id);
  expect(memberPayload).not.toContain(task.id);
  expect(
    new Set([...memberPage1.data, ...memberPage2.data].map((l) => l.productId))
  ).toEqual(new Set([prodCompany.id, prodCompany2.id]));

  await errorCode(await call(store, admin, 'GET', linkPath), 404, 'not_found');
  await errorCode(await call(store, guest, 'GET', linkPath), 404, 'not_found');
  await errorCode(await call(store, outsider, 'GET', linkPath), 404, 'not_found');
  await errorCode(await call(store, owner, 'GET', `${linkPath}?bad=1`), 400, 'invalid_request');
  await errorCode(
    await call(store, owner, 'GET', `${linkPath}?cursor=not-a-uuid`),
    400,
    'invalid_request'
  );

  // Selected item ids are filtered by current item ACL/project membership when read.
  task.projectId = otherProject.id;
  const afterMove = await json<{ data: LinkView[] }>(
    await call(store, owner, 'GET', linkPath),
    200
  );
  expect(afterMove.data.find((l) => l.productId === prodPrivate.id)?.itemIds).toEqual([]);
  expect(foreignTask.id).toBeTruthy();
});

test('PUT product-links keeps validation atomic and never erases hidden links', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const member = addUser(store, orgId, 'member', 'Member');
  const outsiderOrg = createOrg(store, 'Other');
  const outsider = addUser(store, outsiderOrg, 'owner', 'Outsider');

  const prodMember = await json<{ id: string }>(
    await call(store, member, 'POST', '/v1/products', {
      body: newProductBody(member.userId, { name: 'Member Product' }),
      headers: headers('member-product'),
    }),
    201
  );
  const prodHidden = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, {
        name: 'Hidden Product',
        visibility: 'private',
      }),
      headers: headers('hidden-product'),
    }),
    201
  );
  const outsiderProduct = await json<{ id: string }>(
    await call(store, outsider, 'POST', '/v1/products', {
      body: newProductBody(outsider.userId, { name: 'Outsider Product' }),
      headers: headers('outsider-product'),
    }),
    201
  );
  const project = await json<{ id: string; version: number }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(member.userId, {
        key: 'HID',
        name: 'Hidden Link Project',
        visibility: 'private',
        leadId: member.userId,
      }),
      headers: headers('hidden-project'),
    }),
    201
  );
  const otherProject = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'FRN', name: 'Foreign Project' }),
      headers: headers('foreign-project'),
    }),
    201
  );
  const task = newItemRow(store, orgId, {
    projectId: project.id,
    assigneeId: owner.userId,
  });
  const foreignTask = newItemRow(store, orgId, {
    projectId: otherProject.id,
    assigneeId: owner.userId,
  });
  const path = `/v1/projects/${project.id}/product-links`;

  await json(
    await call(store, owner, 'PUT', path, {
      body: {
        expectedVersion: 1,
        links: [
          { productId: prodMember.id, mode: 'all', itemIds: [] },
          { productId: prodHidden.id, mode: 'all', itemIds: [] },
        ],
      },
    }),
    200
  );

  // Stale versions report conflict before inspecting an existing hidden link.
  await errorCode(
    await call(store, member, 'PUT', path, {
      body: { expectedVersion: 1, links: [] },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, member, 'PUT', path, {
      body: { expectedVersion: 2, links: [{ productId: prodMember.id, mode: 'all', itemIds: [] }] },
    }),
    404,
    'not_found'
  );
  expect(workState(store, orgId).projects.get(project.id)?.version).toBe(2);
  expect(workState(store, orgId).projectLinks.get(project.id)).toHaveLength(2);

  const cleared = await json<{ id: string; version: number; budgetAccess: string | null }>(
    await call(store, owner, 'PUT', path, {
      body: { expectedVersion: 2, links: [] },
    }),
    200
  );
  expect(cleared).toMatchObject({ version: 3, budgetAccess: 'manage' });

  const archivedProduct = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Archived Product' }),
      headers: headers('archived-product'),
    }),
    201
  );
  await json(
    await call(store, owner, 'PATCH', `/v1/products/${archivedProduct.id}`, {
      body: { expectedVersion: 1, changes: { isArchived: true } },
    }),
    200
  );

  for (const body of [
    {
      expectedVersion: 3,
      links: [
        { productId: prodMember.id, mode: 'all', itemIds: [] },
        { productId: prodMember.id, mode: 'all', itemIds: [] },
      ],
    },
    { expectedVersion: 3, links: [{ productId: prodMember.id, mode: 'selected', itemIds: [] }] },
    { expectedVersion: 3, links: [{ productId: prodMember.id, mode: 'all', itemIds: [task.id] }] },
    {
      expectedVersion: 3,
      links: [{ productId: prodMember.id, mode: 'selected', itemIds: [task.id, task.id] }],
    },
    { expectedVersion: 3, links: [{ productId: 'bad', mode: 'all', itemIds: [] }] },
    { expectedVersion: 3, links: [], extra: true },
  ]) {
    await errorCode(await call(store, owner, 'PUT', path, { body }), 400, 'invalid_request');
  }
  await errorCode(
    await call(store, owner, 'PUT', path, {
      body: {
        expectedVersion: 3,
        links: [
          {
            productId: prodMember.id,
            mode: 'selected',
            itemIds: ['00000000-0000-7000-8000-0000000000aa'],
          },
        ],
      },
    }),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, owner, 'PUT', path, {
      body: {
        expectedVersion: 3,
        links: [{ productId: prodMember.id, mode: 'selected', itemIds: [foreignTask.id] }],
      },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'PUT', path, {
      body: {
        expectedVersion: 3,
        links: [{ productId: outsiderProduct.id, mode: 'all', itemIds: [] }],
      },
    }),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, owner, 'PUT', path, {
      body: {
        expectedVersion: 3,
        links: [{ productId: archivedProduct.id, mode: 'all', itemIds: [] }],
      },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, owner, 'PUT', path, { body: { expectedVersion: 2, links: [] } }),
    409,
    'conflict'
  );

  expect(workState(store, orgId).projects.get(project.id)?.version).toBe(3);
  expect(workState(store, orgId).projectLinks.get(project.id)).toEqual([]);

  const linked = await json<{ version: number }>(
    await call(store, owner, 'PUT', path, {
      body: {
        expectedVersion: 3,
        links: [{ productId: prodMember.id, mode: 'selected', itemIds: [task.id] }],
      },
    }),
    200
  );
  expect(linked.version).toBe(4);
  const listed = await json<{ data: LinkView[] }>(await call(store, owner, 'GET', path), 200);
  expect(listed.data).toEqual([
    expect.objectContaining({
      productId: prodMember.id,
      mode: 'selected',
      itemIds: [task.id],
    }),
  ]);
});
