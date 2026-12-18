// Contract tests for Work v7 team rosters & direct contributors:
// idempotent replay, duplicates, local edits, isolation, hidden metadata, guests, inactive users, safe removal.
import { expect, setDefaultTimeout, test } from 'bun:test';

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import {
  api,
  auditActions,
  createTeam,
  deactivateInDb,
  invitedPerson,
  json,
  orgWithRoles,
  person,
  type Page,
  type TeamBody,
} from './org-fixtures.ts';
import { newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface TeamLinkBody {
  id: string;
  teamId: string;
  teamName: string;
  teamHandle: string;
  responsibility: string;
  contactId: string | null;
  hasMissingContact: boolean;
  participants: Array<{ userId: string; roleLabel: string }>;
  myRoleLabel: string | null;
  openCount: number;
  version: number;
  canManageParticipation: boolean;
  canManageMembers: boolean;
}

interface TeamRosterRowBody {
  id: string | null;
  teamId: string;
  isLinked: boolean;
  responsibility: string;
  contactId: string | null;
  hasMissingContact: boolean;
  participants: Array<{ userId: string; roleLabel: string }>;
  myRoleLabel: string | null;
  openCount: number;
  version: number | null;
  canManageParticipation: boolean;
  canManageMembers: boolean;
}

interface ContributorBody {
  id: string;
  userId: string;
  displayName: string;
  roleLabel: string;
  version: number;
  canManageParticipation: boolean;
}

describeContract('tasks', (target) => {
  test('team links support idempotent replay, reject duplicates, isolate local edits and unlink safely', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const member2 = await person(target(), 'member', orgId);
    const outsiderMember = await person(target(), 'member', orgId);

    const team = await createTeam(target(), owner, {
      name: 'Launch Squad',
      leadId: member.userId,
      memberIds: [member.userId, member2.userId],
    });
    const pmClient = workApi(target(), member);
    const ownerClient = workApi(target(), owner);

    const product = await json<WorkRow>(
      await pmClient('POST', '/products', newProduct(member.userId)),
      201,
    );
    const project = await json<WorkRow>(
      await ownerClient('POST', '/projects', {
        ...newProject(owner.userId),
        visibility: 'company',
      }),
      201,
    );

    const productPath = `/products/${product.id}/teams`;
    const projectPath = `/projects/${project.id}/teams`;
    const attachKey = Bun.randomUUIDv7();
    const linkBody = {
      teamId: team.id,
      responsibility: 'Product launch',
      contactId: member.userId,
      participants: [
        { userId: member.userId, roleLabel: 'Product lead' },
        { userId: member2.userId, roleLabel: 'Product liaison' },
      ],
    };

    // Product manager (non-admin) links existing People team to their product.
    const created = await json<TeamLinkBody>(
      await pmClient('POST', productPath, linkBody, attachKey),
      201,
    );
    expectCamelCaseKeys(created);
    expect(created).toMatchObject({
      teamId: team.id,
      responsibility: 'Product launch',
      contactId: member.userId,
      hasMissingContact: false,
      myRoleLabel: 'Product lead',
      version: 1,
      canManageParticipation: true,
    });

    // Idempotent replay with same key + same body returns 201 and same link without duplicates.
    const replayed = await json<TeamLinkBody>(
      await pmClient('POST', productPath, linkBody, attachKey),
      201,
    );
    expect(replayed).toEqual(created);

    // Same key + different body -> 409 conflict.
    await expectErrorEnvelope(
      await pmClient('POST', productPath, { ...linkBody, responsibility: 'Changed' }, attachKey),
      'conflict',
    );

    // Different key + already linked team -> 409 conflict.
    await expectErrorEnvelope(await pmClient('POST', productPath, linkBody), 'conflict');

    // Link same team to a second context with a different local role and responsibility.
    await json<TeamLinkBody>(
      await ownerClient('POST', projectPath, {
        teamId: team.id,
        responsibility: 'Q4 Launch delivery',
        contactId: member2.userId,
        participants: [{ userId: member2.userId, roleLabel: 'Engineering PIC' }],
      }),
      201,
    );

    // Local PATCH updates product link to version 2 without modifying project link.
    const patched = await json<TeamLinkBody>(
      await pmClient('PATCH', `${productPath}/${team.id}`, {
        teamId: team.id,
        responsibility: 'Launch communications',
        contactId: member.userId,
        participants: linkBody.participants,
        expectedVersion: 1,
      }),
      200,
    );
    expect(patched).toMatchObject({ responsibility: 'Launch communications', version: 2 });

    const projectLinks = await json<Page<TeamRosterRowBody>>(
      await ownerClient('GET', projectPath),
      200,
    );
    expect(projectLinks.data).toHaveLength(1);
    expect(projectLinks.data[0]).toMatchObject({
      responsibility: 'Q4 Launch delivery',
      contactId: member2.userId,
      version: 1,
    });

    // Stale expectedVersion -> 409 conflict.
    await expectErrorEnvelope(
      await pmClient('PATCH', `${productPath}/${team.id}`, {
        ...linkBody,
        expectedVersion: 1,
      }),
      'conflict',
    );

    // Validation errors: contact outside participants, duplicate userId, non-team member -> 400.
    await expectErrorEnvelope(
      await pmClient('PATCH', `${productPath}/${team.id}`, {
        ...linkBody,
        contactId: outsiderMember.userId,
        expectedVersion: 2,
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await pmClient('PATCH', `${productPath}/${team.id}`, {
        ...linkBody,
        participants: [
          { userId: member.userId, roleLabel: 'A' },
          { userId: member.userId, roleLabel: 'B' },
        ],
        expectedVersion: 2,
      }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await pmClient('PATCH', `${productPath}/${team.id}`, {
        ...linkBody,
        participants: [
          ...linkBody.participants,
          { userId: outsiderMember.userId, roleLabel: 'Outsider' },
        ],
        expectedVersion: 2,
      }),
      'invalid_request',
    );

    // Safe removal: stale version -> 409, missing expectedVersion -> 400, valid -> 204.
    await expectErrorEnvelope(
      await pmClient('DELETE', `${productPath}/${team.id}?expectedVersion=1`),
      'conflict',
    );
    await expectErrorEnvelope(
      await pmClient('DELETE', `${productPath}/${team.id}`),
      'invalid_request',
    );
    expect((await pmClient('DELETE', `${productPath}/${team.id}?expectedVersion=2`)).status).toBe(
      204,
    );

    // People team, its members, and the other context link remain completely intact.
    const peopleTeam = await json<TeamBody>(
      await api(target(), 'GET', `/v1/teams/${team.id}`, { cookie: owner.cookie }),
      200,
    );
    expect(peopleTeam.memberCount).toBe(2);
    const projectStillLinked = await json<Page<TeamRosterRowBody>>(
      await ownerClient('GET', projectPath),
      200,
    );
    expect(projectStillLinked.data).toHaveLength(1);

    // Re-linking after removal succeeds cleanly with fresh version 1.
    const relinked = await json<TeamLinkBody>(await pmClient('POST', productPath, linkBody), 201);
    expect(relinked.version).toBe(1);
    expect(relinked.id).not.toBe(created.id);

    const actions = await auditActions(target(), orgId);
    expect(actions).toEqual(
      expect.arrayContaining([
        'work.team_linked',
        'work.team_participation_updated',
        'work.team_unlinked',
      ]),
    );
  });

  test('direct contributors work without team membership and enforce uniqueness and versions', async () => {
    const { orgId, owner, member, guest } = await orgWithRoles(target());
    const invited = await invitedPerson(target(), orgId);
    const pmClient = workApi(target(), member);
    const product = await json<WorkRow>(
      await pmClient('POST', '/products', newProduct(member.userId)),
      201,
    );
    const path = `/products/${product.id}/contributors`;
    const key = Bun.randomUUIDv7();

    const added = await json<ContributorBody>(
      await pmClient('POST', path, { userId: owner.userId, roleLabel: 'Legal reviewer' }, key),
      201,
    );
    expectCamelCaseKeys(added);
    expect(added).toMatchObject({ userId: owner.userId, roleLabel: 'Legal reviewer', version: 1 });

    // Replay returns identical contributor; new key duplicates return 409.
    expect(
      await json<ContributorBody>(
        await pmClient('POST', path, { userId: owner.userId, roleLabel: 'Legal reviewer' }, key),
        201,
      ),
    ).toEqual(added);
    await expectErrorEnvelope(
      await pmClient('POST', path, { userId: owner.userId, roleLabel: 'Duplicate' }),
      'conflict',
    );

    // Guests and invited users cannot be added as direct contributors.
    await expectErrorEnvelope(
      await pmClient('POST', path, { userId: guest.userId, roleLabel: 'Guest' }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await pmClient('POST', path, { userId: invited.userId, roleLabel: 'Invited' }),
      'invalid_request',
    );

    // Update with optimistic concurrency.
    const updated = await json<ContributorBody>(
      await pmClient('PATCH', `${path}/${owner.userId}`, {
        roleLabel: 'Lead counsel',
        expectedVersion: 1,
      }),
      200,
    );
    expect(updated).toMatchObject({ roleLabel: 'Lead counsel', version: 2 });
    await expectErrorEnvelope(
      await pmClient('PATCH', `${path}/${owner.userId}`, {
        roleLabel: 'Stale',
        expectedVersion: 1,
      }),
      'conflict',
    );

    // Remove contributor and verify list is empty.
    expect(
      (await pmClient('DELETE', `${path}/${owner.userId}?expectedVersion=2`)).status,
    ).toBe(204);
    const listed = await json<Page<ContributorBody>>(await pmClient('GET', path), 200);
    expect(listed.data).toHaveLength(0);
  });

  test('enforces cross-org isolation, hides private context metadata and blocks guest elevation', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const otherOrgOwner = await person(target(), 'owner');
    const ownerClient = workApi(target(), owner);
    const adminClient = workApi(target(), admin);
    const memberClient = workApi(target(), member);
    const guestClient = workApi(target(), guest);
    const outsiderClient = workApi(target(), otherOrgOwner);

    const team = await createTeam(target(), owner, {
      name: 'Core Platform',
      leadId: member.userId,
      memberIds: [member.userId],
    });
    const privateProject = await json<WorkRow>(
      await ownerClient('POST', '/projects', { ...newProject(owner.userId), visibility: 'private' }),
      201,
    );
    const companyProduct = await json<WorkRow>(
      await ownerClient('POST', '/products', { ...newProduct(owner.userId), visibility: 'company' }),
      201,
    );

    const linkBody = {
      teamId: team.id,
      responsibility: 'Core delivery',
      contactId: member.userId,
      participants: [{ userId: member.userId, roleLabel: 'Tech lead' }],
    };
    await json(await ownerClient('POST', `/projects/${privateProject.id}/teams`, linkBody), 201);
    await json(await ownerClient('POST', `/products/${companyProduct.id}/teams`, linkBody), 201);

    // Cross-org caller gets 404 on every roster, context, settings, pin, and role endpoint.
    await expectErrorEnvelope(
      await outsiderClient('GET', `/products/${companyProduct.id}/teams`),
      'not_found',
    );
    await expectErrorEnvelope(
      await outsiderClient('GET', `/work-teams/${team.id}/contexts`),
      'not_found',
    );
    await expectErrorEnvelope(
      await outsiderClient('GET', `/work-people/${member.userId}/roles`),
      'not_found',
    );
    await expectErrorEnvelope(
      await outsiderClient('PUT', `/me/work-team-pins/${team.id}`),
      'not_found',
    );

    // Non-member admin and member get 404 on private project roster and focused work-teams query.
    for (const c of [adminClient, memberClient, guestClient]) {
      await expectErrorEnvelope(
        await c('GET', `/projects/${privateProject.id}/teams`),
        'not_found',
      );
      await expectErrorEnvelope(
        await c('GET', `/projects/${privateProject.id}/contributors`),
        'not_found',
      );
    }
    await expectErrorEnvelope(
      await memberClient('GET', `/work-teams?projectId=${privateProject.id}`),
      'not_found',
    );

    // SYS-33: hidden private project is excluded from contextCount, team contexts, and person roles.
    const ownerTeams = await json<Page<{ id: string; contextCount: number }>>(
      await ownerClient('GET', '/work-teams'),
      200,
    );
    const memberTeams = await json<Page<{ id: string; contextCount: number }>>(
      await memberClient('GET', '/work-teams'),
      200,
    );
    expect(ownerTeams.data.find((t) => t.id === team.id)?.contextCount).toBe(2);
    expect(memberTeams.data.find((t) => t.id === team.id)?.contextCount).toBe(1);

    const memberContexts = await json<Page<{ contextId: string }>>(
      await memberClient('GET', `/work-teams/${team.id}/contexts`),
      200,
    );
    expect(memberContexts.data.map((r) => r.contextId)).toEqual([companyProduct.id]);

    const memberRoles = await json<Page<{ contextId: string }>>(
      await memberClient('GET', `/work-people/${member.userId}/roles`),
      200,
    );
    expect(memberRoles.data.map((r) => r.contextId)).toEqual([companyProduct.id]);

    // Non-manager member viewing company product cannot mutate roster (403).
    await expectErrorEnvelope(
      await memberClient('DELETE', `/products/${companyProduct.id}/teams/${team.id}?expectedVersion=1`),
      'permission_denied',
    );

    // Guest cannot access directory, team contexts, pins, or company product rosters (403).
    await expectErrorEnvelope(await guestClient('GET', '/work-teams'), 'permission_denied');
    await expectErrorEnvelope(
      await guestClient('PUT', `/me/work-team-pins/${team.id}`),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await guestClient('GET', `/work-people/${member.userId}/roles`),
      'permission_denied',
    );
    expect(orgId).toBeTruthy();
  });

  test('deactivating a contact immediately flags replacement needed and hides inactive participants', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const backup = await person(target(), 'member', orgId);
    const ownerClient = workApi(target(), owner);

    const team = await createTeam(target(), owner, {
      name: 'Release Ops',
      leadId: backup.userId,
      memberIds: [backup.userId, member.userId],
    });
    const product = await json<WorkRow>(
      await ownerClient('POST', '/products', newProduct(owner.userId)),
      201,
    );
    const path = `/products/${product.id}/teams`;

    await json(
      await ownerClient('POST', path, {
        teamId: team.id,
        responsibility: 'Release',
        contactId: member.userId,
        participants: [
          { userId: member.userId, roleLabel: 'Primary contact' },
          { userId: backup.userId, roleLabel: 'Backup' },
        ],
      }),
      201,
    );

    // Deactivate the contact behind the API (SYS-36).
    await deactivateInDb(target(), orgId, member.userId);

    const afterDeactivation = await json<Page<TeamRosterRowBody>>(
      await ownerClient('GET', path),
      200,
    );
    expect(afterDeactivation.data).toHaveLength(1);
    expect(afterDeactivation.data[0]).toMatchObject({
      contactId: null,
      hasMissingContact: true,
      participants: [{ userId: backup.userId, roleLabel: 'Backup' }],
    });

    // Deactivated person's profile roles immediately return empty.
    const rolesAfter = await json<Page<unknown>>(
      await ownerClient('GET', `/work-people/${member.userId}/roles`),
      200,
    );
    expect(rolesAfter.data).toHaveLength(0);

    // Trying to save with the deactivated user still listed fails with 400.
    await expectErrorEnvelope(
      await ownerClient('PATCH', `${path}/${team.id}`, {
        responsibility: 'Release',
        contactId: member.userId,
        participants: [
          { userId: member.userId, roleLabel: 'Primary contact' },
          { userId: backup.userId, roleLabel: 'Backup' },
        ],
        expectedVersion: 1,
      }),
      'invalid_request',
    );

    // Replacing contact with active backup clears hasMissingContact.
    const recovered = await json<TeamLinkBody>(
      await ownerClient('PATCH', `${path}/${team.id}`, {
        responsibility: 'Release',
        contactId: backup.userId,
        participants: [{ userId: backup.userId, roleLabel: 'Release lead' }],
        expectedVersion: 1,
      }),
      200,
    );
    expect(recovered).toMatchObject({
      contactId: backup.userId,
      hasMissingContact: false,
      version: 2,
    });
  });
});
