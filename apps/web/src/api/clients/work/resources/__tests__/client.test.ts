import { describe, expect, test } from 'bun:test';
import type { Transport, TransportRequest } from '../../../../http';
import {
  createWorkResourcesClient,
  type AttachResourceLink,
  type CaptureInput,
  type NewContextDocument,
} from '../index';

function recordingTransport() {
  const requests: TransportRequest[] = [];
  const transport: Transport = {
    async request<T>(req: TransportRequest): Promise<T> {
      requests.push(req);
      return {} as T;
    },
  };
  return { requests, transport };
}

describe('work resources client', () => {
  test('sends links, captures, documents and projections with paths, headers and signals', async () => {
    const { requests, transport } = recordingTransport();
    const client = createWorkResourcesClient(transport);
    const controller = new AbortController();
    const signal = controller.signal;
    const source = {
      sourceModule: 'workspace',
      resourceType: 'document',
      resourceId: 'asset-1',
      partType: null,
      partId: null,
      revisionId: null,
    };
    const attach: AttachResourceLink = { expectedVersion: 2, source };
    const capture: CaptureInput = {
      captureId: 'cap-1',
      source: { ...source, sourceModule: 'meetings', resourceType: 'meeting' },
      targetKind: 'work_item',
      draft: { title: 'T', typeKey: 'task' },
    };
    const doc: NewContextDocument = { assetId: 'asset-1', expectedVersion: 1 };

    await client.listItemResourceLinks('item/1', { limit: 5, cursor: 'c' }, signal);
    await client.attachItemResourceLink('item/1', attach, 'attach-key', signal);
    await client.attachItemResourceLink('item/1', attach, { idempotencyKey: 'attach-2' });
    await client.unlinkItemResourceLink('item/1', 'link/1', 3, signal);
    await client.reverseResourceLinks(
      {
        sourceModule: 'workspace',
        resourceType: 'document',
        resourceId: 'r 1',
        partType: 'block',
        partId: 'p/1',
        limit: 2,
        cursor: 'c',
      },
      signal,
    );
    await client.createCapture(capture, 'capture-key', signal);
    await client.createCapture(capture, { signal });
    await client.listDocuments('product', 'p/1', { limit: 6 }, signal);
    await client.linkDocument('product', 'p/1', doc, 'doc-key', signal);
    await client.patchDocument('product', 'p/1', 'link/1', { pinned: true }, signal);
    await client.deleteDocument('product', 'p/1', 'link/1', signal);
    await client.listWorkItemsSource(
      {
        focusKind: 'project',
        focusId: 'p1',
        fields: 'id,title',
        groupBy: 'team',
        query: 'launch plan',
        limit: 4,
        cursor: 'x',
      },
      signal,
    );
    await client.listCalendarMarkers(
      {
        fromOn: '2026-12-11',
        toOn: '2026-12-15',
        focusKind: 'project',
        focusId: 'p1',
        limit: 7,
        cursor: 'm',
      },
      signal,
    );
    await client.listWorkItemsSource();

    expect(requests).toHaveLength(14);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      path: '/v1/work-items/item%2F1/resource-links?limit=5&cursor=c',
      signal,
    });
    expect(requests[1]).toMatchObject({
      method: 'POST',
      path: '/v1/work-items/item%2F1/resource-links',
      body: attach,
      headers: { 'Idempotency-Key': 'attach-key' },
      signal,
    });
    expect(requests[2]!.headers).toEqual({ 'Idempotency-Key': 'attach-2' });
    expect(requests[3]).toMatchObject({
      method: 'DELETE',
      path: '/v1/work-items/item%2F1/resource-links/link%2F1?expectedVersion=3',
      signal,
    });
    expect(requests[4]).toMatchObject({
      method: 'GET',
      path: '/v1/work-resource-links?sourceModule=workspace&resourceType=document&resourceId=r+1&partType=block&partId=p%2F1&limit=2&cursor=c',
      signal,
    });
    expect(requests[5]).toMatchObject({
      method: 'POST',
      path: '/v1/work-captures',
      body: capture,
      headers: { 'Idempotency-Key': 'capture-key' },
      signal,
    });
    expect(requests[6]!.headers?.['Idempotency-Key']).toBeTruthy();
    expect(requests[6]!.signal).toBe(signal);
    expect(requests[7]).toMatchObject({
      method: 'GET',
      path: '/v1/work-contexts/product/p%2F1/documents?limit=6',
      signal,
    });
    expect(requests[8]).toMatchObject({
      method: 'POST',
      path: '/v1/work-contexts/product/p%2F1/documents',
      body: doc,
      headers: { 'Idempotency-Key': 'doc-key' },
      signal,
    });
    expect(requests[9]).toMatchObject({
      method: 'PATCH',
      path: '/v1/work-contexts/product/p%2F1/documents/link%2F1',
      body: { pinned: true },
      signal,
    });
    expect(requests[10]).toMatchObject({
      method: 'DELETE',
      path: '/v1/work-contexts/product/p%2F1/documents/link%2F1',
      signal,
    });
    expect(requests[11]).toMatchObject({
      method: 'GET',
      path: '/v1/base/sources/work/items?focusKind=project&focusId=p1&fields=id%2Ctitle&groupBy=team&query=launch+plan&limit=4&cursor=x',
      signal,
    });
    expect(requests[12]).toMatchObject({
      method: 'GET',
      path: '/v1/work-calendar-markers?fromOn=2026-12-11&toOn=2026-12-15&focusKind=project&focusId=p1&limit=7&cursor=m',
      signal,
    });
    expect(requests[13]).toMatchObject({
      method: 'GET',
      path: '/v1/base/sources/work/items',
    });
    expect(requests[13]!.headers).toBeUndefined();
    expect(requests[13]!.signal).toBeUndefined();
  });

  test('exports work-prefixed aliases for every operation', async () => {
    const { requests, transport } = recordingTransport();
    const client = createWorkResourcesClient(transport);
    await client.listWorkItemResourceLinks('i1');
    await client.attachWorkItemResourceLink(
      'i1',
      { expectedVersion: 1, source: { sourceModule: 'workspace', resourceType: 'document', resourceId: crypto.randomUUID() } },
    );
    expect(requests[1]!.headers?.['Idempotency-Key']).toBeTruthy();
    await client.unlinkWorkItemResourceLink('i1', 'l1', 2);
    await client.reverseWorkResourceLinks({
      sourceModule: 'workspace',
      resourceType: 'document',
      resourceId: 'a',
    });
    await client.createWorkCapture({
      captureId: 'c',
      source: { sourceModule: 'workspace', resourceType: 'document', resourceId: 'a' },
      targetKind: 'work_item',
      draft: { title: 'T', typeKey: 'task' },
    });
    await client.listWorkContextDocuments('product', 'p1');
    await client.linkWorkContextDocument('product', 'p1', { assetId: 'a', expectedVersion: 1 });
    await client.patchWorkContextDocument('product', 'p1', 'd1', { pinned: true });
    await client.unlinkWorkContextDocument('product', 'p1', 'd1');
    await client.listBaseWorkItems();
    await client.listWorkCalendarMarkers({ fromOn: '2026-12-11', toOn: '2026-12-11' });
    expect(requests).toHaveLength(11);
    expect(requests.map((req) => `${req.method} ${req.path.split('?')[0]}`)).toEqual([
      'GET /v1/work-items/i1/resource-links',
      'POST /v1/work-items/i1/resource-links',
      'DELETE /v1/work-items/i1/resource-links/l1',
      'GET /v1/work-resource-links',
      'POST /v1/work-captures',
      'GET /v1/work-contexts/product/p1/documents',
      'POST /v1/work-contexts/product/p1/documents',
      'PATCH /v1/work-contexts/product/p1/documents/d1',
      'DELETE /v1/work-contexts/product/p1/documents/d1',
      'GET /v1/base/sources/work/items',
      'GET /v1/work-calendar-markers',
    ]);
  });

  test('serializes includeParts on reverseResourceLinks only when requested', async () => {
    const { requests, transport } = recordingTransport();
    const client = createWorkResourcesClient(transport);
    await client.reverseResourceLinks({
      sourceModule: 'chat',
      resourceType: 'channel',
      resourceId: 'room-1',
      includeParts: true,
      limit: 100,
    });
    expect(requests[0]?.path).toBe(
      '/v1/work-resource-links?sourceModule=chat&resourceType=channel&resourceId=room-1&includeParts=true&limit=100',
    );
  });
});
