import type { Transport } from '../http';
import type {
  CreateBlobResponse,
  FileDownloadResponse,
  FileVersionPage,
  FileVersionPin,
  FileVersionResult,
  FileVersionUploadRequest,
} from './fileVersionTypes';
import type { DownloadDisposition, DownloadVariant } from './workspaceFiles';

function versionsPath(assetId: string): string {
  return `/v1/workspace/assets/${encodeURIComponent(assetId)}/versions`;
}

function versionPath(assetId: string, versionId: string): string {
  return `${versionsPath(assetId)}/${encodeURIComponent(versionId)}`;
}

/** Starts the upload of a new version: reserves quota and answers with the presigned PUT target. */
export function initFileVersionUpload(
  t: Transport,
  assetId: string,
  body: FileVersionUploadRequest,
  signal?: AbortSignal
): Promise<CreateBlobResponse> {
  return t.request<CreateBlobResponse>({ method: 'POST', path: `${versionsPath(assetId)}/uploads`, body, signal });
}

/** Makes one ready blob the file's new current version. The same blob sent again answers its version. */
export function createFileVersion(
  t: Transport,
  assetId: string,
  blobId: string,
  signal?: AbortSignal
): Promise<FileVersionResult> {
  return t.request<FileVersionResult>({ method: 'POST', path: versionsPath(assetId), body: { blobId }, signal });
}

/** Newest first. */
export function listFileVersions(
  t: Transport,
  assetId: string,
  query: { cursor?: string | null; limit?: number } = {},
  signal?: AbortSignal
): Promise<FileVersionPage> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const text = params.toString();
  const path = text ? `${versionsPath(assetId)}?${text}` : versionsPath(assetId);
  return t.request<FileVersionPage>({ method: 'GET', path, signal });
}

/** 409 when the file is no longer at `expectedCurrentVersionId`, or the version is the current one. */
export function restoreFileVersion(
  t: Transport,
  assetId: string,
  versionId: string,
  expectedCurrentVersionId: string
): Promise<FileVersionResult> {
  return t.request<FileVersionResult>({
    method: 'POST',
    path: `${versionPath(assetId, versionId)}/restore`,
    body: { expectedCurrentVersionId },
  });
}

/** "Keep forever". 409 when the file already holds as many pinned versions as it may. */
export function setFileVersionPin(
  t: Transport,
  assetId: string,
  versionId: string,
  isPinned: boolean
): Promise<FileVersionPin> {
  return t.request<FileVersionPin>({ method: 'PATCH', path: versionPath(assetId, versionId), body: { isPinned } });
}

export function getFileVersionDownload(
  t: Transport,
  assetId: string,
  versionId: string,
  options: { variant?: DownloadVariant; disposition?: DownloadDisposition } = {},
  signal?: AbortSignal
): Promise<FileDownloadResponse> {
  const params = new URLSearchParams();
  if (options.variant) params.set('variant', options.variant);
  if (options.disposition) params.set('disposition', options.disposition);
  const query = params.toString();
  return t.request<FileDownloadResponse>({
    method: 'GET',
    path: `${versionPath(assetId, versionId)}/download${query ? `?${query}` : ''}`,
    signal,
  });
}
