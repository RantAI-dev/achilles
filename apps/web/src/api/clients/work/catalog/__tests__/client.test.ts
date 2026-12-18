import { describe, expect, test } from 'bun:test';
import type { Transport, TransportRequest } from '../../../../http';
import { createWorkCatalogClient } from '../index';

class RecordingTransport implements Transport {
  requests: TransportRequest[] = [];
  reply: unknown = {};
  async request<T>(req: TransportRequest): Promise<T> {
    this.requests.push(req);
    return this.reply as T;
  }
}

describe('createWorkCatalogClient', () => {
  test('typed reads and queries forward the signal and encode path ids', async () => {
    const transport = new RecordingTransport();
    const client = createWorkCatalogClient(transport);
    const signal = new AbortController().signal;
    await client.listFeatures(
      'prod/1',
      { q: 'task flow', stage: 'live', includeRetired: true, limit: 10 },
      signal,
    );
    expect(transport.requests[0]).toEqual({
      method: 'GET',
      path: '/v1/products/prod%2F1/features?q=task%20flow&stage=live&includeRetired=true&limit=10',
      signal,
    });
    await client.listMetrics({ featureId: 'f1', cursor: 'c1' }, signal);
    expect(transport.requests[1]?.path).toBe('/v1/metrics?featureId=f1&cursor=c1');
    expect(transport.requests[1]?.signal).toBe(signal);
    await client.listGoals({ limit: 5 }, signal);
    expect(transport.requests[2]?.path).toBe('/v1/goals?limit=5');
    await client.deleteArea('area/1', 3, signal);
    expect(transport.requests[3]).toEqual({
      method: 'DELETE',
      path: '/v1/product-areas/area%2F1?expectedVersion=3',
      signal,
    });
  });

  test('idempotent POSTs carry a custom or fresh key; PATCHes and confirms keep their bodies', async () => {
    const transport = new RecordingTransport();
    const client = createWorkCatalogClient(transport);
    const signal = new AbortController().signal;
    const body = { name: 'Work', description: '' };
    await client.createFeature('p1', body, { idempotencyKey: 'key-1', signal });
    expect(transport.requests[0]).toEqual({
      method: 'POST',
      path: '/v1/products/p1/features',
      headers: { 'Idempotency-Key': 'key-1' },
      body,
      signal,
    });
    await client.createFeature('p1', body);
    await client.createFeature('p1', body);
    const first = transport.requests[1]?.headers?.['Idempotency-Key'];
    const second = transport.requests[2]?.headers?.['Idempotency-Key'];
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatch(/^[0-9a-f-]{36}$/);
    expect(first).not.toBe(second);
    await client.updateFeature('f/1', { expectedVersion: 1, name: 'Renamed' }, signal);
    expect(transport.requests[3]).toEqual({
      method: 'PATCH',
      path: '/v1/features/f%2F1',
      body: { expectedVersion: 1, name: 'Renamed' },
      signal,
    });
    await client.reviewRelease('r1', { expectedVersion: 1 }, { idempotencyKey: 'rev-1' });
    expect(transport.requests[4]).toEqual({
      method: 'POST',
      path: '/v1/releases/r1/review',
      headers: { 'Idempotency-Key': 'rev-1' },
      body: { expectedVersion: 1 },
      signal: undefined,
    });
    await client.confirmRelease(
      'r1',
      { expectedVersion: 1, reviewToken: 'tok' },
      { idempotencyKey: 'conf-1', signal },
    );
    expect(transport.requests[5]?.path).toBe('/v1/releases/r1/confirm');
    expect(transport.requests[5]?.headers).toEqual({ 'Idempotency-Key': 'conf-1' });
    expect(transport.requests[5]?.signal).toBe(signal);
  });

  test('every catalog POST route uses the transport with a key', async () => {
    const transport = new RecordingTransport();
    const client = createWorkCatalogClient(transport);
    await client.createArea('p1', { name: 'General', isDefault: true }, { idempotencyKey: 'k1' });
    await client.mergeArea('a1', { expectedVersion: 1, targetAreaId: 'a2' }, { idempotencyKey: 'k2' });
    await client.addFeatureDocument('f1', { sourceId: 's1' }, { idempotencyKey: 'k3' });
    await client.addFeatureDecision('f1', { title: 'T', reason: 'R' }, { idempotencyKey: 'k4' });
    await client.createOpportunity('p1', { problem: 'P' }, { idempotencyKey: 'k5' });
    await client.addOpportunityEvidence('o1', { sourceKind: 'manual', summary: 'S' }, { idempotencyKey: 'k6' });
    await client.createRelease('p1', { name: '1.0', ownerId: 'u1', itemIds: [] }, { idempotencyKey: 'k7' });
    await client.createGoal({ title: 'G', periodLabel: 'Q', startsOn: '2026-01-01', endsOn: '2026-03-31' }, { idempotencyKey: 'k8' });
    await client.createInitiative({ title: 'I' }, { idempotencyKey: 'k9' });
    await client.createMetric(
      { name: 'M', unit: 'number', direction: 'higher_is_better', baseline: 0, target: 1, projectId: 'p' },
      { idempotencyKey: 'k10' },
    );
    await client.recordMetricObservation('m1', { value: 1, observedOn: '2026-01-01' }, { idempotencyKey: 'k11' });
    await client.createObservationFollowup('obs1', { title: 'F' }, { idempotencyKey: 'k12' });
    expect(transport.requests.every((request) => request.method === 'POST')).toBe(true);
    expect(transport.requests.map((request) => request.headers?.['Idempotency-Key'])).toEqual([
      'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'k10', 'k11', 'k12',
    ]);
    expect(transport.requests.map((request) => request.path)).toEqual([
      '/v1/products/p1/areas',
      '/v1/product-areas/a1/merge',
      '/v1/features/f1/documents',
      '/v1/features/f1/decisions',
      '/v1/products/p1/opportunities',
      '/v1/opportunities/o1/evidence',
      '/v1/products/p1/releases',
      '/v1/goals',
      '/v1/initiatives',
      '/v1/metrics',
      '/v1/metrics/m1/observations',
      '/v1/observations/obs1/follow-ups',
    ]);
  });
});
