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

describe('work delivery approval client', () => {
  test('uses transport for list and keyed create with encoded item ids', async () => {
    const { calls, transport } = recordingTransport();
    const client = createWorkDeliveryClient(transport);
    const signal = new AbortController().signal;

    await client.listWorkApprovalRequests('item/1', { limit: 10, cursor: 'c 2' }, signal);
    await client.createWorkApprovalRequest(
      'item/1',
      { expectedVersion: 3, approverId: 'u-1', stepName: 'Approval' },
      { idempotencyKey: 'approval-key', signal },
    );
    await client.createWorkApprovalRequest(
      'item/1',
      { expectedVersion: 4, approverId: 'u-2' },
      'approval-key-2',
    );

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      'GET /v1/work-items/item%2F1/approval-requests?limit=10&cursor=c+2',
      'POST /v1/work-items/item%2F1/approval-requests',
      'POST /v1/work-items/item%2F1/approval-requests',
    ]);
    expect(calls[0]?.signal).toBe(signal);
    expect(calls[1]?.headers).toEqual({ 'Idempotency-Key': 'approval-key' });
    expect(calls[1]?.body).toEqual({
      expectedVersion: 3,
      approverId: 'u-1',
      stepName: 'Approval',
    });
    expect(calls[1]?.signal).toBe(signal);
    expect(calls[2]?.headers).toEqual({ 'Idempotency-Key': 'approval-key-2' });
  });
});
