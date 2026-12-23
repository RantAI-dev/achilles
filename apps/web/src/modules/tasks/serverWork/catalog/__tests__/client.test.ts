import { describe, expect, it } from 'bun:test';
import type { Transport, TransportRequest } from '../../../../../api/http';
import { createWorkCatalogClient } from '../client';

function recordingTransport() {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(request: TransportRequest): Promise<T> {
      requests.push(request);
      return {} as T;
    },
  };
  return { requests, transport };
}

describe('work catalog client', () => {
  it('sends typed catalog, discovery, release and outcome routes with keys and signals', async () => {
    const { requests, transport } = recordingTransport();
    const client = createWorkCatalogClient(transport);
    const controller = new AbortController();
    const signal = controller.signal;

    await client.listAreas('p/1', { includeArchived: true, limit: 10, cursor: 'a' }, signal);
    await client.createArea('p/1', { name: 'Billing' }, 'k-area', signal);
    await client.updateArea('a/1', { expectedVersion: 2, name: 'Ops' }, signal);
    await client.deleteArea('a/1', 3, signal);
    await client.mergeArea('a/1', { expectedVersion: 4, targetAreaId: 'a2' }, 'k-merge', signal);
    await client.listFeatures('p/1', { q: 'task', areaId: 'a1', stage: 'live', includeRetired: true, limit: 5, cursor: 'f' }, signal);
    await client.getFeature('f/1', signal);
    await client.createFeature('p/1', { name: 'Tasks', areaId: 'a1' }, 'k-feature', signal);
    await client.updateFeature('f/1', { expectedVersion: 1, name: 'Work' }, signal);
    await client.listFeatureDocuments('f/1', { limit: 2 }, signal);
    await client.addFeatureDocument('f/1', { sourceId: 'asset-1', revision: 'r1' }, 'k-doc', signal);
    await client.listFeatureDecisions('f/1', { cursor: 'd' }, signal);
    await client.addFeatureDecision('f/1', { title: 'Flat', reason: 'Simple' }, 'k-decision', signal);
    await client.listOpportunities('p/1', { stage: 'in_delivery', horizon: 'now', featureId: 'f1', includeArchived: true, limit: 4 }, signal);
    await client.getOpportunity('o/1', signal);
    await client.createOpportunity('p/1', { problem: 'Export' }, 'k-opp', signal);
    await client.updateOpportunity('o/1', { expectedVersion: 1, priority: 'high' }, signal);
    await client.listOpportunityEvidence('o/1', { limit: 3 }, signal);
    await client.addOpportunityEvidence('o/1', { sourceKind: 'manual', summary: 'Call' }, 'k-evidence', signal);
    await client.listReleases('p/1', { status: 'planned', limit: 5 }, signal);
    await client.getRelease('r/1', signal);
    await client.createRelease('p/1', { name: '1.0', ownerId: 'u1', itemIds: [] }, 'k-release', signal);
    await client.updateRelease('r/1', { expectedVersion: 1, notes: 'New' }, signal);
    await client.reviewRelease('r/1', { expectedVersion: 1 }, 'k-review', signal);
    await client.confirmRelease('r/1', { expectedVersion: 1, reviewToken: 'tok' }, 'k-confirm', signal);
    await client.listGoals({ limit: 5 }, signal);
    await client.getGoal('g/1', signal);
    await client.createGoal({ title: 'Speed', periodLabel: 'Q4', startsOn: '2026-10-01', endsOn: '2026-12-31', keyResults: [] }, 'k-goal', signal);
    await client.updateGoal('g/1', { expectedVersion: 1, status: 'active' }, signal);
    await client.listInitiatives({ cursor: 'i' }, signal);
    await client.getInitiative('i/1', signal);
    await client.createInitiative({ title: 'Growth' }, 'k-initiative', signal);
    await client.listMetrics({ featureId: 'f1', projectId: 'prj1', keyResultId: 'kr1', limit: 5 }, signal);
    await client.getMetric('m/1', signal);
    await client.createMetric({ name: 'Lead time', unit: 'days', direction: 'lower_is_better', baseline: 12, target: 6 }, 'k-metric', signal);
    await client.listObservations('m/1', { limit: 2 }, signal);
    await client.recordObservation('m/1', { value: 8, observedOn: '2026-12-10' }, 'k-observation', signal);
    await client.createFollowup('obs/1', { productId: 'p1', title: 'Fix lag' }, 'k-followup', signal);

    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      'GET /v1/products/p%2F1/areas?includeArchived=true&limit=10&cursor=a',
      'POST /v1/products/p%2F1/areas',
      'PATCH /v1/product-areas/a%2F1',
      'DELETE /v1/product-areas/a%2F1?expectedVersion=3',
      'POST /v1/product-areas/a%2F1/merge',
      'GET /v1/products/p%2F1/features?q=task&areaId=a1&stage=live&includeRetired=true&limit=5&cursor=f',
      'GET /v1/features/f%2F1',
      'POST /v1/products/p%2F1/features',
      'PATCH /v1/features/f%2F1',
      'GET /v1/features/f%2F1/documents?limit=2',
      'POST /v1/features/f%2F1/documents',
      'GET /v1/features/f%2F1/decisions?cursor=d',
      'POST /v1/features/f%2F1/decisions',
      'GET /v1/products/p%2F1/opportunities?stage=in_delivery&horizon=now&featureId=f1&includeArchived=true&limit=4',
      'GET /v1/opportunities/o%2F1',
      'POST /v1/products/p%2F1/opportunities',
      'PATCH /v1/opportunities/o%2F1',
      'GET /v1/opportunities/o%2F1/evidence?limit=3',
      'POST /v1/opportunities/o%2F1/evidence',
      'GET /v1/products/p%2F1/releases?status=planned&limit=5',
      'GET /v1/releases/r%2F1',
      'POST /v1/products/p%2F1/releases',
      'PATCH /v1/releases/r%2F1',
      'POST /v1/releases/r%2F1/review',
      'POST /v1/releases/r%2F1/confirm',
      'GET /v1/goals?limit=5',
      'GET /v1/goals/g%2F1',
      'POST /v1/goals',
      'PATCH /v1/goals/g%2F1',
      'GET /v1/initiatives?cursor=i',
      'GET /v1/initiatives/i%2F1',
      'POST /v1/initiatives',
      'GET /v1/metrics?featureId=f1&projectId=prj1&keyResultId=kr1&limit=5',
      'GET /v1/metrics/m%2F1',
      'POST /v1/metrics',
      'GET /v1/metrics/m%2F1/observations?limit=2',
      'POST /v1/metrics/m%2F1/observations',
      'POST /v1/observations/obs%2F1/follow-ups',
    ]);
    expect(requests[1]?.headers?.['Idempotency-Key']).toBe('k-area');
    expect(requests[0]?.signal).toBe(signal);
    for (const index of [4, 7, 10, 12, 15, 18, 21, 23, 24, 27, 31, 34, 36, 37]) {
      expect(requests[index]?.headers?.['Idempotency-Key']).toBeTruthy();
    }
  });
});
