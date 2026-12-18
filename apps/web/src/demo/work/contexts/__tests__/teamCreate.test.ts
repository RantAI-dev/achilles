import { expect, test } from 'bun:test';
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

test('POST /work-teams requires People admin, replays, links atomically and rolls back failures', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const admin = addUser(store, orgId, 'admin', 'Admin');
  const member = addUser(store, orgId, 'member', 'Member');

  const product = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/products', {
      body: newProductBody(owner.userId, { name: 'Team Product' }),
      headers: { 'Idempotency-Key': 'team-product' },
    }),
    201
  );
  const body = {
    team: {
      name: 'Social Media',
      handle: 'social-media',
      leadId: member.userId,
      memberIds: [member.userId],
      autoSpace: false,
    },
    settings: { template: 'Marketing', defaultView: 'Calendar' },
    context: { kind: 'product', id: product.id },
    assignment: null,
  };
  await errorCode(
    await call(store, member, 'POST', '/v1/work-teams', {
      body,
      headers: { 'Idempotency-Key': 'no-create' },
    }),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, owner, 'POST', '/v1/work-teams', { body }),
    400,
    'invalid_request'
  );

  const created = await json<{
    teamId: string;
    linkId: string | null;
    itemId: string | null;
    settings: { template: string; defaultView: string; version: number; defaultTypeId: string };
  }>(
    await call(store, owner, 'POST', '/v1/work-teams', {
      body,
      headers: { 'Idempotency-Key': 'create-key' },
    }),
    201
  );
  expect(created.linkId).toBeTruthy();
  expect(created.itemId).toBeNull();
  expect(created.settings).toMatchObject({
    template: 'Marketing',
    defaultView: 'Calendar',
    defaultTypeId: 'content',
    version: 1,
  });
  const replay = await json<typeof created>(
    await call(store, owner, 'POST', '/v1/work-teams', {
      body,
      headers: { 'Idempotency-Key': 'create-key' },
    }),
    201
  );
  expect(replay).toEqual(created);
  await errorCode(
    await call(store, owner, 'POST', '/v1/work-teams', {
      body: { ...body, settings: { template: 'Custom', defaultView: 'Board' } },
      headers: { 'Idempotency-Key': 'create-key' },
    }),
    409,
    'conflict'
  );
  const team = store.teams.get(created.teamId)!;
  expect(team).toMatchObject({ name: 'Social Media', handle: 'social-media', leadId: member.userId });
  const roster = await json<{
    data: Array<{ id: string; teamId: string; responsibility: string; participants: Array<{ userId: string; roleLabel: string }> }>;
  }>(await call(store, owner, 'GET', `/v1/products/${product.id}/teams`), 200);
  expect(roster.data).toHaveLength(1);
  expect(roster.data[0]).toMatchObject({
    id: created.linkId,
    teamId: created.teamId,
    responsibility: 'Delivery',
  });
  expect(roster.data[0].participants).toEqual([{ userId: member.userId, roleLabel: 'Team lead' }]);
  const actions = store.auditLogs.filter((a) => a.orgId === orgId).map((a) => a.action);
  expect(actions).toEqual(expect.arrayContaining(['team.created', 'work.team_linked']));

  // Invalid settings roll back team + roster + settings + audit.
  const invalidHandle = 'marketing-team';
  const teamsBefore = store.teams.size;
  const membersBefore = store.teamMembers.length;
  const auditsBefore = store.auditLogs.length;
  await errorCode(
    await call(store, admin, 'POST', '/v1/work-teams', {
      body: {
        team: {
          name: 'Marketing Team',
          handle: invalidHandle,
          leadId: member.userId,
          memberIds: [member.userId],
          autoSpace: false,
        },
        settings: { template: 'Unknown', defaultView: 'Board' },
        context: null,
        assignment: null,
      },
      headers: { 'Idempotency-Key': 'bad-settings' },
    }),
    400,
    'invalid_request'
  );
  expect([...store.teams.values()].some((t) => t.handle === invalidHandle)).toBe(false);
  expect(store.teams.size).toBe(teamsBefore);
  expect(store.teamMembers.length).toBe(membersBefore);
  expect(store.auditLogs.length).toBe(auditsBefore);

  // Private project hidden from admin rolls back the People team completely.
  const privateProject = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'PRV', visibility: 'private' }),
      headers: { 'Idempotency-Key': 'teams-private-project' },
    }),
    201
  );
  const rolledHandle = 'orphan-candidate';
  await errorCode(
    await call(store, admin, 'POST', '/v1/work-teams', {
      body: {
        team: {
          name: 'Orphan Candidate',
          handle: rolledHandle,
          leadId: admin.userId,
          memberIds: [admin.userId],
          autoSpace: false,
        },
        settings: { template: 'Custom', defaultView: 'Board' },
        context: { kind: 'project', id: privateProject.id },
        assignment: null,
      },
      headers: { 'Idempotency-Key': 'orphan-key' },
    }),
    404,
    'not_found'
  );
  expect([...store.teams.values()].some((t) => t.handle === rolledHandle)).toBe(false);
  expect(store.teamMembers.some((tm) => tm.userId === admin.userId)).toBe(false);

  // Stale item assignment rolls back team creation, then a fresh version succeeds atomically.
  const project = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'ASN' }),
      headers: { 'Idempotency-Key': 'assign-project' },
    }),
    201
  );
  const item = newItemRow(store, orgId, { projectId: project.id, assigneeId: owner.userId });
  const staleHandle = 'stale-assignment';
  await errorCode(
    await call(store, owner, 'POST', '/v1/work-teams', {
      body: {
        team: {
          name: 'Stale Team',
          handle: staleHandle,
          leadId: member.userId,
          memberIds: [member.userId],
          autoSpace: false,
        },
        settings: { template: 'Custom', defaultView: 'Board' },
        context: null,
        assignment: { itemId: item.id, expectedVersion: 99 },
      },
      headers: { 'Idempotency-Key': 'stale-key' },
    }),
    409,
    'conflict'
  );
  expect([...store.teams.values()].some((t) => t.handle === staleHandle)).toBe(false);
  expect(workState(store, orgId).items.get(item.id)?.version).toBe(1);
  expect(workState(store, orgId).items.get(item.id)?.teamId).toBeNull();

  const assigned = await json<typeof created>(
    await call(store, owner, 'POST', '/v1/work-teams', {
      body: {
        team: {
          name: 'Assigned Team',
          handle: 'assigned-team',
          leadId: member.userId,
          memberIds: [member.userId],
          autoSpace: false,
        },
        settings: { template: 'Custom', defaultView: 'Board' },
        context: null,
        assignment: { itemId: item.id, expectedVersion: 1 },
      },
      headers: { 'Idempotency-Key': 'assign-key' },
    }),
    201
  );
  expect(assigned.linkId).toBeNull();
  expect(assigned.itemId).toBe(item.id);
  expect(workState(store, orgId).items.get(item.id)).toMatchObject({
    teamId: assigned.teamId,
    version: 2,
  });
});

