import type { Transport } from '../http';
import type { components } from '../schema.gen';

export type DocumentVersion = components['schemas']['DocumentVersion'];
export type DocumentVersionPage = components['schemas']['DocumentVersionList'];
export type RestoredDocumentVersion = components['schemas']['RestoredDocumentVersion'];

function versionsPath(assetId: string): string {
  return `/v1/crdt/${encodeURIComponent(assetId)}/versions`;
}

function versionPath(assetId: string, versionId: string): string {
  return `${versionsPath(assetId)}/${encodeURIComponent(versionId)}`;
}

/** Newest first, with the generation a restore must name. */
export function listDocumentVersions(
  t: Transport,
  assetId: string,
  query: { cursor?: string | null; limit?: number } = {},
  signal?: AbortSignal,
): Promise<DocumentVersionPage> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const text = params.toString();
  const path = text ? `${versionsPath(assetId)}?${text}` : versionsPath(assetId);
  return t.request<DocumentVersionPage>({ method: 'GET', path, signal });
}

/** Keeps the live document as a version with this name. */
export function nameLiveVersion(t: Transport, assetId: string, name: string): Promise<DocumentVersion> {
  return t.request<DocumentVersion>({ method: 'POST', path: versionsPath(assetId), body: { name } });
}

export function renameVersion(t: Transport, assetId: string, versionId: string, name: string): Promise<DocumentVersion> {
  return t.request<DocumentVersion>({ method: 'PATCH', path: versionPath(assetId, versionId), body: { name } });
}

/** 409 when the document is no longer at `expectedGeneration`. */
export function restoreVersion(
  t: Transport,
  assetId: string,
  versionId: string,
  expectedGeneration: number,
): Promise<RestoredDocumentVersion> {
  return t.request<RestoredDocumentVersion>({
    method: 'POST',
    path: `${versionPath(assetId, versionId)}/restore`,
    body: { expectedGeneration },
  });
}

/** The content of one version as one Yjs v1 update. */
export function readVersionState(
  t: Transport,
  assetId: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  return t.request<Uint8Array>({
    method: 'GET',
    path: `${versionPath(assetId, versionId)}/state`,
    responseType: 'bytes',
    signal,
  });
}
