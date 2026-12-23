import { describe, expect, test } from 'bun:test';
import type { Transport, TransportRequest } from '../../../../http';
import { createWorkDeliveryClient } from '../index';

function recordingTransport() {
  const calls: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(request: TransportRequest): Promise<T> {
      calls.push(request);
      return {} as T;
    },
  };
  return { calls, transport };
}

describe('work delivery client', () => {
  test('sends every delivery route with typed path, method, body and idempotency key', async () => {
    const { calls, transport } = recordingTransport();
    const client = createWorkDeliveryClient(transport);
    const controller = new AbortController();
    const signal = controller.signal;

    await client.listWorkRequests({ queue: 'inbox', projectId: 'p 1', limit: 10, cursor: 'c 2' }, signal);
    await client.createWorkRequest({ title: 'T' } as never, 'k1');
    await client.getWorkRequest('r/1', signal);
    await client.decideWorkRequest('r/1', { expectedVersion: 1 } as never, 'k2');
    await client.listRequests({ queue: 'approvals', teamId: 'team-1' }, signal);
    await client.createRequest({ serviceId: 'time_off', title: 'Leave' } as never, 'k3');
    await client.getRequest('r/2', signal);
    await client.decideRequest('r/2', { stepId: 's1' } as never, 'k4');
    await client.resubmitRequest('r/2', { expectedVersion: 2 } as never, 'k5');
    await client.fulfillRequest('r/2', { fulfillmentStepId: 'f1' } as never, 'k6');
    await client.resolveRequest('r/2', { expectedVersion: 3 } as never, 'k7');

    await client.getControls('proj/1', signal);
    await client.listMilestones('proj/1', { limit: 5, cursor: 'm1' }, signal);
    await client.createMilestone('proj/1', { title: 'M' } as never, 'k8');
    await client.updateMilestone('proj/1', 'ms/1', { expectedVersion: 1 } as never, signal);
    await client.listTargetChanges('proj/1', { limit: 5 }, signal);
    await client.recordTargetChange('proj/1', { expectedVersion: 1 } as never, 'k9');
    await client.getBudget('proj/1', signal);
    await client.upsertBudget('proj/1', { expectedVersion: 0 } as never, signal);
    await client.recordBudgetPayment('proj/1', { expectedVersion: 1 } as never, 'k10');
    await client.listFinanceAccess('proj/1', { limit: 4, cursor: 'u1' }, signal);
    await client.upsertFinanceAccess('proj/1', 'u/2', { access: 'manage' }, signal);
    await client.revokeFinanceAccess('proj/1', 'u/2', signal);
    await client.listRisks('proj/1', { cursor: 'r1' }, signal);
    await client.createRisk('proj/1', { title: 'R' } as never, 'k11');
    await client.updateRisk('proj/1', 'risk/1', { expectedVersion: 1 } as never, signal);

    await client.listHandovers('proj/1', { limit: 3 }, signal);
    await client.submitHandover('proj/1', { recipientId: 'u' } as never, 'k12');
    await client.decideHandover('ho/1', { expectedVersion: 1 } as never, 'k13');
    await client.archiveProject('proj/1', { expectedVersion: 1 } as never, 'k14');
    await client.restoreProject('proj/1', { expectedVersion: 2 } as never, 'k15');
    await client.reopenProject('proj/1', { expectedVersion: 3 } as never, 'k16');

    await client.listSprints('proj/1', { limit: 2 }, signal);
    await client.createSprint('proj/1', { name: 'S' } as never, 'k17');
    await client.getSprint('sp/1', signal);
    await client.replaceSprintItems('sp/1', { expectedVersion: 1 } as never, signal);
    await client.startSprint('sp/1', { expectedVersion: 1 } as never, 'k18');
    await client.finishSprint('sp/1', { expectedVersion: 2 } as never, {
      idempotencyKey: 'k19',
      signal,
    });

    expect(calls).toHaveLength(38);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v1/work-requests?queue=inbox&projectId=p+1&limit=10&cursor=c+2',
      'POST /v1/work-requests',
      'GET /v1/work-requests/r%2F1',
      'POST /v1/work-requests/r%2F1/decide',
      'GET /v1/requests?queue=approvals&teamId=team-1',
      'POST /v1/requests',
      'GET /v1/requests/r%2F2',
      'POST /v1/requests/r%2F2/decisions',
      'POST /v1/requests/r%2F2/resubmit',
      'POST /v1/requests/r%2F2/fulfill',
      'POST /v1/requests/r%2F2/resolve',
      'GET /v1/projects/proj%2F1/controls',
      'GET /v1/projects/proj%2F1/milestones?limit=5&cursor=m1',
      'POST /v1/projects/proj%2F1/milestones',
      'PATCH /v1/projects/proj%2F1/milestones/ms%2F1',
      'GET /v1/projects/proj%2F1/target-changes?limit=5',
      'POST /v1/projects/proj%2F1/target-changes',
      'GET /v1/projects/proj%2F1/budget',
      'PUT /v1/projects/proj%2F1/budget',
      'POST /v1/projects/proj%2F1/budget/payments',
      'GET /v1/projects/proj%2F1/finance-access?limit=4&cursor=u1',
      'PUT /v1/projects/proj%2F1/finance-access/u%2F2',
      'DELETE /v1/projects/proj%2F1/finance-access/u%2F2',
      'GET /v1/projects/proj%2F1/risks?cursor=r1',
      'POST /v1/projects/proj%2F1/risks',
      'PATCH /v1/projects/proj%2F1/risks/risk%2F1',
      'GET /v1/projects/proj%2F1/handovers?limit=3',
      'POST /v1/projects/proj%2F1/handovers',
      'POST /v1/handovers/ho%2F1/decide',
      'POST /v1/projects/proj%2F1/archive',
      'POST /v1/projects/proj%2F1/restore',
      'POST /v1/projects/proj%2F1/reopen',
      'GET /v1/projects/proj%2F1/sprints?limit=2',
      'POST /v1/projects/proj%2F1/sprints',
      'GET /v1/sprints/sp%2F1',
      'PUT /v1/sprints/sp%2F1/items',
      'POST /v1/sprints/sp%2F1/start',
      'POST /v1/sprints/sp%2F1/finish',
    ]);

    const keyed = calls.filter((call) => call.headers?.['Idempotency-Key']);
    expect(keyed).toHaveLength(19);
    expect(calls[1]?.headers).toEqual({ 'Idempotency-Key': 'k1' });
    expect(calls[3]?.headers).toEqual({ 'Idempotency-Key': 'k2' });
    expect(calls[37]?.headers).toEqual({ 'Idempotency-Key': 'k19' });
    expect(calls[0]?.signal).toBe(signal);
    expect(calls[2]?.signal).toBe(signal);
    expect(calls[37]?.signal).toBe(signal);
    expect(calls[18]?.headers).toBeUndefined();
    expect(calls[18]?.signal).toBe(signal);
    expect(calls[21]?.method).toBe('PUT');
    expect(calls[21]?.path).toBe('/v1/projects/proj%2F1/finance-access/u%2F2');
    expect(calls[21]?.body).toEqual({ access: 'manage' });
    expect(calls[22]?.method).toBe('DELETE');
    expect(calls[22]?.path).toBe('/v1/projects/proj%2F1/finance-access/u%2F2');
    expect(calls[22]?.body).toBeUndefined();
    expect(calls[36]?.body).toEqual({ expectedVersion: 1 });
    expect(calls[37]?.body).toEqual({ expectedVersion: 2 });
  });
});
