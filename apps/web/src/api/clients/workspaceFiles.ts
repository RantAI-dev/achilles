import type { Transport } from '../http';
import type { components } from '../schema.gen';

export type WorkspaceUploadRequest = components['schemas']['WorkspaceUploadRequest'];
export type AttachFileRequest = components['schemas']['AttachFileRequest'];
export type FileDownloadResponse = components['schemas']['FileDownloadResponse'];
export type AssetResponse = components['schemas']['AssetResponse'];
export type CreateBlobResponse = components['schemas']['CreateBlobResponse'];
export type RegisterImageRequest = components['schemas']['RegisterImageRequest'];
export type AssetImageResponse = components['schemas']['AssetImageResponse'];
export type DownloadVariant = 'file' | 'thumbnail';
export type DownloadDisposition = 'attachment' | 'inline';
export type ShareLinkDownloadRequest = components['schemas']['ShareLinkDownloadRequest'];

/** Starts a Workspace upload: reserves quota and answers with the presigned PUT target. */
export function initWorkspaceUpload(
  t: Transport,
  body: WorkspaceUploadRequest,
  signal?: AbortSignal
): Promise<CreateBlobResponse> {
  return t.request<CreateBlobResponse>({ method: 'POST', path: '/v1/workspace/uploads', body, signal });
}

/** Attaches one ready blob as version 1 of a new Drive file and answers with the asset. */
export function attachWorkspaceFile(
  t: Transport,
  body: AttachFileRequest,
  signal?: AbortSignal
): Promise<AssetResponse> {
  return t.request<AssetResponse>({ method: 'POST', path: '/v1/workspace/files', body, signal });
}

/**
 * Sets a browser thumbnail on a Drive file: the image bytes travel raw, not JSON. `versionId` is the
 * version the picture was drawn from; the server refuses it once that version is not the current one.
 */
export function setAssetThumbnail(
  t: Transport,
  assetId: string,
  versionId: string,
  thumbnail: Blob,
  signal?: AbortSignal
): Promise<AssetResponse> {
  return t.request<AssetResponse>({
    method: 'PUT',
    path: `/v1/workspace/assets/${encodeURIComponent(assetId)}/thumbnail?versionId=${encodeURIComponent(versionId)}`,
    rawBody: { body: thumbnail, contentType: thumbnail.type || 'image/webp' },
    signal,
  });
}

/** Asks for a Drive file's presigned download URL: JSON metadata, never the bytes or a redirect. */
export function getAssetDownload(
  t: Transport,
  assetId: string,
  options: { variant?: DownloadVariant; disposition?: DownloadDisposition } = {},
  signal?: AbortSignal
): Promise<FileDownloadResponse> {
  const params = new URLSearchParams();
  if (options.variant) params.set('variant', options.variant);
  if (options.disposition) params.set('disposition', options.disposition);
  const query = params.toString();
  return t.request<FileDownloadResponse>({
    method: 'GET',
    path: `/v1/workspace/assets/${encodeURIComponent(assetId)}/download${query ? `?${query}` : ''}`,
    signal,
  });
}

/** Lets a Doc or Slide hold one image, so that the server hands out its bytes to who may view it. */
export function registerAssetImage(
  t: Transport,
  assetId: string,
  body: RegisterImageRequest,
  signal?: AbortSignal
): Promise<AssetImageResponse> {
  return t.request<AssetImageResponse>({
    method: 'POST',
    path: `/v1/workspace/assets/${encodeURIComponent(assetId)}/images`,
    body,
    signal,
  });
}

/** Asks for the presigned inline URL of one image a Doc or Slide holds. */
export function getAssetImageDownload(
  t: Transport,
  assetId: string,
  blobId: string,
  signal?: AbortSignal
): Promise<FileDownloadResponse> {
  const asset = `/v1/workspace/assets/${encodeURIComponent(assetId)}`;
  return t.request<FileDownloadResponse>({
    method: 'GET',
    path: `${asset}/images/${encodeURIComponent(blobId)}/download`,
    signal,
  });
}

/**
 * Asks for a Drive file's presigned URL through a share link: exactly one of `token` (first
 * open) or `linkId` (after an earlier open), plus the variant and disposition.
 */
export function getShareLinkDownload(
  t: Transport,
  body: ShareLinkDownloadRequest,
  signal?: AbortSignal
): Promise<FileDownloadResponse> {
  return t.request<FileDownloadResponse>({
    method: 'POST',
    path: '/v1/workspace/share-links/download',
    body,
    signal,
  });
}
