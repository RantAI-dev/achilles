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


test('work-teams queries, pins, roles, settings and team contexts', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const member = addUser(store, orgId, 'member', 'Member');
  const member2 = addUser(store, orgId, 'member', 'Member Two');

  const alpha = addTeam(store, orgId, member.userId, [member.userId], {
    name: 'Alpha Eng',
    handle: 'alpha-eng',
  });
  const legal = addTeam(store, orgId, owner.userId, [owner.userId], {
    name: 'Legal',
    handle: 'legal-ops',
  });
  const project = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'QTE' }),
      headers: { 'Idempotency-Key': 'query-proj' },
    }),
    201
  );
  const product = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Query Product' }),
      headers: { 'Idempotency-Key': 'query-prod' },
    }),
    201
  );
  await json(
    await call(store, owner, 'POST', `/v1/projects/${project.id}/teams`, {
      body: {
        teamId: legal.id,
        responsibility: 'Contract review',
        contactId: owner.userId,
        participants: [{ userId: owner.userId, roleLabel: 'Counsel' }],
      },
      headers: { 'Idempotency-Key': 'legal-link' },
    }),
    201
  );
  await json(
    await call(store, owner, 'POST', `/v1/projects/${project.id}/teams`, {
      body: {
        teamId: alpha.id,
        responsibility: 'Launch execution',
        contactId: member.userId,
        participants: [{ userId: member.userId, roleLabel: 'Engineering PIC' }],
      },
      headers: { 'Idempotency-Key': 'alpha-link' },
    }),
    201
  );
  await json(
    await call(store, owner, 'POST', `/v1/products/${product.id}/contributors`, {
      body: { userId: member.userId, roleLabel: 'Architecture advisor' },
      headers: { 'Idempotency-Key': 'alpha-contrib' },
    }),
    201
  );

  const beforePin = await json<{ data: Array<{ id: string }> }>(
    await call(store, member, 'GET', '/v1/work-teams?mine=true'),
    200
  );
  expect(beforePin.data.map((t) => t.id)).toEqual([alpha.id]);
  expect((await call(store, member, 'PUT', `/v1/me/work-team-pins/${legal.id}`)).status).toBe(204);
  expect((await call(store, member, 'PUT', `/v1/me/work-team-pins/${legal.id}`)).status).toBe(204);
  const afterPin = await json<{
    data: Array<{ id: string; isPinned: boolean; settings: { template: string; version: number } }>;
  }>(await call(store, member, 'GET', '/v1/work-teams?mine=true'), 200);
  expect(afterPin.data.map((t) => t.id)).toEqual([alpha.id, legal.id]);
  expect(afterPin.data.find((t) => t.id === legal.id)?.isPinned).toBe(true);
  const ownerView = await json<{ data: Array<{ id: string; isPinned: boolean }> }>(
    await call(store, owner, 'GET', '/v1/work-teams'),
    200
  );
  expect(ownerView.data.find((t) => t.id === legal.id)?.isPinned).toBe(false);
  const focused = await json<{ data: Array<{ id: string }> }>(
    await call(store, member, 'GET', `/v1/work-teams?mine=true&projectId=${project.id}`),
    200
  );
  expect(focused.data.map((t) => t.id)).toEqual([alpha.id, legal.id]);
  const byHandle = await json<{ data: Array<{ id: string }> }>(
    await call(store, member, 'GET', '/v1/work-teams?q=legal-ops'),
    200
  );
  expect(byHandle.data.map((t) => t.id)).toEqual([legal.id]);
  await errorCode(
    await call(store, member, 'GET', `/v1/work-teams?projectId=${project.id}&productId=${product.id}`),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, member, 'GET', '/v1/work-teams?unknown=1'),
    400,
    'invalid_request'
  );
  const page1 = await json<{ data: Array<{ id: string }>; nextCursor: string | null }>(
    await call(store, member, 'GET', '/v1/work-teams?limit=1'),
    200
  );
  expect(page1.data.map((t) => t.id)).toEqual([alpha.id]);
  expect(page1.nextCursor).toBeTruthy();
  const page2 = await json<{ data: Array<{ id: string }>; nextCursor: string | null }>(
    await call(store, member, 'GET', `/v1/work-teams?limit=1&cursor=${page1.nextCursor}`),
    200
  );
  expect(page2.data.map((t) => t.id)).toEqual([legal.id]);
  expect(page2.nextCursor).toBeNull();
  expect((await call(store, member, 'DELETE', `/v1/me/work-team-pins/${legal.id}`)).status).toBe(204);
  expect((await call(store, member, 'DELETE', `/v1/me/work-team-pins/${legal.id}`)).status).toBe(204);

  const roles = await json<{
    data: Array<{
      contextType: string;
      contextId: string;
      teamId: string | null;
      roleLabel: string;
      responsibility: string | null;
      isIndividual: boolean;
    }>;
  }>(await call(store, member, 'GET', `/v1/work-people/${member.userId}/roles`), 200);
  expect(roles.data).toHaveLength(2);
  expect(roles.data.find((r) => !r.isIndividual)).toMatchObject({
    contextType: 'project',
    contextId: project.id,
    teamId: alpha.id,
    roleLabel: 'Engineering PIC',
    responsibility: 'Launch execution',
  });
  expect(roles.data.find((r) => r.isIndividual)).toMatchObject({
    contextType: 'product',
    contextId: product.id,
    teamId: null,
    roleLabel: 'Architecture advisor',
    responsibility: null,
  });

  const contexts = await json<{
    data: Array<{
      contextType: string;
      contextId: string;
      participantCount: number;
      canManageParticipation: boolean;
    }>;
  }>(await call(store, member, 'GET', `/v1/work-teams/${alpha.id}/contexts`), 200);
  expect(contexts.data).toHaveLength(1);
  expect(contexts.data[0]).toMatchObject({
    contextType: 'project',
    contextId: project.id,
    participantCount: 1,
  });

  const settings = await json<{
    teamId: string;
    template: string;
    defaultView: string;
    defaultTypeId: string;
    stages: { todo: string; inProgress: string; inReview: string; done: string };
    version: number;
  }>(await call(store, member, 'GET', `/v1/work-teams/${alpha.id}/settings`), 200);
  expect(settings).toMatchObject({
    teamId: alpha.id,
    template: 'Custom',
    defaultView: 'Board',
    defaultTypeId: 'task',
    version: 1,
  });
  await errorCode(
    await call(store, member2, 'PATCH', `/v1/work-teams/${alpha.id}/settings`, {
      body: { template: 'Marketing', defaultView: 'Calendar', expectedVersion: 1 },
    }),
    403,
    'permission_denied'
  );
  const updated = await json<typeof settings>(
    await call(store, member, 'PATCH', `/v1/work-teams/${alpha.id}/settings`, {
      body: {
        template: 'Marketing',
        defaultView: 'Calendar',
        stages: {
          todo: 'Preparing',
          inProgress: 'In review',
          inReview: 'Scheduled',
          done: 'Published',
        },
        expectedVersion: 1,
      },
    }),
    200
  );
  expect(updated).toMatchObject({
    template: 'Marketing',
    defaultView: 'Calendar',
    defaultTypeId: 'content',
    version: 2,
  });
  expect(updated.stages.todo).toBe('Preparing');
  await errorCode(
    await call(store, member, 'PATCH', `/v1/work-teams/${alpha.id}/settings`, {
      body: { template: 'Custom', defaultView: 'Board', expectedVersion: 1 },
    }),
    409,
    'conflict'
  );
  expect(store.teamMembers.filter((tm) => tm.teamId === alpha.id)).toHaveLength(1);
});
