export interface RequestOptions {
  signal?: AbortSignal;
}

export interface KeyedRequestOptions extends RequestOptions {
  idempotencyKey: string;
}

export interface PageQuery {
  limit?: number;
  cursor?: string | null;
}

export type RequestListQueue = 'inbox' | 'team' | 'approvals' | 'submitted';

export interface RequestListQuery extends PageQuery {
  queue?: RequestListQueue;
  serviceId?: string;
  projectId?: string;
  teamId?: string;
}

export type SignalArg = RequestOptions | AbortSignal | undefined;
export type KeyArg = KeyedRequestOptions | string;

export function toSignal(value: SignalArg | KeyArg): AbortSignal | undefined {
  if (!value || typeof value === 'string') return undefined;
  if (typeof value === 'object' && 'signal' in value) return value.signal;
  if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return value;
  if (typeof value === 'object' && 'aborted' in value) return value as AbortSignal;
  return undefined;
}

export function toKey(value: KeyArg): string {
  return typeof value === 'string' ? value : value.idempotencyKey;
}

export function enc(value: string): string {
  return encodeURIComponent(value);
}

export function pageQuery(query?: PageQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor !== undefined && query.cursor !== null) {
    params.set('cursor', query.cursor);
  }
  const raw = params.toString();
  return raw ? `?${raw}` : '';
}

export function requestQuery(query?: RequestListQuery): string {
  if (!query) return '';
  const params = new URLSearchParams();
  if (query.queue !== undefined) params.set('queue', query.queue);
  if (query.serviceId !== undefined) params.set('serviceId', query.serviceId);
  if (query.projectId !== undefined) params.set('projectId', query.projectId);
  if (query.teamId !== undefined) params.set('teamId', query.teamId);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor !== undefined && query.cursor !== null) {
    params.set('cursor', query.cursor);
  }
  const raw = params.toString();
  return raw ? `?${raw}` : '';
}
