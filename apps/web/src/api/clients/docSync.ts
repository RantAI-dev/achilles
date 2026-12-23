// The HTTP calls of a document socket (docs/realtime.md, "Document socket").
import type { DocState } from '../../lib/docSync/types';
import { ApiError } from '../errors';
import type { Transport } from '../http';

const GENERATION_HEADER = 'Achilles-Crdt-Generation';

function parseGeneration(header: string | null): number {
  if (header === null || !/^\d+$/.test(header.trim())) {
    throw new ApiError({
      status: 0,
      code: 'invalid_request',
      message: 'The document state response is missing a valid generation.',
    });
  }
  const value = Number.parseInt(header.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ApiError({
      status: 0,
      code: 'invalid_request',
      message: 'The document state response is missing a valid generation.',
    });
  }
  return value;
}

export async function readDocumentState(t: Transport, assetId: string, signal: AbortSignal): Promise<DocState> {
  const { bytes, headers } = await t.request<{ bytes: Uint8Array; headers: Headers }>({
    method: 'GET',
    path: `/v1/crdt/${encodeURIComponent(assetId)}/state`,
    responseType: 'bytesWithHeaders',
    keepPageOnUnauthorized: true,
    signal,
  });
  return { generation: parseGeneration(headers.get(GENERATION_HEADER)), update: bytes };
}

export async function issueDocumentTicket(t: Transport, assetId: string, signal: AbortSignal): Promise<string> {
  const answer = await t.request<{ ticket: string; expiresAt: string }>({
    method: 'POST',
    path: `/v1/crdt/${encodeURIComponent(assetId)}/ws-ticket`,
    keepPageOnUnauthorized: true,
    signal,
  });
  return answer.ticket;
}
