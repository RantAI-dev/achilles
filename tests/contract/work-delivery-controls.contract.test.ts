import { expect, setDefaultTimeout, test } from 'bun:test';
import { workFixtures } from './work-fixtures.ts';
import { describeContract, expectCamelCaseKeys, expectErrorEnvelope } from './harness.ts';
import { json, orgWithRoles, person } from './org-fixtures.ts';
import { newItem, newProject, workApi, type WorkRow } from './work-v7-fixtures.ts';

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

interface ProjectMilestone {
  id: string;
  targetOn: string;
  baselineTargetOn: string;
  status: string;
  version: number;
}

interface ProjectTargetChange {
  id: string;
  baselineTargetOn: string;
  previousTargetOn: string | null;
  newTargetOn: string;
  impactedTaskCount: number;
  impactedMilestoneCount: number;
  projectVersion: number;
}

interface ProjectRisk {
  id: string;
  severity: string;
  status: string;
  resolvedBy: string | null;
  version: number;
}

interface ProjectHandover {
  id: string;
  status: string;
  version: number;
}

interface ProjectControls {
  projectId: string;
  state: string;
  version: number;
  health: string;
  healthReasons: string[];
  baselineTargetOn: string | null;
  targetOn: string | null;
  deliverableTotal: number;
  deliverableDone: number;
  openHighRiskCount: number;
  budget: ProjectBudget | null;
}

