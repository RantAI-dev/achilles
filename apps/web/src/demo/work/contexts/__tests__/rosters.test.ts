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

test('team links: idempotent create, local edits, validation, active filtering and safe unlink', async () => {
  const store = createStore();
  const orgId = createOrg(store);
  const owner = addUser(store, orgId, 'owner', 'Owner');
  const admin = addUser(store, orgId, 'admin', 'Admin');
  const member = addUser(store, orgId, 'member', 'Member');
  const member2 = addUser(store, orgId, 'member', 'Member Two');
  const outsider = addUser(store, orgId, 'member', 'Outsider');
  const guest = addUser(store, orgId, 'guest', 'Guest');
  const outsiderOrg = createOrg(store, 'Other Org');
  const otherOrgOwner = addUser(store, outsiderOrg, 'owner', 'Other Owner');

  const team = addTeam(store, orgId, member.userId, [member.userId, member2.userId], {
    name: 'Launch Squad',
    handle: 'launch-squad',
  });
  const product = await json<{ id: string }>(
    await call(store, member, 'POST', '/v1/products', {
      body: newProductBody(member.userId, { name: 'Achilles' }),
      headers: { 'Idempotency-Key': 'ros-product' },
    }),
    201
  );
  const project = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'ROS' }),
      headers: { 'Idempotency-Key': 'ros-project' },
    }),
    201
  );

  const productTeams = `/v1/products/${product.id}/teams`;
  const projectTeams = `/v1/projects/${project.id}/teams`;
  const linkBody = {
    teamId: team.id,
    responsibility: 'Product launch',
    contactId: member.userId,
    participants: [
      { userId: member.userId, roleLabel: 'Product lead' },
      { userId: member2.userId, roleLabel: 'Product liaison' },
    ],
  };
  const created = await json<{
    id: string;
    teamId: string;
    responsibility: string;
    contactId: string | null;
    hasMissingContact: boolean;
    myRoleLabel: string | null;
    participants: Array<{ userId: string; roleLabel: string }>;
    version: number;
    canManageParticipation: boolean;
  }>(
    await call(store, member, 'POST', productTeams, {
      body: linkBody,
      headers: { 'Idempotency-Key': 'link-key' },
    }),
    201
  );
  expect(created).toMatchObject({
    teamId: team.id,
    responsibility: 'Product launch',
    contactId: member.userId,
    hasMissingContact: false,
    myRoleLabel: 'Product lead',
    version: 1,
    canManageParticipation: true,
  });
  expect(created.participants.map((p) => p.userId)).toEqual(
    [member.userId, member2.userId].sort()
  );

  const replay = await json<typeof created>(
    await call(store, member, 'POST', productTeams, {
      body: linkBody,
      headers: { 'Idempotency-Key': 'link-key' },
    }),
    201
  );
  expect(replay).toEqual(created);
  await errorCode(
    await call(store, member, 'POST', productTeams, {
      body: { ...linkBody, responsibility: 'Changed' },
      headers: { 'Idempotency-Key': 'link-key' },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, member, 'POST', productTeams, {
      body: linkBody,
      headers: { 'Idempotency-Key': 'other-link-key' },
    }),
    409,
    'conflict'
  );

  await json(
    await call(store, owner, 'POST', projectTeams, {
      body: {
        teamId: team.id,
        responsibility: 'Q4 Launch',
        contactId: member2.userId,
        participants: [{ userId: member2.userId, roleLabel: 'Engineering PIC' }],
      },
      headers: { 'Idempotency-Key': 'project-link' },
    }),
    201
  );
  const patched = await json<typeof created>(
    await call(store, member, 'PATCH', `${productTeams}/${team.id}`, {
      body: {
        teamId: team.id,
        responsibility: 'Launch communications',
        contactId: member.userId,
        participants: linkBody.participants,
        expectedVersion: 1,
      },
    }),
    200
  );
  expect(patched).toMatchObject({ responsibility: 'Launch communications', version: 2 });
  const projectRows = await json<{ data: Array<{ responsibility: string; version: number }> }>(
    await call(store, owner, 'GET', projectTeams),
    200
  );
  expect(projectRows.data).toHaveLength(1);
  expect(projectRows.data[0]).toMatchObject({ responsibility: 'Q4 Launch', version: 1 });

  await errorCode(
    await call(store, member, 'PATCH', `${productTeams}/${team.id}`, {
      body: { ...linkBody, expectedVersion: 1 },
    }),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, member, 'PATCH', `${productTeams}/${team.id}`, {
      body: { ...linkBody, contactId: outsider.userId, expectedVersion: 2 },
    }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, member, 'PATCH', `${productTeams}/${team.id}`, {
      body: {
        ...linkBody,
        participants: [
          { userId: member.userId, roleLabel: 'A' },
          { userId: member.userId, roleLabel: 'B' },
        ],
        expectedVersion: 2,
      },
    }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, member, 'PATCH', `${productTeams}/${team.id}`, {
      body: {
        ...linkBody,
        participants: [
          ...linkBody.participants,
          { userId: outsider.userId, roleLabel: 'Outsider' },
        ],
        expectedVersion: 2,
      },
    }),
    400,
    'invalid_request'
  );
  await errorCode(
    await call(store, member2, 'DELETE', `${productTeams}/${team.id}?expectedVersion=2`),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, member, 'DELETE', `${productTeams}/${team.id}?expectedVersion=1`),
    409,
    'conflict'
  );
  await errorCode(
    await call(store, member, 'DELETE', `${productTeams}/${team.id}`),
    400,
    'invalid_request'
  );
  expect(
    (await call(store, member, 'DELETE', `${productTeams}/${team.id}?expectedVersion=2`)).status
  ).toBe(204);
  expect(store.teams.get(team.id)?.id).toBe(team.id);
  expect(store.teamMembers.filter((tm) => tm.teamId === team.id)).toHaveLength(2);
  const projectStill = await json<{ data: unknown[] }>(
    await call(store, owner, 'GET', projectTeams),
    200
  );
  expect(projectStill.data).toHaveLength(1);
  const relinked = await json<typeof created>(
    await call(store, member, 'POST', productTeams, {
      body: linkBody,
      headers: { 'Idempotency-Key': 'relink-key' },
    }),
    201
  );
  expect(relinked.version).toBe(1);
  expect(relinked.id).not.toBe(created.id);

  // Participants are filtered by current active team membership; missing contact is flagged.
  const backup = addUser(store, orgId, 'member', 'Backup');
  const ops = addTeam(store, orgId, backup.userId, [backup.userId, member.userId], {
    name: 'Release Ops',
  });
  await json(
    await call(store, member, 'POST', productTeams, {
      body: {
        teamId: ops.id,
        responsibility: 'Release',
        contactId: member.userId,
        participants: [
          { userId: member.userId, roleLabel: 'Primary' },
          { userId: backup.userId, roleLabel: 'Backup' },
        ],
      },
      headers: { 'Idempotency-Key': 'ops-link' },
    }),
    201
  );
  deactivate(store, orgId, member.userId);
  const afterDeactivate = await json<{
    data: Array<{
      teamId: string;
      contactId: string | null;
      hasMissingContact: boolean;
      participants: Array<{ userId: string; roleLabel: string }>;
    }>;
  }>(await call(store, backup, 'GET', productTeams), 200);
  const opsRow = afterDeactivate.data.find((row) => row.teamId === ops.id)!;
  expect(opsRow).toMatchObject({ contactId: null, hasMissingContact: true });
  expect(opsRow.participants.map((p) => p.userId)).toEqual([backup.userId]);
  const opsLink = ops.id;
  await errorCode(
    await call(store, owner, 'PATCH', `${productTeams}/${opsLink}`, {
      body: {
        responsibility: 'Release',
        contactId: member.userId,
        participants: [
          { userId: member.userId, roleLabel: 'Primary' },
          { userId: backup.userId, roleLabel: 'Backup' },
        ],
        expectedVersion: 1,
      },
    }),
    400,
    'invalid_request'
  );
  const recovered = await json<typeof created>(
    await call(store, owner, 'PATCH', `${productTeams}/${ops.id}`, {
      body: {
        responsibility: 'Release',
        contactId: backup.userId,
        participants: [{ userId: backup.userId, roleLabel: 'Release lead' }],
        expectedVersion: 1,
      },
    }),
    200
  );
  expect(recovered).toMatchObject({
    contactId: backup.userId,
    hasMissingContact: false,
    version: 2,
  });

  // Private project hidden from a team participant; linking/participation grants no ACL.
  const privateProject = await json<{ id: string }>(
    await call(store, owner, 'POST', '/v1/projects', {
      body: newProjectBody(owner.userId, { key: 'PRV', visibility: 'private' }),
      headers: { 'Idempotency-Key': 'private-project' },
    }),
    201
  );
  await json(
    await call(store, owner, 'POST', `/v1/projects/${privateProject.id}/teams`, {
      body: {
        teamId: team.id,
        responsibility: 'Secret delivery',
        contactId: member2.userId,
        participants: [{ userId: member2.userId, roleLabel: 'Secret lead' }],
      },
      headers: { 'Idempotency-Key': 'secret-link' },
    }),
    201
  );
  await errorCode(
    await call(store, backup, 'GET', `/v1/projects/${privateProject.id}/teams`),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, backup, 'GET', `/v1/projects/${privateProject.id}/contributors`),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, backup, 'GET', `/v1/work-teams?projectId=${privateProject.id}`),
    404,
    'not_found'
  );
  const ownerTeams = await json<{ data: Array<{ id: string; contextCount: number }> }>(
    await call(store, owner, 'GET', '/v1/work-teams'),
    200
  );
  const backupTeams = await json<{ data: Array<{ id: string; contextCount: number }> }>(
    await call(store, backup, 'GET', '/v1/work-teams'),
    200
  );
  expect(ownerTeams.data.find((t) => t.id === team.id)?.contextCount).toBe(3);
  expect(backupTeams.data.find((t) => t.id === team.id)?.contextCount).toBe(2);
  const backupContexts = await json<{ data: Array<{ contextId: string }> }>(
    await call(store, backup, 'GET', `/v1/work-teams/${team.id}/contexts`),
    200
  );
  expect(backupContexts.data.map((r) => r.contextId)).toEqual([project.id, product.id]);
  await errorCode(
    await call(store, admin, 'GET', `/v1/projects/${privateProject.id}/teams`),
    404,
    'not_found'
  );

  // Cross-org and guest boundaries.
  await errorCode(
    await call(store, otherOrgOwner, 'GET', productTeams),
    404,
    'not_found'
  );
  await errorCode(
    await call(store, otherOrgOwner, 'PUT', `/v1/me/work-team-pins/${team.id}`),
    404,
    'not_found'
  );
  await errorCode(await call(store, guest, 'GET', '/v1/work-teams'), 403, 'permission_denied');
  await errorCode(
    await call(store, guest, 'PUT', `/v1/me/work-team-pins/${team.id}`),
    403,
    'permission_denied'
  );
  await errorCode(
    await call(store, guest, 'GET', `/v1/work-people/${backup.userId}/roles`),
    403,
    'permission_denied'
  );
  expect(admin.orgId).toBe(orgId);
});
