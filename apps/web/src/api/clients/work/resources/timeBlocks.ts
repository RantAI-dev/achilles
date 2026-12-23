import type { Transport, TransportRequest } from '../../../http';
import { randomUuid } from '../../../../lib/randomUuid';

/** Request body for `POST /v1/work-items/{itemId}/time-blocks` (C06 Schedule time). */
export interface NewTimeBlock {
  expectedVersion: number;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  title: string;
}

/** One owner-only time block projected from the authoritative Calendar event. */
export interface TimeBlockView {
  id: string;
  itemId: string;
  eventId: string;
  status: 'active' | 'cancelled' | string;
  title: string;
  startsAt: string;
  endsAt: string;
  timeZone: string;
  cancelledAt: string | null;
  version: number;
  sourceEventVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface TimeBlockPage {
  data: TimeBlockView[];
  nextCursor: string | null;
}

export interface TimeBlockListOptions {
  limit?: number;
  cursor?: string | null;
  signal?: AbortSignal;
}

export interface TimeBlockCreateOptions {
  idempotencyKey?: string;
  signal?: AbortSignal;
}

const enc = encodeURIComponent;

function listPath(itemId: string, options?: TimeBlockListOptions): string {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.append('limit', String(options.limit));
  if (options?.cursor !== undefined && options.cursor !== null) {
    params.append('cursor', options.cursor);
  }
  const query = params.toString();
  return `/v1/work-items/${enc(itemId)}/time-blocks${query === '' ? '' : `?${query}`}`;
}

/** Typed client for Schedule time blocks under one work item. */
export function createWorkTimeBlocksClient(transport: Transport) {
  return {
    listTimeBlocks(itemId: string, options?: TimeBlockListOptions): Promise<TimeBlockPage> {
      return transport.request<TimeBlockPage>({
        method: 'GET',
        path: listPath(itemId, options),
        signal: options?.signal,
      });
    },

    createTimeBlock(
      itemId: string,
      body: NewTimeBlock,
      options?: TimeBlockCreateOptions,
    ): Promise<TimeBlockView> {
      const request: TransportRequest = {
        method: 'POST',
        path: `/v1/work-items/${enc(itemId)}/time-blocks`,
        headers: { 'Idempotency-Key': options?.idempotencyKey ?? randomUuid() },
        body,
        signal: options?.signal,
      };
      return transport.request<TimeBlockView>(request);
    },
  };
}

export type WorkTimeBlocksClient = ReturnType<typeof createWorkTimeBlocksClient>;
