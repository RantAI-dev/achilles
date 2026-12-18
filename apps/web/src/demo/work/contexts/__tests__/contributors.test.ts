import { expect, test } from 'bun:test';
import {
  addTeam,
  addUser,
  call,
  createOrg,
  createStore,
  deactivate,
  errorCode,
  json,
  newProductBody,
  newProjectBody,
} from './harness';


test('direct contributors enforce membership, uniqueness, versions and grant no ACL', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const member = addUser(store, orgId, 'member', 'Member');
  const member2 = addUser(store, orgId, 'member', 'Member Two');
  const guest = addUser(store, orgId, 'guest', 'Guest');
  const invited = addUser(store, orgId, 'member', 'Invited');
  store.users.get(invited.userId)!.status = 'invited';

  const product = await json<{ id: string }>(
    await call(store, member, 'POST', '/v1/products', {
      body: newProductBody(member.userId, { name: 'Contrib' }),
      headers: { 'Idempotency-Key': 'contrib-prod' },
    }),
    201
  );
  const path = `/v1/products/${product.id}/contributors`;
  const added = await json<{
    id: string;
    userId: string;
    roleLabel: string;
    version: number;
    displayName: string;
  }>(
    await call(store, member, 'POST', path, {
      body: { userId: owner.userId, roleLabel: 'Legal reviewer' },
      headers: { 'Idempotency-Key': 'contrib-add' },
    }),
    201
  );
  expect(added).toMatchObject({
    userId: owner.userId,
    roleLabel: 'Legal reviewer',
    version: 1,
    displayName: 'Owner',
  });
  expect(
    await json(
      await call(store, member, 'POST', path, {
        body: { userId: owner.userId, roleLabel: 'Legal reviewer' },
        headers: { 'Idempotency-Key': 'contrib-add' },
      }),
      201
    )
  ).toEqual(added);
  await errorCode(
    await call(store, member, 'POST', path, {
      body: { userId: owner.userId, roleLabel: 'Again' },
      headers: { 'Idempotency-Key': 'contrib-dup' },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, member, 'POST', path, {
      body: { userId: guest.userId, roleLabel: 'Guest' },
      headers: { 'Idempotency-Key': 'contrib-guest' },
    }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, member, 'POST', path, {
      body: { userId: invited.userId, roleLabel: 'Invited' },
      headers: { 'Idempotency-Key': 'contrib-invited' },
    }),
    400,
    'invalid_request'
  );
  const updated = await json<typeof added>(
    await call(store, member, 'PATCH', `${path}/${owner.userId}`, {
      body: { roleLabel: 'Lead counsel', expectedVersion: 1 },
    }),
    200
  );
  expect(updated).toMatchObject({ roleLabel: 'Lead counsel', version: 2 });
  await errorCode(
    await call(store, member, 'PATCH', `${path}/${owner.userId}`, {
      body: { roleLabel: 'Stale', expectedVersion: 1 },
    }),
    409,
    'conflict'
  );
  expect((await call(store, member, 'DELETE', `${path}/${owner.userId}?expectedVersion=2`)).status).toBe(204);
  const listed = await json<{ data: unknown[] }>(await call(store, member, 'GET', path), 200);
  expect(listed.data).toHaveLength(0);

  // Direct contributor does not become a product member.
  const privateProduct = await json<{ id: string }>(
    await call(store, member, 'POST', '/v1/products', {
      body: newProductBody(member.userId, { name: 'Private Contrib', visibility: 'private' }),
      headers: { 'Idempotency-Key': 'contrib-private' },
    }),
    201
  );
  const privatePath = `/v1/products/${privateProduct.id}/contributors`;
  await json(
    await call(store, member, 'POST', privatePath, {
      body: { userId: member2.userId, roleLabel: 'Advisor' },
      headers: { 'Idempotency-Key': 'contrib-private-add' },
    }),
    201
  );
  await errorCode(
    await call(store, member2, 'GET', `/v1/products/${privateProduct.id}`),
    404,
    'not_found'
  );
});
