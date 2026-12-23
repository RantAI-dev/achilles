import { expect, setDefaultTimeout, test } from 'bun:test';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person } from './org-fixtures.ts';
import { newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

setDefaultTimeout(30000);

interface Money {
  amount: number;
  currency: string;
}

interface ProjectBudget {
  projectId: string;
  budget: Money;
  spent: Money;
  committed: Money;
  remaining: Money;
  isOverrun: boolean;
  version: number;
}

interface ProjectFinanceAccess {
  projectId: string;
  userId: string;
  access: 'read' | 'manage';
}

interface ProjectControls {
  budget: ProjectBudget | null;
  health: string;
  healthReasons: string[];
}

describeContract('tasks', (target) => {
  test('explicit finance grants are admin-managed, audited, redacted and revocable', async () => {
    const { orgId, owner, admin, member, guest } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);

    const companyProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'FIN',
        visibility: 'company',
      }),
      201,
    );
    const privateProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'FINPRIV',
        visibility: 'private',
        memberIds: [admin.userId],
      }),
      201,
    );
    const privateLeadOnly = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'FINONLY',
        visibility: 'private',
        memberIds: [],
      }),
      201,
    );
    const leadProject = await json<WorkRow>(
      await memberApi('POST', '/projects', {
        ...newProject(member.userId),
        key: 'FINLEAD',
        visibility: 'company',
      }),
      201,
    );

    // Organization admins need project visibility; a non-member admin gets 404 on a private project.
    await expectErrorEnvelope(await adminApi('GET', `/projects/${privateLeadOnly.id}/finance-access`), 'not_found');
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${privateLeadOnly.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      'not_found',
    );
    await expectErrorEnvelope(await adminApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');

    // A non-admin project lead cannot administer grants or read the budget.
    await expectErrorEnvelope(await memberApi('GET', `/projects/${leadProject.id}/finance-access`), 'permission_denied');
    await expectErrorEnvelope(
      await memberApi('PUT', `/projects/${leadProject.id}/finance-access/${owner.userId}`, { access: 'read' }),
      'permission_denied',
    );
    await expectErrorEnvelope(await memberApi('GET', `/projects/${leadProject.id}/budget`), 'permission_denied');

    const emptyPage = await json<{ data: ProjectFinanceAccess[]; nextCursor: string | null }>(
      await adminApi('GET', `/projects/${companyProject.id}/finance-access`),
      200,
    );
    expect(emptyPage).toEqual({ data: [], nextCursor: null });

    // Self-grants are denied even for owners and admins.
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${admin.userId}`, { access: 'manage' }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', `/projects/${companyProject.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      'permission_denied',
    );

    // Recipients must be active non-guests who can read the project.
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${guest.userId}`, { access: 'read' }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${privateProject.id}/finance-access/${member.userId}`, { access: 'read' }),
      'invalid_request',
    );
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${owner.userId}`, { access: 'owner' }),
      'invalid_request',
    );

    // A project lead/owner gets no implicit access: grant owner and admin explicitly.
    const privateGrant = await json<ProjectFinanceAccess>(
      await adminApi('PUT', `/projects/${privateProject.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      200,
    );
    expectCamelCaseKeys(privateGrant);
    expect(privateGrant).toEqual({ projectId: privateProject.id, userId: owner.userId, access: 'manage' });

    const readGrant = await json<ProjectFinanceAccess>(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${member.userId}`, { access: 'read' }),
      200,
    );
    expect(Object.keys(readGrant).sort()).toEqual(['access', 'projectId', 'userId']);
    expect(readGrant).toEqual({ projectId: companyProject.id, userId: member.userId, access: 'read' });

    const ownerGrant = await json<ProjectFinanceAccess>(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      200,
    );
    expect(ownerGrant).toEqual({ projectId: companyProject.id, userId: owner.userId, access: 'manage' });

    const grantsPage = await json<{ data: ProjectFinanceAccess[]; nextCursor: string | null }>(
      await adminApi('GET', `/projects/${companyProject.id}/finance-access`),
      200,
    );
    expectCamelCaseKeys(grantsPage);
    expect(grantsPage.nextCursor).toBeNull();
    expect(grantsPage.data).toHaveLength(2);
    expect(grantsPage.data).toContainEqual(readGrant);
    expect(grantsPage.data).toContainEqual(ownerGrant);
    for (const grant of grantsPage.data) {
      expect(Object.keys(grant).sort()).toEqual(['access', 'projectId', 'userId']);
    }
    const rawList = await adminApi('GET', `/projects/${companyProject.id}/finance-access`);
    expect(await rawList.text()).not.toContain('amount');

    const overrunBudget = await json<ProjectBudget>(
      await ownerApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 0,
        budget: { amount: 10000, currency: 'USD' },
        spent: { amount: 12000, currency: 'USD' },
        committed: { amount: 1000, currency: 'USD' },
        note: 'Finance grant regression',
      }),
      200,
    );
    expect(overrunBudget).toMatchObject({ isOverrun: true, version: 1 });

    // Read-only grants can read amounts but cannot edit; admins without grants remain redacted.
    expect((await memberApi('GET', `/projects/${companyProject.id}/budget`)).status).toBe(200);
    await expectErrorEnvelope(
      await memberApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 1,
        budget: { amount: 20000, currency: 'USD' },
        spent: { amount: 0, currency: 'USD' },
        committed: { amount: 0, currency: 'USD' },
        note: null,
      }),
      'permission_denied',
    );
    const memberReadControls = await json<ProjectControls>(
      await memberApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(memberReadControls.budget?.isOverrun).toBe(true);
    expect(memberReadControls.healthReasons).toContain('budget_overrun');
    await expectErrorEnvelope(await adminApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    const adminControls = await json<ProjectControls>(
      await adminApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(adminControls.budget).toBeNull();
    expect(adminControls.healthReasons).not.toContain('budget_overrun');

    // Admins also need an explicit grant; owners with project read can administer grants.
    const adminGrant = await json<ProjectFinanceAccess>(
      await ownerApi('PUT', `/projects/${companyProject.id}/finance-access/${admin.userId}`, { access: 'read' }),
      200,
    );
    expect(adminGrant).toEqual({ projectId: companyProject.id, userId: admin.userId, access: 'read' });
    expect((await adminApi('GET', `/projects/${companyProject.id}/budget`)).status).toBe(200);
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 1,
        budget: { amount: 20000, currency: 'USD' },
        spent: { amount: 0, currency: 'USD' },
        committed: { amount: 0, currency: 'USD' },
        note: null,
      }),
      'permission_denied',
    );
    const adminReadControls = await json<ProjectControls>(
      await adminApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(adminReadControls.budget?.isOverrun).toBe(true);
    expect(adminReadControls.healthReasons).toContain('budget_overrun');
    expect(
      (await ownerApi('DELETE', `/projects/${companyProject.id}/finance-access/${admin.userId}`)).status,
    ).toBe(204);
    await expectErrorEnvelope(await adminApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');

    // Upgrading a grant to manage allows budget edits and payments.
    const upgraded = await json<ProjectFinanceAccess>(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${member.userId}`, { access: 'manage' }),
      200,
    );
    expect(upgraded.access).toBe('manage');
    const editedBudget = await json<ProjectBudget>(
      await memberApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 1,
        budget: { amount: 10000, currency: 'USD' },
        spent: { amount: 11000, currency: 'USD' },
        committed: { amount: 0, currency: 'USD' },
        note: 'Updated by delegate',
      }),
      200,
    );
    expect(editedBudget).toMatchObject({ isOverrun: true, version: 2 });
    const payKey = Bun.randomUUIDv7();
    const payBody = {
      expectedVersion: 2,
      payment: { amount: 500, currency: 'USD' },
      reduceCommittedAmount: 0,
      note: 'Invoice #500',
    };
    const paid = await json<ProjectBudget>(
      await memberApi('POST', `/projects/${companyProject.id}/budget/payments`, payBody, payKey),
      200,
    );
    expect(paid).toMatchObject({
      spent: { amount: 11500, currency: 'USD' },
      committed: { amount: 0, currency: 'USD' },
      remaining: { amount: -1500, currency: 'USD' },
      version: 3,
    });

    // Revocation drops reads, health reasons, payments, saved receipts and project access projection.
    expect(
      (await adminApi('DELETE', `/projects/${companyProject.id}/finance-access/${member.userId}`)).status,
    ).toBe(204);
    await expectErrorEnvelope(await memberApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    await expectErrorEnvelope(
      await memberApi('POST', `/projects/${companyProject.id}/budget/payments`, payBody, payKey),
      'permission_denied',
    );
    const memberRevokedControls = await json<ProjectControls>(
      await memberApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(memberRevokedControls.budget).toBeNull();
    expect(memberRevokedControls.healthReasons).not.toContain('budget_overrun');
    const memberProject = await json<{ budgetAccess: string | null }>(
      await memberApi('GET', `/projects/${companyProject.id}`),
      200,
    );
    expect(memberProject.budgetAccess).toBeNull();

    expect(
      (await adminApi('DELETE', `/projects/${companyProject.id}/finance-access/${owner.userId}`)).status,
    ).toBe(204);
    await expectErrorEnvelope(await ownerApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    const ownerRevokedControls = await json<ProjectControls>(
      await ownerApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(ownerRevokedControls.budget).toBeNull();
    expect(ownerRevokedControls.healthReasons).not.toContain('budget_overrun');
    const ownerProject = await json<{ budgetAccess: string | null }>(
      await ownerApi('GET', `/projects/${companyProject.id}`),
      200,
    );
    expect(ownerProject.budgetAccess).toBeNull();
    await expectErrorEnvelope(
      await adminApi('DELETE', `/projects/${companyProject.id}/finance-access/${member.userId}`),
      'not_found',
    );

    // Cross-org administrators cannot see or manage grants.
    const outsider = await person(target(), 'owner');
    await expectErrorEnvelope(
      await workApi(target(), outsider)('GET', `/projects/${companyProject.id}/finance-access`),
      'not_found',
    );

    const actions = await target().fixtures.auditActions(orgId);
    expect(actions).toContain('work.project_finance_access_granted');
    expect(actions).toContain('work.project_finance_access_revoked');
  });
});
