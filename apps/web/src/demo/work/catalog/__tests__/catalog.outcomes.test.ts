import { describe, expect, test } from 'bun:test';
import { createHarness } from './harness';

interface Goal {
  id: string;
  outcomeStatus: string;
  keyResults: { id: string; outcomeStatus: string }[];
}
interface Metric {
  id: string;
  status: string;
  latestValue: number | null;
  relativeProgressPercent: number | null;
  absoluteDelta: number | null;
}
interface Followup {
  id: string;
  targetKind: string;
  productId: string | null;
  opportunityId: string | null;
  workItemId: string | null;
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('work catalog demo: outcomes', () => {
  test('goals, metric math, observations, corrections, closed projects and follow-ups', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const guest = await h.person('guest', owner.orgId);
    const prod1 = h.product(owner.orgId, owner.userId);
    const prod2 = h.product(owner.orgId, owner.userId, { name: 'TokenHub' });
    const privateProd = h.product(owner.orgId, owner.userId, {
      name: 'Private Core',
      visibility: 'private',
      memberIds: [],
    });
    const multi = h.project(owner.orgId, owner.userId);
    h.state(owner.orgId).projectLinks.set(multi.id, [
      { productId: prod1.id, mode: 'all', itemIds: [] },
      { productId: prod2.id, mode: 'all', itemIds: [] },
    ]);
    const solo = h.project(owner.orgId, owner.userId, { key: 'SOLO', name: 'Ops Cleanup' });

    await expect(
      errorCode(
        await h.call('POST', '/v1/goals', owner, {
          body: {
            title: 'Speed up delivery',
            periodLabel: '2026-Q4',
            startsOn: '2026-10-01',
            endsOn: '2026-12-31',
            status: 'active',
            keyResults: [],
          },
        }),
      ),
    ).resolves.toBe('conflict');
    await expect(
      errorCode(
        await h.call('POST', '/v1/goals', guest, {
          body: {
            title: 'Guest goal',
            periodLabel: '2026-Q4',
            startsOn: '2026-10-01',
            endsOn: '2026-12-31',
            status: 'draft',
          },
        }),
      ),
    ).resolves.toBe('permission_denied');
    const goal = await h.json<Goal>(
      await h.call('POST', '/v1/goals', owner, {
        body: {
          title: 'Speed up delivery',
          periodLabel: '2026-Q4',
          startsOn: '2026-10-01',
          endsOn: '2026-12-31',
          status: 'active',
          keyResults: [{ title: 'Cut cycle time' }],
        },
      }),
      201,
    );
    expect(goal.outcomeStatus).toBe('pending');
    const krId = goal.keyResults[0]!.id;

    const mDown = await h.json<Metric>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'Lead time',
          unit: 'days',
          direction: 'lower_is_better',
          baseline: 12,
          target: 6,
          projectId: multi.id,
        },
      }),
      201,
    );
    const mEqual = await h.json<Metric>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'Critical incidents',
          unit: 'count',
          direction: 'lower_is_better',
          baseline: 0,
          target: 0,
          keyResultId: krId,
        },
      }),
      201,
    );
    const mEmpty = await h.json<Metric>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'Conversion rate',
          unit: 'proportion_percent',
          direction: 'higher_is_better',
          baseline: 8,
          target: 12,
          projectId: solo.id,
        },
      }),
      201,
    );
    multi.state = 'closed';
    const obsDown = await h.json<{ id: string }>(
      await h.call('POST', `/v1/metrics/${mDown.id}/observations`, owner, {
        body: { value: 8, observedOn: '2026-12-10', learning: 'SSO handoff caused 2 days delay' },
      }),
      201,
    );
    await h.json(
      await h.call('POST', `/v1/metrics/${mEqual.id}/observations`, owner, {
        body: { value: 0, observedOn: '2026-12-10' },
      }),
      201,
    );
    await expect(
      errorCode(
        await h.call('POST', `/v1/metrics/${mEmpty.id}/observations`, owner, {
          body: { value: 120, observedOn: '2026-12-10' },
        }),
      ),
    ).resolves.toBe('invalid_request');
    const downNow = await h.json<Metric>(await h.call('GET', `/v1/metrics/${mDown.id}`, owner), 200);
    expect(downNow.status).toBe('missed');
    expect(Math.round((downNow.relativeProgressPercent ?? 0) * 10) / 10).toBe(66.7);
    const equalNow = await h.json<Metric>(await h.call('GET', `/v1/metrics/${mEqual.id}`, owner), 200);
    expect(equalNow).toMatchObject({ status: 'met', latestValue: 0, relativeProgressPercent: null });
    const emptyNow = await h.json<Metric>(await h.call('GET', `/v1/metrics/${mEmpty.id}`, owner), 200);
    expect(emptyNow).toMatchObject({ status: 'pending', latestValue: null });
    const goalNow = await h.json<Goal>(await h.call('GET', `/v1/goals/${goal.id}`, owner), 200);
    expect(goalNow.outcomeStatus).toBe('met');

    const correction = await h.json<{ id: string; supersedesId: string | null }>(
      await h.call('POST', `/v1/metrics/${mDown.id}/observations`, owner, {
        body: {
          value: 7,
          observedOn: '2026-12-10',
          supersedesId: obsDown.id,
          learning: 'Corrected delay',
        },
      }),
      201,
    );
    expect(correction.supersedesId).toBe(obsDown.id);
    const correctedMetric = await h.json<Metric>(await h.call('GET', `/v1/metrics/${mDown.id}`, owner), 200);
    expect(correctedMetric.latestValue).toBe(7);
    const observations = await h.json<{ data: { id: string }[] }>(
      await h.call('GET', `/v1/metrics/${mDown.id}/observations`, owner),
      200,
    );
    expect(observations.data.map((row) => row.id)).toEqual([obsDown.id, correction.id]);

    await expect(
      errorCode(
        await h.call('POST', `/v1/observations/${obsDown.id}/follow-ups`, owner, {
          body: { productId: null, title: 'Fix SSO lag' },
        }),
      ),
    ).resolves.toBe('invalid_request');
    const fuKey = Bun.randomUUIDv7();
    const fuBody = { productId: prod2.id, title: 'Fix SSO lag' };
    const fu = await h.json<Followup>(
      await h.call('POST', `/v1/observations/${obsDown.id}/follow-ups`, owner, {
        body: fuBody,
        key: fuKey,
      }),
      201,
    );
    expect(fu).toMatchObject({ targetKind: 'opportunity', productId: prod2.id });
    expect(fu.opportunityId).toBeTruthy();
    expect(
      await h.json(
        await h.call('POST', `/v1/observations/${obsDown.id}/follow-ups`, owner, {
          body: fuBody,
          key: fuKey,
        }),
        201,
      ),
    ).toEqual(fu);
    await expect(
      errorCode(
        await h.call('POST', `/v1/observations/${obsDown.id}/follow-ups`, owner, {
          body: fuBody,
        }),
      ),
    ).resolves.toBe('conflict');
    const createdOpp = await h.json<{ productId: string; evidenceContext: string; stage: string }>(
      await h.call('GET', `/v1/opportunities/${fu.opportunityId}`, owner),
      200,
    );
    expect(createdOpp.productId).toBe(prod2.id);
    expect(createdOpp.evidenceContext).toBe('SSO handoff caused 2 days delay');
    expect(createdOpp.stage).toBe('discovery');

    const obsSolo = await h.json<{ id: string }>(
      await h.call('POST', `/v1/metrics/${mEmpty.id}/observations`, owner, {
        body: { value: 9, observedOn: '2026-12-11', learning: 'Needs copy tweak' },
      }),
      201,
    );
    const soloFu = await h.json<Followup>(
      await h.call('POST', `/v1/observations/${obsSolo.id}/follow-ups`, owner, {
        body: { productId: null, title: 'Update CTA copy' },
      }),
      201,
    );
    expect(soloFu.targetKind).toBe('work_item');
    expect(soloFu.workItemId).toBeTruthy();
    const workItem = h.state(owner.orgId).items.get(soloFu.workItemId!);
    expect(workItem).toMatchObject({
      title: 'Update CTA copy',
      description: 'Needs copy tweak',
      projectId: solo.id,
      reporterId: owner.userId,
      assigneeId: owner.userId,
    });
    solo.state = 'archived';
    await expect(
      errorCode(
        await h.call('POST', `/v1/metrics/${mEmpty.id}/observations`, owner, {
          body: { value: 10, observedOn: '2026-12-12' },
        }),
      ),
    ).resolves.toBe('conflict');
    const unauth = await h.call('GET', `/v1/metrics/${mEmpty.id}`, owner);
    expect(unauth.status).toBe(200);

    const privateGoal = await h.json<Goal>(
      await h.call('POST', '/v1/goals', owner, {
        body: {
          title: 'Private objective',
          periodLabel: '2026-Q4',
          startsOn: '2026-10-01',
          endsOn: '2026-12-31',
          status: 'draft',
          productIds: [privateProd.id],
        },
      }),
      201,
    );
    const member = await h.person('member', owner.orgId);
    await expect(errorCode(await h.call('GET', `/v1/goals/${privateGoal.id}`, member))).resolves.toBe('not_found');
    const memberGoals = await h.json<{ data: Goal[] }>(await h.call('GET', '/v1/goals', member), 200);
    expect(memberGoals.data.some((row) => row.id === privateGoal.id)).toBe(false);

    const initiative = await h.json<{ id: string; goalIds: string[]; productIds: string[]; projectIds: string[] }>(
      await h.call('POST', '/v1/initiatives', owner, {
        body: {
          title: 'Faster releases',
          status: 'active',
          goalIds: [goal.id],
          productIds: [prod1.id],
          projectIds: [multi.id],
        },
      }),
      201,
    );
    expect(initiative.goalIds).toEqual([goal.id]);
    expect(initiative.productIds).toEqual([prod1.id]);
    expect(initiative.projectIds).toEqual([multi.id]);
    await expect(errorCode(await h.call('GET', `/v1/initiatives/${initiative.id}`, guest))).resolves.toBe('not_found');
    const guestInitiatives = await h.json<{ data: unknown[] }>(
      await h.call('GET', '/v1/initiatives', guest),
      200,
    );
    expect(guestInitiatives.data).toEqual([]);
  });

  test('goal period outcome turns missed after the period ends with measured results below target', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const project = h.project(owner.orgId, owner.userId);
    const goal = await h.json<Goal>(
      await h.call('POST', '/v1/goals', owner, {
        body: {
          title: 'Old target',
          periodLabel: '2020-Q1',
          startsOn: '2020-01-01',
          endsOn: '2020-03-31',
          status: 'active',
          keyResults: [{ title: 'Reach 10' }],
        },
      }),
      201,
    );
    const metric = await h.json<Metric>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'Adoption',
          unit: 'number',
          direction: 'higher_is_better',
          baseline: 0,
          target: 10,
          keyResultId: goal.keyResults[0]!.id,
        },
      }),
      201,
    );
    await h.json(
      await h.call('POST', `/v1/metrics/${metric.id}/observations`, owner, {
        body: { value: 5, observedOn: '2020-03-01' },
      }),
      201,
    );
    const ended = await h.json<Goal>(await h.call('GET', `/v1/goals/${goal.id}`, owner), 200);
    expect(ended.keyResults[0]?.outcomeStatus).toBe('missed');
    expect(ended.outcomeStatus).toBe('missed');
    const archivedMetric = await h.json<Metric>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'Closed metric',
          unit: 'number',
          direction: 'higher_is_better',
          baseline: 0,
          target: 5,
          projectId: project.id,
        },
      }),
      201,
    );
    project.state = 'archived';
    await expect(
      errorCode(
        await h.call('POST', '/v1/metrics', owner, {
          body: {
            name: 'Blocked metric',
            unit: 'number',
            direction: 'higher_is_better',
            baseline: 0,
            target: 5,
            projectId: project.id,
          },
        }),
      ),
    ).resolves.toBe('conflict');
    await expect(
      errorCode(
        await h.call('POST', `/v1/metrics/${archivedMetric.id}/observations`, owner, {
          body: { value: 1, observedOn: '2026-12-10' },
        }),
      ),
    ).resolves.toBe('conflict');
  });
});
