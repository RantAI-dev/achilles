import { describe, expect, test } from 'bun:test';
import type { Transport, TransportRequest } from '../../../../http';
import { createFetchTransport } from '../../../../http';
import { createWorkItemsClient, workItemsListPath } from '..';
import { DemoStore } from '../../../../../demo/store';
import { createItemsFetch, setupOrg, itemBody } from '../../../../../demo/work/items/__tests__/harness';

function recordingTransport() {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return {} as T;
    },
  };
  return { transport, requests };
}

describe('work items client', () => {
  test('builds repeated filter query and cursor paths', () => {
    expect(workItemsListPath()).toBe('/v1/work-items');
    expect(
      workItemsListPath({
        q: 'launch',
        focusKind: 'project',
        focusId: 'p1',
        projectId: ['a', 'b'],
        category: 'todo',
        isBlocked: true,
        isUnassigned: true,
        archive: 'include',
        sort: '-dueOn',
        limit: 20,
        cursor: 'cur',
      }),
    ).toBe(
      '/v1/work-items?q=launch&focusKind=project&focusId=p1&projectId=a&projectId=b&category=todo&isBlocked=true&isUnassigned=true&archive=include&sort=-dueOn&limit=20&cursor=cur',
    );
  });

  test('sends typed requests, idempotency headers, encoding, and signals for every route', async () => {
    const { transport, requests } = recordingTransport();
    const client = createWorkItemsClient(transport);
    const controller = new AbortController();

    await client.listWorkItems({ limit: 5 }, controller.signal);
    await client.getWorkItem('a/b', controller.signal);
    await client.createWorkItem({ title: 'T', typeKey: 'task', assigneeId: 'u1' }, { signal: controller.signal });
    const created = requests[2]!;
    expect(created.headers?.['Idempotency-Key']).toBeTruthy();
    expect(created.signal).toBe(controller.signal);

    await client.createWorkItem(
      { title: 'T', typeKey: 'task', assigneeId: 'u1' },
      { idempotencyKey: 'fixed-key', signal: controller.signal },
    );
    expect(requests[3]!.headers).toEqual({ 'Idempotency-Key': 'fixed-key' });

    await client.patchWorkItem('i1', { expectedVersion: 1, changes: { title: 'N' } }, controller.signal);
    await client.bulkEditWorkItems({ targets: [{ id: 'i1', expectedVersion: 1 }], changes: { priority: 'high' } });
    await client.moveWorkItem('i1', { expectedVersion: 1, projectId: null, teamId: null }, 'move-key');
    await client.reparentWorkItem('i1', { expectedVersion: 1, parentId: null });
    await client.transitionWorkItem('i1', { expectedVersion: 1, category: 'done' });
    await client.replaceWorkItemLinks('i1', {
      expectedVersion: 1,
      productIds: [],
      featureIds: [],
      blockedByIds: [],
      relatedIds: [],
      duplicateOfId: null,
    });
    await client.listWorkItemComments('i1', { limit: 10, cursor: 'c1' }, controller.signal);
    await client.createWorkItemComment('i1', { body: 'Hi' });
    await client.replaceWorkItemWatchers('i1', { userIds: [] });
    await client.listWorkItemHistory('i1', { limit: 5 });
    await client.addWorkItemChecklistEntry('i1', { expectedVersion: 1, text: 'Step' });
    await client.patchWorkItemChecklistEntry('i1', 'e1', { expectedVersion: 2, isDone: true });
    await client.deleteWorkItemChecklistEntry('i1', 'e1', 3, controller.signal);
    await client.promoteWorkItemChecklistEntry('i1', 'e1');
    await client.promoteWorkItemChecklistEntry('i1', 'e1', { expectedVersion: 4 }, 'promote-key');
    await client.listWorkViews({ limit: 5, cursor: 'v1' }, controller.signal);
    await client.createWorkView({ name: 'View' });
    await client.getWorkView('v1', controller.signal);
    await client.patchWorkView('v1', { expectedVersion: 1, layout: 'board' });
    await client.deleteWorkView('v1', 2, controller.signal);
    await client.rankWorkItem('i1', { beforeId: 'i2' }, undefined, controller.signal);

    expect(requests.map((req) => `${req.method} ${req.path}`)).toEqual([
      'GET /v1/work-items?limit=5',
      'GET /v1/work-items/a%2Fb',
      'POST /v1/work-items',
      'POST /v1/work-items',
      'PATCH /v1/work-items/i1',
      'POST /v1/work-items/bulk-edit',
      'POST /v1/work-items/i1/move',
      'POST /v1/work-items/i1/reparent',
      'POST /v1/work-items/i1/transition',
      'PUT /v1/work-items/i1/links',
      'GET /v1/work-items/i1/comments?limit=10&cursor=c1',
      'POST /v1/work-items/i1/comments',
      'PUT /v1/work-items/i1/watchers',
      'GET /v1/work-items/i1/history?limit=5',
      'POST /v1/work-items/i1/checklist',
      'PATCH /v1/work-items/i1/checklist/e1',
      'DELETE /v1/work-items/i1/checklist/e1?expectedVersion=3',
      'POST /v1/work-items/i1/checklist/e1/promote',
      'POST /v1/work-items/i1/checklist/e1/promote',
      'GET /v1/work-views?limit=5&cursor=v1',
      'POST /v1/work-views',
      'GET /v1/work-views/v1',
      'PATCH /v1/work-views/v1',
      'DELETE /v1/work-views/v1?expectedVersion=2',
      'POST /v1/work-items/i1/rank',
    ]);
    expect(requests[24]!.body).toEqual({ beforeId: 'i2' });
    expect(requests[6]!.headers).toEqual({ 'Idempotency-Key': 'move-key' });
    expect(requests[17]!.body).toBeUndefined();
    expect(requests[18]!.body).toEqual({ expectedVersion: 4 });
    expect(requests[18]!.headers).toEqual({ 'Idempotency-Key': 'promote-key' });
    expect(requests[16]!.signal).toBe(controller.signal);
  });

  test('round-trips through the demo handlers with the fetch transport', async () => {
    const store = new DemoStore();
    const { owner } = await setupOrg(store);
    const itemsFetch = createItemsFetch(store);
    const fetchWithCookie = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set('cookie', owner.cookie);
      return itemsFetch(path, { ...init, headers });
    };
    const transport = createFetchTransport({ fetch: fetchWithCookie, baseUrl: '' });
    const client = createWorkItemsClient(transport);
    const created = await client.createWorkItem(itemBody(owner.userId) as never, { idempotencyKey: 'client-create' });
    expect(created.version).toBe(1);
    expect((await client.getWorkItem(created.id)).id).toBe(created.id);
    const page = await client.listWorkItems({ limit: 10 });
    expect(page.data.map((row) => row.id)).toContain(created.id);
    const patched = await client.patchWorkItem(created.id, {
      expectedVersion: 1,
      changes: { priority: 'urgent' },
    });
    expect(patched.priority).toBe('urgent');
    const view = await client.createWorkView({ name: 'Client view', layout: 'board' });
    expect((await client.getWorkView(view.id)).name).toBe('Client view');
    await client.deleteWorkView(view.id, 1);
  });
});