test('source=workOnly lists linked-less item teams and validates source', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const member = addUser(store, orgId, 'member', 'Member');
  const team = addTeam(store, orgId, member.userId, [member.userId], { name: 'Unlinked Eng' });
  const project = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'WKO' }),
      headers: { 'Idempotency-Key': 'workonly-project' },
    }),
    201
  );
  newItemRow(store, orgId, {
    projectId: project.id,
    teamId: team.id,
    assigneeId: owner.userId,
  });
  const linked = await json<{ data: unknown[] }>(
    await call(store, owner, 'GET', `/v1/projects/${project.id}/teams`),
    200
  );
  expect(linked.data).toHaveLength(0);
  const workOnly = await json<{
    data: Array<{ id: string | null; teamId: string; isLinked: boolean; openCount: number; version: number | null }>;
  }>(await call(store, owner, 'GET', `/v1/projects/${project.id}/teams?source=workOnly`), 200);
  expect(workOnly.data).toHaveLength(1);
  expect(workOnly.data[0]).toMatchObject({
    id: null,
    teamId: team.id,
    isLinked: false,
    openCount: 1,
    version: null,
  });
  await errorCode(
    await call(store, owner, 'GET', `/v1/projects/${project.id}/teams?source=invalid`),
    400,
    'invalid_request'
  );
});