describeContract('tasks', (target) => {
  const { markTaskDone } = workFixtures(target);
  test('baseline target changes, minor-unit budgets, atomic payments, risks and finance redaction', async () => {
    const { orgId, owner, admin, member } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);

    const companyProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'CTRL',
        visibility: 'company',
        targetOn: '2026-12-10',
      }),
      201,
    );
    const privateProject = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'PRIV',
        visibility: 'private',
      }),
      201,
    );

    // Non-member org admin MUST get 404 on private project controls and budget.
    await expectErrorEnvelope(await adminApi('GET', `/projects/${privateProject.id}/controls`), 'not_found');
    await expectErrorEnvelope(await adminApi('GET', `/projects/${privateProject.id}/budget`), 'not_found');

    // Create a deliverable in companyProject via work-request accept and set due_on past new target.
    const req = await json<{ id: string }>(
      await memberApi('POST', '/work-requests', {
        title: 'Prepare launch assets',
        description: '',
        projectId: companyProject.id,
        destinationTeamId: null,
        priority: 'medium',
        sourceKind: null,
        sourceId: null,
      }),
      201,
    );
    const accepted = await json<{ resultItemId: string }>(
      await ownerApi('POST', `/work-requests/${req.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        assigneeId: member.userId,
        projectId: companyProject.id,
        destinationTeamId: null,
        priority: null,
        reason: null,
        duplicateOfId: null,
      }),
      200,
    );
    await markTaskDone(orgId, accepted.resultItemId, '2026-12-14');

    // Create milestone preserving its baselineTargetOn.
    const msKey = Bun.randomUUIDv7();
    const msBody = {
      title: 'Launch sign-off',
      ownerId: owner.userId,
      targetOn: '2026-12-15',
      isRequired: true,
      notes: 'Final gate',
    };
    const milestone = await json<ProjectMilestone>(
      await ownerApi('POST', `/projects/${companyProject.id}/milestones`, msBody, msKey),
      201,
    );
    expectCamelCaseKeys(milestone);
    expect(milestone).toMatchObject({ targetOn: '2026-12-15', baselineTargetOn: '2026-12-15', version: 1 });
    expect(await json(await ownerApi('POST', `/projects/${companyProject.id}/milestones`, msBody, msKey), 201)).toEqual(
      milestone,
    );

    // Target change preserves baseline, computes impact, and does NOT shift milestone date.
    const tc1 = await json<ProjectTargetChange>(
      await ownerApi('POST', `/projects/${companyProject.id}/target-changes`, {
        expectedVersion: 1,
        newTargetOn: '2026-12-12',
        reason: 'Executive launch alignment',
      }),
      201,
    );
    expectCamelCaseKeys(tc1);
    expect(tc1).toMatchObject({
      baselineTargetOn: '2026-12-10',
      previousTargetOn: '2026-12-10',
      newTargetOn: '2026-12-12',
      impactedTaskCount: 1,
      impactedMilestoneCount: 1,
      projectVersion: 2,
    });
    // Stale expectedVersion fails with 409.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${companyProject.id}/target-changes`, {
        expectedVersion: 1,
        newTargetOn: '2026-12-20',
        reason: 'Stale change',
      }),
      'conflict',
    );
    // Second target change still preserves original baseline 2026-12-10.
    const tc2 = await json<ProjectTargetChange>(
      await ownerApi('POST', `/projects/${companyProject.id}/target-changes`, {
        expectedVersion: 2,
        newTargetOn: '2026-12-20',
        reason: 'Buffer added',
      }),
      201,
    );
    expect(tc2.baselineTargetOn).toBe('2026-12-10');
    const milestonesPage = await json<{ data: ProjectMilestone[] }>(
      await ownerApi('GET', `/projects/${companyProject.id}/milestones`),
      200,
    );
    expect(milestonesPage.data[0].targetOn).toBe('2026-12-15');

    // Explicit Finance grants are required even for the project lead and organization admins.
    await expectErrorEnvelope(await ownerApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    await expectErrorEnvelope(await adminApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    await expectErrorEnvelope(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${admin.userId}`, { access: 'manage' }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await memberApi('PUT', `/projects/${companyProject.id}/finance-access/${owner.userId}`, { access: 'read' }),
      'permission_denied',
    );
    const ownerGrant = await json<{ projectId: string; userId: string; access: string }>(
      await adminApi('PUT', `/projects/${companyProject.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      200,
    );
    expectCamelCaseKeys(ownerGrant);
    expect(ownerGrant).toEqual({ projectId: companyProject.id, userId: owner.userId, access: 'manage' });

    // Budget in integer minor units (PRJ-03): remaining = budget - spent - committed.
    const budget1 = await json<ProjectBudget>(
      await ownerApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 0,
        budget: { amount: 10000, currency: 'USD' },
        spent: { amount: 2000, currency: 'USD' },
        committed: { amount: 4000, currency: 'USD' },
        note: 'Initial Q4 budget',
      }),
      200,
    );
    expectCamelCaseKeys(budget1);
    expect(budget1).toMatchObject({
      remaining: { amount: 4000, currency: 'USD' },
      isOverrun: false,
      version: 1,
    });

    // Single currency enforced; stale version rejected.
    await expectErrorEnvelope(
      await ownerApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 1,
        budget: { amount: 10000, currency: 'IDR' },
        spent: { amount: 2000, currency: 'IDR' },
        committed: { amount: 4000, currency: 'IDR' },
        note: null,
      }),
      'conflict',
    );
    await expectErrorEnvelope(
      await ownerApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 99,
        budget: { amount: 10000, currency: 'USD' },
        spent: { amount: 2000, currency: 'USD' },
        committed: { amount: 4000, currency: 'USD' },
        note: null,
      }),
      'conflict',
    );

    // Atomic invoice payment decreases committed and increases spent in one transaction.
    const payKey = Bun.randomUUIDv7();
    const payBody = {
      expectedVersion: 1,
      payment: { amount: 3000, currency: 'USD' },
      reduceCommittedAmount: 3000,
      note: 'Invoice #101',
    };
    const budget2 = await json<ProjectBudget>(
      await ownerApi('POST', `/projects/${companyProject.id}/budget/payments`, payBody, payKey),
      200,
    );
    expect(budget2).toMatchObject({
      spent: { amount: 5000, currency: 'USD' },
      committed: { amount: 1000, currency: 'USD' },
      remaining: { amount: 4000, currency: 'USD' },
      isOverrun: false,
      version: 2,
    });
    // Replay does not double-pay.
    expect(
      await json(await ownerApi('POST', `/projects/${companyProject.id}/budget/payments`, payBody, payKey), 200),
    ).toEqual(budget2);

    // Push into overrun (negative remaining).
    const overrun = await json<ProjectBudget>(
      await ownerApi('POST', `/projects/${companyProject.id}/budget/payments`, {
        expectedVersion: 2,
        payment: { amount: 5500, currency: 'USD' },
        reduceCommittedAmount: 1000,
        note: 'Invoice #102 overrun',
      }),
      200,
    );
    expect(overrun).toMatchObject({
      spent: { amount: 10500, currency: 'USD' },
      committed: { amount: 0, currency: 'USD' },
      remaining: { amount: -500, currency: 'USD' },
      isOverrun: true,
      version: 3,
    });

    // Regular project member cannot read/edit budget and sees redacted controls without nominal leak.
    await expectErrorEnvelope(await memberApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    await expectErrorEnvelope(
      await memberApi('PUT', `/projects/${companyProject.id}/budget`, {
        expectedVersion: 3,
        budget: { amount: 20000, currency: 'USD' },
        spent: { amount: 0, currency: 'USD' },
        committed: { amount: 0, currency: 'USD' },
        note: null,
      }),
      'permission_denied',
    );
    const memberControls = await json<ProjectControls>(
      await memberApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(memberControls.budget).toBeNull();
    expect(memberControls.healthReasons).not.toContain('budget_overrun');

    const adminControls = await json<ProjectControls>(
      await adminApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(adminControls.budget).toBeNull();
    expect(adminControls.healthReasons).not.toContain('budget_overrun');

    const ownerControls = await json<ProjectControls>(
      await ownerApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(ownerControls.budget?.isOverrun).toBe(true);
    expect(ownerControls.health).toBe('at_risk');
    expect(ownerControls.healthReasons).toContain('budget_overrun');

    // Revocation removes both monetary reads and health-reason visibility for the lead.
    expect((await adminApi('DELETE', `/projects/${companyProject.id}/finance-access/${owner.userId}`)).status).toBe(204);
    await expectErrorEnvelope(await ownerApi('GET', `/projects/${companyProject.id}/budget`), 'permission_denied');
    const revokedControls = await json<ProjectControls>(
      await ownerApi('GET', `/projects/${companyProject.id}/controls`),
      200,
    );
    expect(revokedControls.budget).toBeNull();
    expect(revokedControls.healthReasons).not.toContain('budget_overrun');

    // Risk creation and resolution by owner.
    const risk = await json<ProjectRisk>(
      await ownerApi('POST', `/projects/${companyProject.id}/risks`, {
        title: 'Third-party API rate limit',
        ownerId: member.userId,
        severity: 'high',
        mitigation: 'Add caching',
        targetOn: '2026-12-18',
      }),
      201,
    );
    expectCamelCaseKeys(risk);
    await expectErrorEnvelope(
      await memberApi('PATCH', `/projects/${companyProject.id}/risks/${risk.id}`, {
        expectedVersion: 1,
        title: null,
        ownerId: null,
        severity: null,
        mitigation: null,
        targetOn: null,
        status: 'resolved',
        resolutionNote: '  ',
      }),
      'invalid_request',
    );
    const resolvedRisk = await json<ProjectRisk>(
      await memberApi('PATCH', `/projects/${companyProject.id}/risks/${risk.id}`, {
        expectedVersion: 1,
        title: null,
        ownerId: null,
        severity: null,
        mitigation: null,
        targetOn: null,
        status: 'resolved',
        resolutionNote: 'Cache deployed',
      }),
      200,
    );
    expect(resolvedRisk).toMatchObject({ status: 'resolved', resolvedBy: member.userId, version: 2 });

    // Cross-org isolation.
    const outsider = await person(target(), 'owner');
    await expectErrorEnvelope(
      await workApi(target(), outsider)('GET', `/projects/${companyProject.id}/controls`),
      'not_found',
    );
    await expectErrorEnvelope(
      await workApi(target(), outsider)('GET', `/projects/${companyProject.id}/budget`),
      'not_found',
    );
  });

  test('handover preconditions, return/accept locking, archive/restore and reopen lifecycle', async () => {
    const { orgId, owner, admin, member } = await orgWithRoles(target());
    const ownerApi = workApi(target(), owner);
    const adminApi = workApi(target(), admin);
    const memberApi = workApi(target(), member);

    const project = await json<WorkRow>(
      await ownerApi('POST', '/projects', {
        ...newProject(owner.userId),
        key: 'HND',
        visibility: 'company',
      }),
      201,
    );
    await json(
      await adminApi('PUT', `/projects/${project.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      200,
    );

    // Empty project cannot submit handover.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Ready for review',
        proof: 'https://docs.internal/report',
        riskAcceptanceNote: null,
        reviewOn: '2026-12-20',
      }),
      'conflict',
    );

    // Create 1 deliverable via work request accept.
    const req = await json<{ id: string }>(
      await memberApi('POST', '/work-requests', {
        title: 'Final campaign report',
        description: '',
        projectId: project.id,
        destinationTeamId: null,
        priority: 'medium',
        sourceKind: null,
        sourceId: null,
      }),
      201,
    );
    const accepted = await json<{ resultItemId: string }>(
      await ownerApi('POST', `/work-requests/${req.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        assigneeId: owner.userId,
        projectId: project.id,
        destinationTeamId: null,
        priority: null,
        reason: null,
        duplicateOfId: null,
      }),
      200,
    );

    // Incomplete deliverable blocks handover.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Premature handover',
        proof: 'Draft',
        riskAcceptanceNote: null,
        reviewOn: null,
      }),
      'conflict',
    );

    await markTaskDone(orgId, accepted.resultItemId);

    // Required milestone incomplete blocks handover.
    const ms = await json<ProjectMilestone>(
      await ownerApi('POST', `/projects/${project.id}/milestones`, {
        title: 'Signoff gate',
        ownerId: owner.userId,
        targetOn: '2026-12-19',
        isRequired: true,
        notes: '',
      }),
      201,
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Milestone still open',
        proof: 'Proof',
        riskAcceptanceNote: null,
        reviewOn: null,
      }),
      'conflict',
    );
    await json(
      await ownerApi('PATCH', `/projects/${project.id}/milestones/${ms.id}`, {
        expectedVersion: 1,
        title: null,
        ownerId: null,
        targetOn: null,
        isRequired: null,
        status: 'completed',
        notes: null,
      }),
      200,
    );

    // Open risk requires written riskAcceptanceNote.
    await json(
      await ownerApi('POST', `/projects/${project.id}/risks`, {
        title: 'Residual vendor latency',
        ownerId: owner.userId,
        severity: 'medium',
        mitigation: 'Monitor weekly',
        targetOn: null,
      }),
      201,
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Missing risk acceptance',
        proof: '17 demos recorded',
        riskAcceptanceNote: null,
        reviewOn: null,
      }),
      'conflict',
    );

    // Self-handover is denied.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: owner.userId,
        summary: 'Self handover',
        proof: '17 demos recorded',
        riskAcceptanceNote: 'Accepted residual latency',
        reviewOn: null,
      }),
      'permission_denied',
    );

    await json(await ownerApi('POST', '/work-items', {
      ...newItem(owner.userId), projectId: project.id, typeKey: 'epic', title: 'Empty grouping',
    }), 201);
    expect(await json(await ownerApi('GET', `/projects/${project.id}/controls`), 200))
      .toMatchObject({ deliverableTotal: 1, deliverableDone: 1 });
    // Submit valid handover, verify submitter cannot decide, recipient returns it.
    const ho1 = await json<ProjectHandover>(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Campaign complete with 17 demos',
        proof: 'Analytics export',
        riskAcceptanceNote: 'Accepted residual latency',
        reviewOn: '2026-12-22',
      }),
      201,
    );
    expect(ho1.status).toBe('pending');

    await expectErrorEnvelope(
      await ownerApi('POST', `/handovers/${ho1.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        reason: null,
      }),
      'permission_denied',
    );

    const returned = await json<ProjectHandover>(
      await memberApi('POST', `/handovers/${ho1.id}/decide`, {
        expectedVersion: 1,
        decision: 'return',
        reason: 'Include conversion breakdown',
      }),
      200,
    );
    expect(returned).toMatchObject({ status: 'returned', version: 2 });

    // Resubmit handover and accept: locks project to closed.
    const ho2 = await json<ProjectHandover>(
      await ownerApi('POST', `/projects/${project.id}/handovers`, {
        recipientId: member.userId,
        summary: 'Campaign complete with breakdown',
        proof: 'Updated export',
        riskAcceptanceNote: 'Accepted residual latency',
        reviewOn: '2026-12-22',
      }),
      201,
    );
    const acceptedHo = await json<ProjectHandover>(
      await memberApi('POST', `/handovers/${ho2.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        reason: 'Verified',
      }),
      200,
    );
    expect(acceptedHo).toMatchObject({ status: 'accepted', version: 2 });

    // Locked project rejects new control edits with 409.
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/milestones`, {
        title: 'Should fail on closed project',
        ownerId: owner.userId,
        targetOn: '2026-12-25',
        isRequired: false,
        notes: '',
      }),
      'conflict',
    );

    // Archive closed project, then restore -> returns to closed (Accepted), not active!
    const archived = await json<{ state: string; version: number }>(
      await ownerApi('POST', `/projects/${project.id}/archive`, { expectedVersion: 2 }),
      200,
    );
    expect(archived).toMatchObject({ state: 'archived', version: 3, budgetAccess: 'manage' });

    const restored = await json<{ state: string; version: number }>(
      await ownerApi('POST', `/projects/${project.id}/restore`, { expectedVersion: 3 }),
      200,
    );
    expect(restored).toMatchObject({ state: 'closed', version: 4, budgetAccess: 'manage' });

    // Reopen requires lead/admin and non-empty reason; preserves milestone and handover history.
    await expectErrorEnvelope(
      await memberApi('POST', `/projects/${project.id}/reopen`, { expectedVersion: 4, reason: 'Member try' }),
      'permission_denied',
    );
    await expectErrorEnvelope(
      await ownerApi('POST', `/projects/${project.id}/reopen`, { expectedVersion: 4, reason: '   ' }),
      'invalid_request',
    );
    const reopened = await json<{ state: string; version: number }>(
      await ownerApi('POST', `/projects/${project.id}/reopen`, {
        expectedVersion: 4,
        reason: 'Post-launch follow-up scope',
      }),
      200,
    );
    expect(reopened).toMatchObject({ state: 'active', version: 5, budgetAccess: 'manage' });

    const handoversAfter = await json<{ data: ProjectHandover[] }>(
      await ownerApi('GET', `/projects/${project.id}/handovers`),
      200,
    );
    expect(handoversAfter.data).toHaveLength(2);
  });
});
