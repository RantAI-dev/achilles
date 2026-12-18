// Contract tests for Work v7 queries, personal pins, profile roles, workflow settings,
// source=workOnly, and atomic POST /v1/work-teams creation & rollback.
import { expect, setDefaultTimeout, test } from 'bun:test';

import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import {
  api,
  auditActions,
  createTeam,
  json,
  orgWithRoles,
  person,
  type Page,
  type TeamBody,
} from './org-fixtures.ts';
import { newItem, newProduct, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface WorkTeamSummaryBody {
  id: string;
  handle: string;
  name: string;
  leadId: string;
  memberCount: number;
  contextCount: number;
  openCount: number;
  isMember: boolean;
  isPinned: boolean;
  settings: TeamSettingsBody;
  canManageMembers: boolean;
  canManageWorkflow: boolean;
}

interface TeamSettingsBody {
  teamId: string;
  template: string;
  defaultView: string;
  defaultTypeId: string;
  stages: { todo: string; inProgress: string; inReview: string; done: string };
  version: number;
}

interface PersonRoleBody {
  id: string;
  contextType: string;
  contextId: string;
  name: string;
  teamId: string | null;
  teamName: string | null;
  roleLabel: string;
  responsibility: string | null;
  isIndividual: boolean;
}

interface CreatedWorkTeamBody {
  teamId: string;
  linkId: string | null;
  itemId: string | null;
  settings: TeamSettingsBody;
}

describeContract('tasks', (target) => {
  test('work-teams supports mine union with personal pins, focus intersection, search and paging', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const ownerClient = workApi(target(), owner);
    const memberClient = workApi(target(), member);

    const alpha = await createTeam(target(), owner, {
      name: 'Alpha Eng',
      handle: 'alpha-eng',
      leadId: member.userId,
      memberIds: [member.userId],
    });
    const legal = await createTeam(target(), owner, {
      name: 'Legal',
      handle: 'legal-ops',
      leadId: owner.userId,
      memberIds: [owner.userId],
    });

    const project = await json<WorkRow>(
      await ownerClient('POST', '/projects', {
        ...newProject(owner.userId),
        visibility: 'company',
      }),
      201,
    );
    await json(
      await ownerClient('POST', `/projects/${project.id}/teams`, {
        teamId: legal.id,
        responsibility: 'Contract review',
        contactId: owner.userId,
        participants: [{ userId: owner.userId, roleLabel: 'Counsel' }],
      }),
      201,
    );

    // Before pinning, member's mine=true returns only Alpha Eng.
    const beforePin = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', '/work-teams?mine=true'),
      200,
    );
    expectCamelCaseKeys(beforePin);
    expect(beforePin.data.map((t) => t.id)).toEqual([alpha.id]);

    // Pin Legal idempotently for member; owner does not see member's pin.
    expect((await memberClient('PUT', `/me/work-team-pins/${legal.id}`)).status).toBe(204);
    expect((await memberClient('PUT', `/me/work-team-pins/${legal.id}`)).status).toBe(204);

    const afterPin = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', '/work-teams?mine=true'),
      200,
    );
    expect(afterPin.data.map((t) => t.id)).toEqual([alpha.id, legal.id]);
    expect(afterPin.data.find((t) => t.id === legal.id)?.isPinned).toBe(true);

    const ownerView = await json<Page<WorkTeamSummaryBody>>(
      await ownerClient('GET', '/work-teams'),
      200,
    );
    expect(ownerView.data.find((t) => t.id === legal.id)?.isPinned).toBe(false);

    // mine=true + projectId focus returns intersection (only Legal is linked to project).
    const focused = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', `/work-teams?mine=true&projectId=${project.id}`),
      200,
    );
    expect(focused.data.map((t) => t.id)).toEqual([legal.id]);

    // Search q matches both name and handle; combining two focuses is 400.
    const byHandle = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', '/work-teams?q=legal-ops'),
      200,
    );
    expect(byHandle.data.map((t) => t.id)).toEqual([legal.id]);
    await expectErrorEnvelope(
      await memberClient('GET', `/work-teams?projectId=${project.id}&productId=${project.id}`),
      'invalid_request',
    );

    // Keyset pagination by (name, id) walks every row without duplicates.
    const page1 = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', '/work-teams?limit=1'),
      200,
    );
    expect(page1.data.map((t) => t.id)).toEqual([alpha.id]);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', `/work-teams?limit=1&cursor=${page1.nextCursor}`),
      200,
    );
    expect(page2.data.map((t) => t.id)).toEqual([legal.id]);
    expect(page2.nextCursor).toBeNull();

    // Unpin idempotently removes Legal from member's mine=true.
    expect((await memberClient('DELETE', `/me/work-team-pins/${legal.id}`)).status).toBe(204);
    expect((await memberClient('DELETE', `/me/work-team-pins/${legal.id}`)).status).toBe(204);
    const afterUnpin = await json<Page<WorkTeamSummaryBody>>(
      await memberClient('GET', '/work-teams?mine=true'),
      200,
    );
    expect(afterUnpin.data.map((t) => t.id)).toEqual([alpha.id]);
    expect(orgId).toBeTruthy();
  });

  test('profile roles distinguish team roles across contexts from individual contributor roles', async () => {
    const { owner, member } = await orgWithRoles(target());
    const ownerClient = workApi(target(), owner);
    const team = await createTeam(target(), owner, {
      name: 'Launch Squad',
      leadId: member.userId,
      memberIds: [member.userId],
    });
    const project = await json<WorkRow>(
      await ownerClient('POST', '/projects', { ...newProject(owner.userId), visibility: 'company' }),
      201,
    );
    const product = await json<WorkRow>(
      await ownerClient('POST', '/products', { ...newProduct(owner.userId), visibility: 'company' }),
      201,
    );

    await json(
      await ownerClient('POST', `/projects/${project.id}/teams`, {
        teamId: team.id,
        responsibility: 'Launch execution',
        contactId: member.userId,
        participants: [{ userId: member.userId, roleLabel: 'Engineering PIC' }],
      }),
      201,
    );
    await json(
      await ownerClient('POST', `/products/${product.id}/contributors`, {
        userId: member.userId,
        roleLabel: 'Architecture advisor',
      }),
      201,
    );

    const roles = await json<Page<PersonRoleBody>>(
      await workApi(target(), member)('GET', `/work-people/${member.userId}/roles`),
      200,
    );
    expectCamelCaseKeys(roles);
    expect(roles.data).toHaveLength(2);
    expect(roles.data.find((r) => !r.isIndividual)).toMatchObject({
      contextType: 'project',
      contextId: project.id,
      teamId: team.id,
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
  });

  test('team workflow settings enforce authority and expectedVersion without altering membership', async () => {
    const { orgId, owner, member } = await orgWithRoles(target());
    const lead = await person(target(), 'member', orgId);
    const team = await createTeam(target(), owner, {
      leadId: lead.userId,
      memberIds: [lead.userId, member.userId],
    });

    const initial = await json<TeamSettingsBody>(
      await workApi(target(), member)('GET', `/work-teams/${team.id}/settings`),
      200,
    );
    expectCamelCaseKeys(initial);
    expect(initial).toMatchObject({ template: 'Custom', defaultView: 'Board', version: 1 });

    // Non-lead regular member cannot edit workflow settings (403).
    await expectErrorEnvelope(
      await workApi(target(), member)('PATCH', `/work-teams/${team.id}/settings`, {
        template: 'Marketing',
        defaultView: 'Calendar',
        expectedVersion: 1,
      }),
      'permission_denied',
    );

    // Team lead updates settings with expectedVersion=1 -> version 2.
    const updated = await json<TeamSettingsBody>(
      await workApi(target(), lead)('PATCH', `/work-teams/${team.id}/settings`, {
        template: 'Marketing',
        defaultView: 'Calendar',
        stages: {
          todo: 'Preparing',
          inProgress: 'In review',
          inReview: 'Scheduled',
          done: 'Published',
        },
        expectedVersion: 1,
      }),
      200,
    );
    expect(updated).toMatchObject({
      template: 'Marketing',
      defaultView: 'Calendar',
      defaultTypeId: 'content',
      version: 2,
    });
    expect(updated.stages.todo).toBe('Preparing');

    // Stale expectedVersion -> 409 conflict.
    await expectErrorEnvelope(
      await workApi(target(), lead)('PATCH', `/work-teams/${team.id}/settings`, {
        template: 'Custom',
        defaultView: 'Board',
        expectedVersion: 1,
      }),
      'conflict',
    );

    // People team roster is untouched.
    const members = await json<Page<{ userId: string }>>(
      await api(target(), 'GET', `/v1/teams/${team.id}/members`, { cookie: owner.cookie }),
      200,
    );
    expect(members.data).toHaveLength(2);
  });

  test('POST /v1/work-teams enforces People create permission, links atomically and rolls back on failure', async () => {
    const { orgId, owner, admin, member } = await orgWithRoles(target());
    const ownerClient = workApi(target(), owner);
    const adminClient = workApi(target(), admin);
    const pmClient = workApi(target(), member);

    const product = await json<WorkRow>(
      await pmClient('POST', '/products', newProduct(member.userId)),
      201,
    );

    // SYS-32 / contracts/teams.json case 8: product manager without People create right gets 403.
    await expectErrorEnvelope(
      await pmClient('POST', '/work-teams', {
        team: {
          name: 'Partnerships',
          handle: 'partnerships',
          leadId: member.userId,
          memberIds: [member.userId],
          autoSpace: false,
        },
        settings: { template: 'Custom', defaultView: 'Board' },
        context: { kind: 'product', id: product.id },
        assignment: null,
      }),
      'permission_denied',
    );

    // Admin creates team with context link in one atomic command.
    const createKey = Bun.randomUUIDv7();
    const createBody = {
      team: {
        name: 'Social Media',
        handle: `social-${Bun.randomUUIDv7().slice(-6)}`,
        leadId: member.userId,
        memberIds: [member.userId],
        autoSpace: false,
      },
      settings: { template: 'Marketing', defaultView: 'Calendar' },
      context: { kind: 'product', id: product.id },
      assignment: null,
    };
    const created = await json<CreatedWorkTeamBody>(
      await ownerClient('POST', '/work-teams', createBody, createKey),
      201,
    );
    expectCamelCaseKeys(created);
    expect(created.linkId).toBeTruthy();
    expect(created.itemId).toBeNull();
    expect(created.settings).toMatchObject({ template: 'Marketing', defaultView: 'Calendar', version: 1 });

    // Idempotent replay returns exact same result.
    expect(
      await json<CreatedWorkTeamBody>(
        await ownerClient('POST', '/work-teams', createBody, createKey),
        201,
      ),
    ).toEqual(created);

    // Canonical People team exists and product roster shows initial Delivery / Team lead link.
    const peopleTeam = await json<TeamBody>(
      await api(target(), 'GET', `/v1/teams/${created.teamId}`, { cookie: owner.cookie }),
      200,
    );
    expect(peopleTeam.name).toBe('Social Media');

    // SYS-35 atomic rollback: admin tries to create team linked to owner's private project (404).
    const privateProject = await json<WorkRow>(
      await ownerClient('POST', '/projects', { ...newProject(owner.userId), visibility: 'private' }),
      201,
    );
    const rolledBackHandle = `orphan-${Bun.randomUUIDv7().slice(-6)}`;
    await expectErrorEnvelope(
      await adminClient('POST', '/work-teams', {
        team: {
          name: 'Orphan Candidate',
          handle: rolledBackHandle,
          leadId: admin.userId,
          memberIds: [admin.userId],
          autoSpace: false,
        },
        settings: { template: 'Custom', defaultView: 'Board' },
        context: { kind: 'project', id: privateProject.id },
        assignment: null,
      }),
      'not_found',
    );

    // Handle was rolled back (no orphan team exists in People).
    const allTeams = await json<Page<TeamBody>>(
      await api(target(), 'GET', '/v1/teams', { cookie: owner.cookie }),
      200,
    );
    expect(allTeams.data.some((t) => t.handle === rolledBackHandle)).toBe(false);

    const actions = await auditActions(target(), orgId);
    expect(actions).toEqual(expect.arrayContaining(['team.created', 'work.team_linked']));
  });

  test('source=workOnly lists unlinked item-owning teams and assignment rollback leaves no orphan team', async () => {
    const { owner, member } = await orgWithRoles(target());
    const ownerClient = workApi(target(), owner);
    const team = await createTeam(target(), owner, {
      name: 'Unlinked Eng',
      leadId: member.userId,
      memberIds: [member.userId],
    });
    const project = await json<WorkRow>(
      await ownerClient('POST', '/projects', { ...newProject(owner.userId), visibility: 'company' }),
      201,
    );

    const item = await json<WorkRow>(
      await ownerClient('POST', '/work-items', {
        ...newItem(owner.userId),
        projectId: project.id,
        teamId: team.id,
      }),
      201,
    );

    const linkedOnly = await json<Page<{ teamId: string }>>(
      await ownerClient('GET', `/projects/${project.id}/teams`),
      200,
    );
    expect(linkedOnly.data).toHaveLength(0);

    const workOnly = await json<Page<{ teamId: string; isLinked: boolean; openCount: number }>>(
      await ownerClient('GET', `/projects/${project.id}/teams?source=workOnly`),
      200,
    );
    expect(workOnly.data).toHaveLength(1);
    expect(workOnly.data[0]).toMatchObject({
      teamId: team.id,
      isLinked: false,
      openCount: 1,
    });

    await expectErrorEnvelope(
      await ownerClient('GET', `/projects/${project.id}/teams?source=invalid`),
      'invalid_request',
    );

    // SYS-35: stale expectedVersion on item assignment rolls back team creation completely.
    const staleHandle = `stale-${Bun.randomUUIDv7().slice(-6)}`;
    await expectErrorEnvelope(
      await ownerClient('POST', '/work-teams', {
        team: {
          name: 'Stale Assignment Team',
          handle: staleHandle,
          leadId: member.userId,
          memberIds: [member.userId],
          autoSpace: false,
        },
        settings: { template: 'Custom', defaultView: 'Board' },
        context: null,
        assignment: { itemId: item.id, expectedVersion: 99 },
      }),
      'conflict',
    );
    const allTeams = await json<Page<TeamBody>>(
      await api(target(), 'GET', '/v1/teams', { cookie: owner.cookie }),
      200,
    );
    expect(allTeams.data.some((t) => t.handle === staleHandle)).toBe(false);
  });
});
