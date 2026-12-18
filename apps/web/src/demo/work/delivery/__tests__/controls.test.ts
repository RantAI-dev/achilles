import { describe, expect, test } from 'bun:test';
import {
  actorFor,
  createHarness,
  errorOf,
  json,
  seedProject,
  type Actor,
  type Harness,
} from './harness';

async function createWorkItem(
  h: Harness,
  api: Actor,
  lead: Actor,
  projectId: string | null,
  title = 'Deliverable'
): Promise<{ id: string; key: string }> {
  const created = await json<{ id: string }>(
    await h.call(api, 'POST', '/v1/work-requests', {
      title,
      description: 'Deliver',
      projectId,
      destinationTeamId: null,
      priority: 'medium',
      sourceKind: null,
      sourceId: null,
    }),
    201
  );
  const accepted = await json<{ resultItemId: string; resultItemKey: string }>(
    await h.call(lead, 'POST', `/v1/work-requests/${created.id}/decide`, {
      expectedVersion: 1,
      decision: 'accept',
      assigneeId: api.userId,
      projectId,
      destinationTeamId: null,
      priority: null,
      reason: null,
      duplicateOfId: null,
    }),
    200
  );
  return { id: accepted.resultItemId, key: accepted.resultItemKey };
}

describe('work delivery controls on the demo handlers', () => {
  test('controls scope, milestones, target changes, budgets and risks enforce ACL and versions', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const admin = actorFor(h.store, 'chris@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');

    const company = seedProject(h, {
      key: 'CTRL',
      leadId: owner.userId,
      visibility: 'company',
      targetOn: '2026-12-10',
    });
    const priv = seedProject(h, {
      key: 'PRIV',
      leadId: owner.userId,
      visibility: 'private',
      memberIds: [],
    });
    const leadProject = seedProject(h, {
      key: 'LEAD',
      leadId: member.userId,
      visibility: 'company',
    });

    expect((await h.call(admin, 'GET', `/v1/projects/${priv.id}/controls`)).status).toBe(404);
    expect((await h.call(admin, 'GET', `/v1/projects/${priv.id}/budget`)).status).toBe(404);

    // Leads, owners and admins have no implicit budget access or grant management.
    expect((await errorOf(await h.call(member, 'GET', `/v1/projects/${leadProject.id}/finance-access`), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(member, 'PUT', `/v1/projects/${leadProject.id}/finance-access/${owner.userId}`, { access: 'read' }), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(member, 'GET', `/v1/projects/${leadProject.id}/budget`), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(owner, 'GET', `/v1/projects/${company.id}/budget`), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(owner, 'PUT', `/v1/projects/${company.id}/budget`, {
      expectedVersion: 0,
      budget: { amount: 100, currency: 'USD' },
      spent: { amount: 0, currency: 'USD' },
      committed: { amount: 0, currency: 'USD' },
      note: null,
    }), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(admin, 'GET', `/v1/projects/${company.id}/budget`), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(admin, 'PUT', `/v1/projects/${company.id}/finance-access/${admin.userId}`, { access: 'manage' }), 403)).code).toBe('permission_denied');
    expect((await errorOf(await h.call(admin, 'PUT', `/v1/projects/${company.id}/finance-access/${owner.userId}`, { access: 'owner' }), 400)).errors?.[0]?.field).toBe('/access');
    const ownerGrant = await json<{ projectId: string; userId: string; access: string }>(
      await h.call(admin, 'PUT', `/v1/projects/${company.id}/finance-access/${owner.userId}`, { access: 'manage' }),
      200
    );
    expect(ownerGrant).toEqual({ projectId: company.id, userId: owner.userId, access: 'manage' });

    const task = await createWorkItem(h, member, owner, company.id, 'Launch assets');
    h.state().items.get(task.id)!.dueOn = '2026-12-14';

    const milestoneKey = crypto.randomUUID();
    const milestoneBody = {
      title: 'Sign-off',
      ownerId: owner.userId,
      targetOn: '2026-12-15',
      isRequired: true,
      notes: 'Final gate',
    };
    const milestone = await json<{
      id: string;
      targetOn: string;
      baselineTargetOn: string;
      version: number;
    }>(
      await h.call(owner, 'POST', `/v1/projects/${company.id}/milestones`, milestoneBody, {
        key: milestoneKey,
      }),
      201
    );
    expect(milestone).toMatchObject({
      targetOn: '2026-12-15',
      baselineTargetOn: '2026-12-15',
      version: 1,
    });
    expect(
      await json(
        await h.call(owner, 'POST', `/v1/projects/${company.id}/milestones`, milestoneBody, {
          key: milestoneKey,
        }),
        201
      )
    ).toEqual(milestone);

    const change = await json<{
      baselineTargetOn: string;
      previousTargetOn: string | null;
      newTargetOn: string;
      impactedTaskCount: number;
      impactedMilestoneCount: number;
      projectVersion: number;
    }>(
      await h.call(owner, 'POST', `/v1/projects/${company.id}/target-changes`, {
        expectedVersion: 1,
        newTargetOn: '2026-12-12',
        reason: 'Executive alignment',
      }),
      201
    );
    expect(change).toMatchObject({
      baselineTargetOn: '2026-12-10',
      previousTargetOn: '2026-12-10',
      newTargetOn: '2026-12-12',
      impactedTaskCount: 1,
      impactedMilestoneCount: 1,
      projectVersion: 2,
    });
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${company.id}/target-changes`, {
          expectedVersion: 1,
          newTargetOn: '2026-12-20',
          reason: 'Stale',
        }),
        409
      )).code
    ).toBe('conflict');

    const change2 = await json<{ baselineTargetOn: string }>(
      await h.call(owner, 'POST', `/v1/projects/${company.id}/target-changes`, {
        expectedVersion: 2,
        newTargetOn: '2026-12-20',
        reason: 'Buffer',
      }),
      201
    );
    expect(change2.baselineTargetOn).toBe('2026-12-10');
    const milestones = await json<{ data: Array<{ targetOn: string }> }>(
      await h.call(owner, 'GET', `/v1/projects/${company.id}/milestones`),
      200
    );
    expect(milestones.data[0]?.targetOn).toBe('2026-12-15');

    const budget1 = await json<{
      remaining: { amount: number; currency: string };
      isOverrun: boolean;
      version: number;
    }>(
      await h.call(owner, 'PUT', `/v1/projects/${company.id}/budget`, {
        expectedVersion: 0,
        budget: { amount: 10000, currency: 'USD' },
        spent: { amount: 2000, currency: 'USD' },
        committed: { amount: 4000, currency: 'USD' },
        note: 'Initial',
      }),
      200
    );
    expect(budget1).toMatchObject({
      remaining: { amount: 4000, currency: 'USD' },
      isOverrun: false,
      version: 1,
    });
    expect(
      (await errorOf(
        await h.call(owner, 'PUT', `/v1/projects/${company.id}/budget`, {
          expectedVersion: 1,
          budget: { amount: 10000, currency: 'IDR' },
          spent: { amount: 2000, currency: 'IDR' },
          committed: { amount: 4000, currency: 'IDR' },
          note: null,
        }),
        409
      )).code
    ).toBe('conflict');

    const payKey = crypto.randomUUID();
    const payBody = {
      expectedVersion: 1,
      payment: { amount: 3000, currency: 'USD' },
      reduceCommittedAmount: 3000,
      note: 'Invoice 101',
    };
    const budget2 = await json<{
      spent: { amount: number };
      committed: { amount: number };
      remaining: { amount: number };
      version: number;
    }>(await h.call(owner, 'POST', `/v1/projects/${company.id}/budget/payments`, payBody, { key: payKey }), 200);
    expect(budget2).toMatchObject({
      spent: { amount: 5000 },
      committed: { amount: 1000 },
      remaining: { amount: 4000 },
      version: 2,
    });
    expect(
      await json(
        await h.call(owner, 'POST', `/v1/projects/${company.id}/budget/payments`, payBody, {
          key: payKey,
        }),
        200
      )
    ).toEqual(budget2);
    const overrun = await json<{ remaining: { amount: number }; isOverrun: boolean }>(
      await h.call(owner, 'POST', `/v1/projects/${company.id}/budget/payments`, {
        expectedVersion: 2,
        payment: { amount: 5500, currency: 'USD' },
        reduceCommittedAmount: 1000,
        note: 'Invoice 102',
      }),
      200
    );
    expect(overrun).toMatchObject({ remaining: { amount: -500 }, isOverrun: true });

    expect(
      (await errorOf(await h.call(member, 'GET', `/v1/projects/${company.id}/budget`), 403)).code
    ).toBe('permission_denied');
    const redactedControls = await json<{ budget: unknown; healthReasons: string[] }>(
      await h.call(member, 'GET', `/v1/projects/${company.id}/controls`),
      200
    );
    expect(redactedControls.budget).toBeNull();
    expect(redactedControls.healthReasons).not.toContain('budget_overrun');
    const adminControls = await json<{ budget: unknown; healthReasons: string[] }>(
      await h.call(admin, 'GET', `/v1/projects/${company.id}/controls`),
      200
    );
    expect(adminControls.budget).toBeNull();
    expect(adminControls.healthReasons).not.toContain('budget_overrun');
    const readGrant = await json<{ access: string }>(
      await h.call(admin, 'PUT', `/v1/projects/${company.id}/finance-access/${member.userId}`, { access: 'read' }),
      200
    );
    expect(readGrant.access).toBe('read');
    expect((await h.call(member, 'GET', `/v1/projects/${company.id}/budget`)).status).toBe(200);
    expect(
      (await errorOf(
        await h.call(member, 'PUT', `/v1/projects/${company.id}/budget`, {
          expectedVersion: 3,
          budget: { amount: 20000, currency: 'USD' },
          spent: { amount: 0, currency: 'USD' },
          committed: { amount: 0, currency: 'USD' },
          note: null,
        }),
        403
      )).code
    ).toBe('permission_denied');
    const readControls = await json<{ budget: unknown; healthReasons: string[] }>(
      await h.call(member, 'GET', `/v1/projects/${company.id}/controls`),
      200
    );
    expect(readControls.budget).not.toBeNull();
    expect(readControls.healthReasons).toContain('budget_overrun');
    const manageGrant = await json<{ access: string }>(
      await h.call(admin, 'PUT', `/v1/projects/${company.id}/finance-access/${member.userId}`, { access: 'manage' }),
      200
    );
    expect(manageGrant.access).toBe('manage');
    const memberBudget = await json<{ version: number }>(
      await h.call(member, 'PUT', `/v1/projects/${company.id}/budget`, {
        expectedVersion: 3,
        budget: { amount: 20000, currency: 'USD' },
        spent: { amount: 0, currency: 'USD' },
        committed: { amount: 0, currency: 'USD' },
        note: null,
      }),
      200
    );
    expect(memberBudget.version).toBe(4);
    const paymentKey = crypto.randomUUID();
    const paymentBody = {
      expectedVersion: 4,
      payment: { amount: 100, currency: 'USD' },
      reduceCommittedAmount: 0,
      note: 'Member recorded',
    };
    const memberPayment = await json<{ version: number; spent: { amount: number } }>(
      await h.call(member, 'POST', `/v1/projects/${company.id}/budget/payments`, paymentBody, {
        key: paymentKey,
      }),
      200
    );
    expect(memberPayment).toMatchObject({ version: 5, spent: { amount: 100 } });
    expect(
      (await h.call(admin, 'DELETE', `/v1/projects/${company.id}/finance-access/${member.userId}`)).status
    ).toBe(204);
    expect(
      (
        await errorOf(
          await h.call(member, 'POST', `/v1/projects/${company.id}/budget/payments`, paymentBody, {
            key: paymentKey,
          }),
          403
        )
      ).code
    ).toBe('permission_denied');
    expect((await errorOf(await h.call(member, 'GET', `/v1/projects/${company.id}/budget`), 403)).code).toBe('permission_denied');
    expect(h.state().projects.has(company.id)).toBe(true);

    const memberControls = await json<{
      budget: unknown;
      health: string;
      healthReasons: string[];
    }>(await h.call(member, 'GET', `/v1/projects/${company.id}/controls`), 200);
    expect(memberControls.budget).toBeNull();
    expect(memberControls.healthReasons).not.toContain('budget_overrun');
    const ownerControls = await json<{
      budget: { isOverrun: boolean } | null;
      health: string;
      healthReasons: string[];
    }>(await h.call(owner, 'GET', `/v1/projects/${company.id}/controls`), 200);
    expect(ownerControls.health).toBe('at_risk');
    expect(ownerControls.healthReasons).toContain('overdue_task');

    const risk = await json<{ id: string; status: string; version: number }>(
      await h.call(owner, 'POST', `/v1/projects/${company.id}/risks`, {
        title: 'Vendor latency',
        ownerId: member.userId,
        severity: 'high',
        mitigation: 'Monitor',
        targetOn: '2026-12-18',
      }),
      201
    );
    expect(
      (await errorOf(
        await h.call(member, 'PATCH', `/v1/projects/${company.id}/risks/${risk.id}`, {
          expectedVersion: 1,
          title: null,
          ownerId: null,
          severity: null,
          mitigation: null,
          targetOn: null,
          status: 'resolved',
          resolutionNote: '   ',
        }),
        400
      )).errors?.[0]?.field
    ).toBe('/resolutionNote');
    const resolvedRisk = await json<{ status: string; resolvedBy: string; version: number }>(
      await h.call(member, 'PATCH', `/v1/projects/${company.id}/risks/${risk.id}`, {
        expectedVersion: 1,
        title: null,
        ownerId: null,
        severity: null,
        mitigation: null,
        targetOn: null,
        status: 'resolved',
        resolutionNote: 'Cache deployed',
      }),
      200
    );
    expect(resolvedRisk).toMatchObject({
      status: 'resolved',
      resolvedBy: member.userId,
      version: 2,
    });
    const riskList = await json<{ data: unknown[] }>(
      await h.call(member, 'GET', `/v1/projects/${company.id}/risks`),
      200
    );
    expect(riskList.data).toHaveLength(1);
  });

  test('handover preconditions, recipient decision, lock, archive, restore and reopen', async () => {
    const h = createHarness();
    const owner = actorFor(h.store, 'alex@rantai.test');
    const admin = actorFor(h.store, 'chris@rantai.test');
    const member = actorFor(h.store, 'jordan@rantai.test');
    const project = seedProject(h, { key: 'HND', leadId: owner.userId, visibility: 'company' });

    // Active projects cannot be archived before a handover is accepted, even by an org admin.
    expect(
      (await errorOf(
        await h.call(admin, 'POST', `/v1/projects/${project.id}/archive`, { expectedVersion: 1 }),
        409
      )).code
    ).toBe('conflict');
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/archive`, { expectedVersion: 1 }),
        409
      )).code
    ).toBe('conflict');
    expect(h.state().projects.get(project.id)).toMatchObject({ state: 'active', version: 1 });

    const emptyBody = {
      recipientId: member.userId,
      summary: 'Ready',
      proof: 'Proof',
      riskAcceptanceNote: null,
      reviewOn: '2026-12-20',
    };
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, emptyBody),
        409
      )).code
    ).toBe('conflict');

    const task = await createWorkItem(h, member, owner, project.id, 'Final report');
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, emptyBody),
        409
      )).code
    ).toBe('conflict');
    h.state().items.get(task.id)!.category = 'done';

    const milestone = await json<{ id: string }>(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/milestones`, {
        title: 'Gate',
        ownerId: owner.userId,
        targetOn: '2026-12-19',
        isRequired: true,
        notes: '',
      }),
      201
    );
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, emptyBody),
        409
      )).code
    ).toBe('conflict');
    expect(
      (
        await h.call(owner, 'PATCH', `/v1/projects/${project.id}/milestones/${milestone.id}`, {
          expectedVersion: 1,
          title: null,
          ownerId: null,
          targetOn: null,
          isRequired: null,
          status: 'completed',
          notes: null,
        })
      ).status
    ).toBe(200);

    await json(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/risks`, {
        title: 'Residual risk',
        ownerId: owner.userId,
        severity: 'medium',
        mitigation: 'Watch',
        targetOn: null,
      }),
      201
    );
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, emptyBody),
        409
      )).code
    ).toBe('conflict');
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, {
          ...emptyBody,
          recipientId: owner.userId,
          riskAcceptanceNote: 'Accepted',
        }),
        403
      )).code
    ).toBe('permission_denied');

    const validBody = {
      recipientId: member.userId,
      summary: 'Campaign complete',
      proof: 'Analytics export',
      riskAcceptanceNote: 'Residual accepted',
      reviewOn: '2026-12-22',
    };
    const handover = await json<{ id: string; status: string; version: number }>(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, validBody),
      201
    );
    expect(handover).toMatchObject({ status: 'pending', version: 1 });
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/handovers/${handover.id}/decide`, {
          expectedVersion: 1,
          decision: 'accept',
          reason: null,
        }),
        403
      )).code
    ).toBe('permission_denied');

    const returned = await json<{ status: string; version: number }>(
      await h.call(member, 'POST', `/v1/handovers/${handover.id}/decide`, {
        expectedVersion: 1,
        decision: 'return',
        reason: 'Add breakdown',
      }),
      200
    );
    expect(returned).toMatchObject({ status: 'returned', version: 2 });

    const handover2 = await json<{ id: string }>(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/handovers`, {
        ...validBody,
        summary: 'Campaign complete with breakdown',
      }),
      201
    );
    const accepted = await json<{ status: string; version: number }>(
      await h.call(member, 'POST', `/v1/handovers/${handover2.id}/decide`, {
        expectedVersion: 1,
        decision: 'accept',
        reason: 'Verified',
      }),
      200
    );
    expect(accepted).toMatchObject({ status: 'accepted', version: 2 });

    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/milestones`, {
          title: 'Locked',
          ownerId: owner.userId,
          targetOn: '2026-12-25',
          isRequired: false,
          notes: '',
        }),
        409
      )).code
    ).toBe('conflict');

    const archiveKey = crypto.randomUUID();
    const archived = await json<{ state: string; version: number }>(
      await h.call(
        owner,
        'POST',
        `/v1/projects/${project.id}/archive`,
        { expectedVersion: 2 },
        { key: archiveKey }
      ),
      200
    );
    expect(archived).toMatchObject({ state: 'archived', version: 3 });
    expect(
      await json<{ state: string; version: number }>(
        await h.call(
          owner,
          'POST',
          `/v1/projects/${project.id}/archive`,
          { expectedVersion: 2 },
          { key: archiveKey }
        ),
        200
      )
    ).toMatchObject({ state: 'archived', version: 3 });
    const restored = await json<{ state: string; version: number }>(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/restore`, {
        expectedVersion: 3,
      }),
      200
    );
    expect(restored).toMatchObject({ state: 'closed', version: 4 });
    expect(
      (await errorOf(
        await h.call(member, 'POST', `/v1/projects/${project.id}/reopen`, {
          expectedVersion: 4,
          reason: 'Try',
        }),
        403
      )).code
    ).toBe('permission_denied');
    expect(
      (await errorOf(
        await h.call(owner, 'POST', `/v1/projects/${project.id}/reopen`, {
          expectedVersion: 4,
          reason: '   ',
        }),
        400
      )).errors?.[0]?.field
    ).toBe('/reason');
    const reopened = await json<{ state: string; version: number }>(
      await h.call(owner, 'POST', `/v1/projects/${project.id}/reopen`, {
        expectedVersion: 4,
        reason: 'Post-launch follow-up',
      }),
      200
    );
    expect(reopened).toMatchObject({ state: 'active', version: 5 });
    const handovers = await json<{ data: unknown[] }>(
      await h.call(owner, 'GET', `/v1/projects/${project.id}/handovers`),
      200
    );
    expect(handovers.data).toHaveLength(2);
  });
});
