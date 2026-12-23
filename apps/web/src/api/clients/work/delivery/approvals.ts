import type { Transport } from '../../../http';

export type ApprovalLinkStatus =
  | 'pending'
  | 'approved'
  | 'changes_requested'
  | 'declined';

export interface WorkItemApprovalLink {
  id: string;
  itemId: string;
  requestId: string;
  requestNumber: string;
  requestVersion: number;
  stepId: string;
  stepName: string;
  approverId: string | null;
  revision: number;
  status: ApprovalLinkStatus;
  decidedBy: string | null;
  decidedAt: string | null;
  reason: string | null;
  version: number;
  itemVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateItemApprovalRequest {
  expectedVersion: number;
  approverId: string;
  title?: string;
  description?: string;
  stepName?: string;
}

export interface PageWorkItemApprovalLink {
  data: WorkItemApprovalLink[];
  nextCursor: string | null;
}

export interface ApprovalPageQuery {
  limit?: number;
  cursor?: string | null;
}

export interface ApprovalRequestOptions {
  signal?: AbortSignal;
}

export interface KeyedApprovalRequestOptions extends ApprovalRequestOptions {
  idempotencyKey: string;
}

type SignalArg = ApprovalRequestOptions | AbortSignal | undefined;
type KeyArg = KeyedApprovalRequestOptions | string;

function toSignal(value: SignalArg | KeyArg): AbortSignal | undefined {
  if (!value || typeof value === 'string') return undefined;
  if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return value;
  return 'signal' in value ? value.signal : undefined;
}

function toKey(value: KeyArg): string {
  return typeof value === 'string' ? value : value.idempotencyKey;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function queryString(query?: ApprovalPageQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor !== undefined && query.cursor !== null) {
    params.set('cursor', query.cursor);
  }
  const raw = params.toString();
  return raw ? `?${raw}` : '';
}

export function createWorkApprovalClient(t: Transport) {
  return {
    listWorkApprovalRequests(
      itemId: string,
      query?: ApprovalPageQuery,
      options?: SignalArg
    ): Promise<PageWorkItemApprovalLink> {
      return t.request<PageWorkItemApprovalLink>({
        method: 'GET',
        path: `/v1/work-items/${enc(itemId)}/approval-requests${queryString(query)}`,
        signal: toSignal(options),
      });
    },

    createWorkApprovalRequest(
      itemId: string,
      body: CreateItemApprovalRequest,
      options: KeyArg
    ): Promise<WorkItemApprovalLink> {
      return t.request<WorkItemApprovalLink>({
        method: 'POST',
        path: `/v1/work-items/${enc(itemId)}/approval-requests`,
        headers: { 'Idempotency-Key': toKey(options) },
        signal: toSignal(options),
        body,
      });
    },
  };
}
