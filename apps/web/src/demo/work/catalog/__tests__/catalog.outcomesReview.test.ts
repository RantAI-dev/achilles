import { describe, expect, test } from 'bun:test';
import { createHarness } from './harness';

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('work catalog demo: review fixes (items 3, 7, 8)', () => {
  test('item 3: KR metric creation requires goal edit; observations allow KR/metric/goal owners and refuse closed goals', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const krOwner = await h.person('kr-owner', owner.orgId);
    const metricOwner = await h.person('metric-owner', owner.orgId);
    const reader = await h.person('reader', owner.orgId);
    const privateProd = h.product(owner.orgId, owner.userId, {
      name: 'Private',
      visibility: 'private',
      memberIds: [],
    });

    const publicGoal = await h.json<{ id: string; version: number; keyResults: { id: string }[] }>(
      await h.call('POST', '/v1/goals', owner, {
        body: {
          title: 'Reduce latency',
          periodLabel: '2026-Q4',
          startsOn: '2026-10-01',
          endsOn: '2026-12-31',
          status: 'active',
          keyResults: [{ title: 'P95 < 200ms', ownerId: krOwner.userId }],
        },
      }),
      201,
    );
    const privateGoal = await h.json<{ id: string; keyResults: { id: string }[] }>(
      await h.call('POST', '/v1/goals', owner, {
        body: {
          title: 'Hidden objective',
          periodLabel: '2026-Q4',
          startsOn: '2026-10-01',
          endsOn: '2026-12-31',
          status: 'active',
          keyResults: [{ title: 'Secret KR' }],
          productIds: [privateProd.id],
        },
      }),
      201,
    );

    const krId = publicGoal.keyResults[0]!.id;
    const privateKrId = privateGoal.keyResults[0]!.id;

    // Unreadable goal -> 404 not_found.
    await expect(
      errorCode(
        await h.call('POST', '/v1/metrics', reader, {
          body: {
            name: 'Secret metric',
            unit: 'number',
            direction: 'higher_is_better',
            baseline: 0,
            target: 10,
            keyResultId: privateKrId,
          },
        }),
      ),
    ).resolves.toBe('not_found');

    // Readable goal, non-editor (even KR owner or reader) -> 403 permission_denied for adding metric.
    for (const actor of [krOwner, reader]) {
      await expect(
        errorCode(
          await h.call('POST', '/v1/metrics', actor, {
            body: {
              name: 'Unauthorized KR metric',
              unit: 'number',
              direction: 'higher_is_better',
              baseline: 0,
              target: 10,
              keyResultId: krId,
            },
          }),
        ),
      ).resolves.toBe('permission_denied');
    }

    // Goal owner can create KR metric with a separate metric owner.
    const metric = await h.json<{ id: string }>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'P95 latency',
          unit: 'number',
          direction: 'lower_is_better',
          baseline: 500,
          target: 200,
          ownerId: metricOwner.userId,
          keyResultId: krId,
        },
      }),
      201,
    );

    // Key result owner (does not own goal or metric) can record progress.
    const obsKr = await h.json<{ id: string }>(
      await h.call('POST', `/v1/metrics/${metric.id}/observations`, krOwner, {
        body: { value: 300, observedOn: '2026-12-09' },
      }),
      201,
    );

    // Metric owner (does not own goal or KR) can record progress / corrections.
    const obs = await h.json<{ id: string }>(
      await h.call('POST', `/v1/metrics/${metric.id}/observations`, metricOwner, {
        body: { value: 250, observedOn: '2026-12-10', supersedesId: obsKr.id },
      }),
      201,
    );

    // Reader without a role gets 403 permission_denied.
    await expect(
      errorCode(
        await h.call('POST', `/v1/metrics/${metric.id}/observations`, reader, {
          body: { value: 240, observedOn: '2026-12-10' },
        }),
      ),
    ).resolves.toBe('permission_denied');

    // Close the goal.
    await h.json(
      await h.call('PATCH', `/v1/goals/${publicGoal.id}`, owner, {
        body: { expectedVersion: publicGoal.version, status: 'closed' },
      }),
      200,
    );

    // Closed goal refuses goal update, new KR metrics, and observations from KR/metric/goal owners with 409 conflict.
    await expect(
      errorCode(
        await h.call('PATCH', `/v1/goals/${publicGoal.id}`, owner, {
          body: { expectedVersion: publicGoal.version + 1, title: 'Renamed' },
        }),
      ),
    ).resolves.toBe('conflict');
    await expect(
      errorCode(
        await h.call('POST', '/v1/metrics', owner, {
          body: {
            name: 'After close',
            unit: 'number',
            direction: 'lower_is_better',
            baseline: 10,
            target: 5,
            keyResultId: krId,
          },
        }),
      ),
    ).resolves.toBe('conflict');
    for (const actor of [krOwner, metricOwner, owner]) {
      await expect(
        errorCode(
          await h.call('POST', `/v1/metrics/${metric.id}/observations`, actor, {
            body: { value: 180, observedOn: '2026-12-11', supersedesId: obs.id },
          }),
        ),
      ).resolves.toBe('conflict');
    }
    await expect(
      errorCode(
        await h.call('POST', `/v1/metrics/${metric.id}/observations`, reader, {
          body: { value: 180, observedOn: '2026-12-11' },
        }),
      ),
    ).resolves.toBe('permission_denied');
  });

  test('item 7: replayed create_initiative rechecks access after private context revocation', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const member = await h.person('member', owner.orgId);
    const privateProd = h.product(owner.orgId, owner.userId, {
      name: 'Secret product',
      visibility: 'private',
      memberIds: [member.userId],
    });
    const key = Bun.randomUUIDv7();
    const body = {
      title: 'Private initiative',
      ownerId: owner.userId,
      status: 'active',
      productIds: [privateProd.id],
    };
    const created = await h.json<{ id: string }>(
      await h.call('POST', '/v1/initiatives', member, { body, key }),
      201,
    );
    expect(created.id).toBeTruthy();

    // Revoke member from the private product.
    privateProd.memberIds = [];
    await expect(
      errorCode(await h.call('POST', '/v1/initiatives', member, { body, key })),
    ).resolves.toBe('not_found');
  });

  test('item 8: superseded observation with a later date does not count as latest value or KR status', async () => {
    const h = createHarness();
    const owner = await h.person('owner');
    const goal = await h.json<{ id: string; keyResults: { id: string }[] }>(
      await h.call('POST', '/v1/goals', owner, {
        body: {
          title: 'Hit conversion target',
          periodLabel: '2026-Q4',
          startsOn: '2026-10-01',
          endsOn: '2026-12-31',
          status: 'active',
          keyResults: [{ title: 'Reach 50%' }],
        },
      }),
      201,
    );
    const metric = await h.json<{ id: string }>(
      await h.call('POST', '/v1/metrics', owner, {
        body: {
          name: 'Conversion',
          unit: 'proportion_percent',
          direction: 'higher_is_better',
          baseline: 10,
          target: 50,
          keyResultId: goal.keyResults[0]!.id,
        },
      }),
      201,
    );

    // Wrong observation recorded on a later date that meets the target.
    const wrong = await h.json<{ id: string }>(
      await h.call('POST', `/v1/metrics/${metric.id}/observations`, owner, {
        body: { value: 80, observedOn: '2026-12-20' },
      }),
      201,
    );
    // Correction supersedes it with an earlier observedOn and a missed value.
    await h.json(
      await h.call('POST', `/v1/metrics/${metric.id}/observations`, owner, {
        body: { value: 20, observedOn: '2026-12-10', supersedesId: wrong.id },
      }),
      201,
    );

    const detail = await h.json<{ latestValue: number | null; latestObservedOn: string | null; status: string }>(
      await h.call('GET', `/v1/metrics/${metric.id}`, owner),
      200,
    );
    expect(detail).toMatchObject({ latestValue: 20, latestObservedOn: '2026-12-10', status: 'missed' });

    const goalView = await h.json<{ outcomeStatus: string; keyResults: { outcomeStatus: string }[] }>(
      await h.call('GET', `/v1/goals/${goal.id}`, owner),
      200,
    );
    expect(goalView.keyResults[0]?.outcomeStatus).toBe('missed');
    expect(goalView.outcomeStatus).toBe('missed');
  });
});
