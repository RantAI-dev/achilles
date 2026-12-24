import { ApiError } from '../errors';
import type { FetchLike, Transport } from '../http';
import { createMediaObjectUrl, holdObjectUrl } from '../queries/objectUrls';
import type { components } from '../schema.gen';
import { isDemoBlobUrl, triggerTypedFileDownload } from './fileDownload';

export type ActiveRecordingResponse = components['schemas']['ActiveRecordingResponse'];
export type DownloadRecordingResponse = components['schemas']['DownloadRecordingResponse'];
export type MeetingRecordingPageResponse = components['schemas']['MeetingRecordingPageResponse'];
export type MeetingRecordingResponse = components['schemas']['MeetingRecordingResponse'];
export type PutRecordingConsentRequest = components['schemas']['PutRecordingConsentRequest'];
export type RecordingConsentDecision = components['schemas']['RecordingConsentDecision'];
export type RecordingConsentResponse = components['schemas']['RecordingConsentResponse'];
export type RecordingEndReason = components['schemas']['RecordingEndReason'];
export type RecordingStatus = components['schemas']['RecordingStatus'];
export type RecordingDisposition = 'inline' | 'attachment';
export type WithActiveRecording<T> = T & { activeRecording?: ActiveRecordingResponse | null };

export function getActiveRecording(
  m: { activeRecording?: ActiveRecordingResponse | null } | null | undefined
): ActiveRecordingResponse | null {
  return m?.activeRecording ?? null;
}

function recordingsBase(meetingId: string): string {
  return `/v1/meetings/${encodeURIComponent(meetingId)}/recordings`;
}

function recordingPath(meetingId: string, recordingId: string): string {
  return `${recordingsBase(meetingId)}/${encodeURIComponent(recordingId)}`;
}

/**
 * Whether a `processing` recording is still being prepared. Only such a one can be deleted, has an
 * expected time, or takes longer than usual.
 */
export function isPreparingRecording(recording: MeetingRecordingResponse): boolean {
  return (
    recording.status === 'processing' &&
    Boolean(recording.isDeletable || recording.isDelayed || recording.expectedReadyAt)
  );
}

/** `connectionId` is the host's own media connection; with it the server stores that the host stays. */
export function startRecording(
  t: Transport,
  meetingId: string,
  connectionId?: string
): Promise<MeetingRecordingResponse> {
  return t.request<MeetingRecordingResponse>({
    method: 'POST',
    path: recordingsBase(meetingId),
    body: connectionId ? { connectionId } : {},
  });
}

export function putRecordingConsent(
  t: Transport,
  meetingId: string,
  recordingId: string,
  body: PutRecordingConsentRequest,
  signal?: AbortSignal
): Promise<RecordingConsentResponse> {
  return t.request<RecordingConsentResponse>({
    method: 'PUT',
    path: `${recordingPath(meetingId, recordingId)}/consent`,
    body,
    signal,
  });
}

export function stopRecording(
  t: Transport,
  meetingId: string,
  recordingId: string
): Promise<MeetingRecordingResponse> {
  return t.request<MeetingRecordingResponse>({
    method: 'POST',
    path: `${recordingPath(meetingId, recordingId)}/stop`,
    body: {},
  });
}

export function listRecordings(
  t: Transport,
  meetingId: string,
  params?: { limit?: number; cursor?: string },
  signal?: AbortSignal
): Promise<MeetingRecordingPageResponse> {
  const search = new URLSearchParams();
  if (params?.limit !== undefined) search.set('limit', String(params.limit));
  if (params?.cursor !== undefined) search.set('cursor', params.cursor);
  const query = search.toString();
  return t.request<MeetingRecordingPageResponse>({
    method: 'GET',
    path: `${recordingsBase(meetingId)}${query ? `?${query}` : ''}`,
    signal,
  });
}

export function getRecordingDownload(
  t: Transport,
  meetingId: string,
  recordingId: string,
  disposition: RecordingDisposition = 'inline',
  signal?: AbortSignal
): Promise<DownloadRecordingResponse> {
  const query = new URLSearchParams({ disposition }).toString();
  return t.request<DownloadRecordingResponse>({
    method: 'GET',
    path: `${recordingPath(meetingId, recordingId)}/download?${query}`,
    signal,
  });
}

export function deleteRecording(t: Transport, meetingId: string, recordingId: string): Promise<void> {
  return t.request<void>({
    method: 'DELETE',
    path: recordingPath(meetingId, recordingId),
  });
}

export function isDemoDownloadUrl(url: string): boolean {
  return isDemoBlobUrl(url);
}

/**
 * Resolves a presigned recording URL into a playable `<video>` source. Real S3 URLs stream
 * directly by URL (never buffered into JS memory); demo URLs are fetched via `externalFetch` into
 * a held `blob:` URL.
 */
export async function resolveRecordingPlaybackSrc(
  externalFetch: FetchLike,
  url: string,
  signal?: AbortSignal,
  contentType = 'video/mp4'
): Promise<{ src: string; revoke: () => void }> {
  if (!isDemoDownloadUrl(url)) {
    return { src: url, revoke: () => {} };
  }
  const res = await externalFetch(url, { method: 'GET', signal });
  if (!res.ok) {
    throw new ApiError({
      status: 502,
      code: 'upstream_failed',
      message: 'Storage refused the download.',
    });
  }
  const blob = await res.blob();
  const src = createMediaObjectUrl(blob, contentType);
  const revoke = holdObjectUrl(src);
  return { src, revoke };
}

/** Triggers a browser file download for a real presigned URL or a demo `blobs.demo.invalid` URL. */
export async function triggerRecordingDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string,
  contentType = 'video/mp4'
): Promise<void> {
  return triggerTypedFileDownload(externalFetch, url, filename, contentType);
}
