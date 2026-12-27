import type { FetchLike, Transport } from '../http';
import { completeBlob, createAbortError, hashUploadFile, putUploadedBytes, type UploadSource } from './blobs';
import { initWorkspaceUpload } from './workspaceFiles';

export type OfficeImportFormat = 'xlsx' | 'csv' | 'pptx' | 'docx';

// The import routes are not in openapi.json yet: the types below follow their contract until the
// routes are generated into schema.gen.ts.
export type OfficeImportStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface OfficeImportDropped {
  feature: string;
  count: number;
}

export interface OfficeImportError {
  code: string;
  message: string;
  requestId: string;
}

export interface OfficeImportJob {
  id: string;
  format: OfficeImportFormat;
  status: OfficeImportStatus;
  title: string;
  spaceId: string | null;
  resultAssetId: string | null;
  dropped: OfficeImportDropped[];
  error: OfficeImportError | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface StartOfficeImportRequest {
  blobId: string;
  format: OfficeImportFormat;
  /** Left out, the server takes the file name without its ending. */
  title?: string;
  /** `null` is My Drive. */
  spaceId: string | null;
}

/** By format, not from the picked file: a browser may leave an Office file's type empty. */
const CONTENT_TYPES: Record<OfficeImportFormat, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const jobPath = (id: string) => `/v1/office/imports/${encodeURIComponent(id)}`;

/** Starts an import. The same body sent again by the same person answers with the same job. */
export function startOfficeImport(
  t: Transport,
  body: StartOfficeImportRequest,
  signal?: AbortSignal
): Promise<OfficeImportJob> {
  return t.request<OfficeImportJob>({ method: 'POST', path: '/v1/office/imports', body, signal });
}

export function getOfficeImport(t: Transport, id: string, signal?: AbortSignal): Promise<OfficeImportJob> {
  return t.request<OfficeImportJob>({ method: 'GET', path: jobPath(id), signal });
}

/** A finished job answers `409`. */
export function cancelOfficeImport(t: Transport, id: string, signal?: AbortSignal): Promise<OfficeImportJob> {
  return t.request<OfficeImportJob>({ method: 'POST', path: `${jobPath(id)}/cancel`, signal });
}

/**
 * Uploads an import's source as a Workspace upload and leaves it unattached: it is never a file in
 * Drive, and the server deletes it when the import ends. Answers with the ready blob's id.
 */
export async function uploadOfficeImportSource(
  t: Transport,
  external: FetchLike,
  file: UploadSource,
  options: {
    format: OfficeImportFormat;
    spaceId: string | null;
    signal?: AbortSignal;
    /** Called once the blob exists, so a caller that gives up can delete it. */
    onCreated?: (blobId: string) => void;
  }
): Promise<string> {
  const { format, spaceId, signal, onCreated } = options;
  const { bytes, sha256 } = await hashUploadFile(file, signal);
  const created = await initWorkspaceUpload(
    t,
    { filename: file.name, contentType: CONTENT_TYPES[format], sizeBytes: file.size, sha256, spaceId },
    signal
  );
  onCreated?.(created.blob.id);
  if (signal?.aborted) throw createAbortError();
  await putUploadedBytes(external, created.upload, bytes, signal);
  await completeBlob(t, created.blob.id, signal);
  return created.blob.id;
}
