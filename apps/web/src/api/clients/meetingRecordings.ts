import { ApiError } from '../errors';
import type { FetchLike, Transport } from '../http';
import { createMediaObjectUrl, holdObjectUrl } from '../queries/objectUrls';
import type { components } from '../schema.gen';

export type ActiveRecordingResponse = components['schemas']['ActiveRecordingResponse'];
export type DownloadRecordingResponse = components['schemas']['DownloadRecordingResponse'];
export type MeetingRecordingPageResponse = components['schemas']['MeetingRecordingPageResponse'];
export type MeetingRecordingResponse = components['schemas']['MeetingRecordingResponse'];
export type RecordingEndReason = components['schemas']['RecordingEndReason'];
export type RecordingStatus = components['schemas']['RecordingStatus'];
export type RecordingDisposition = 'inline' | 'attachment';
export type WithActiveRecording<T> = T & { activeRecording?: ActiveRecordingResponse | null };

export function getActiveRecording(
  m: { activeRecording?: ActiveRecordingResponse | null } | null | undefined
): ActiveRecordingResponse | null {
  return m?.activeRecording ?? null;
}

const DEMO_BLOB_PREFIX = 'https://blobs.demo.invalid/';

function recordingsBase(meetingId: string): string {
  return `/v1/meetings/${encodeURIComponent(meetingId)}/recordings`;
}

function recordingPath(meetingId: string, recordingId: string): string {
  return `${recordingsBase(meetingId)}/${encodeURIComponent(recordingId)}`;
}

export function startRecording(t: Transport, meetingId: string): Promise<MeetingRecordingResponse> {
  return t.request<MeetingRecordingResponse>({
    method: 'POST',
    path: recordingsBase(meetingId),
    body: {},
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
  return url.startsWith(DEMO_BLOB_PREFIX);
}

/**
 * Resolves a presigned recording URL into a playable `<video>` source. Real S3 URLs stream
 * directly by URL (never buffered into JS memory); demo URLs are fetched via `externalFetch` into
 * a held `blob:` URL.
 */
export async function resolveRecordingPlaybackSrc(
  externalFetch: FetchLike,
  url: string,
  signal?: AbortSignal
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
  const src = createMediaObjectUrl(blob, 'video/mp4');
  const revoke = holdObjectUrl(src);
  return { src, revoke };
}

/** Triggers a browser file download for a real presigned URL or a demo `blobs.demo.invalid` URL. */
export async function triggerRecordingDownload(
  externalFetch: FetchLike,
  url: string,
  filename: string
): Promise<void> {
  const anchor = document.createElement('a');
  anchor.download = filename;
  anchor.rel = 'noopener noreferrer';
  if (isDemoDownloadUrl(url)) {
    const res = await externalFetch(url, { method: 'GET' });
    if (!res.ok) {
      throw new ApiError({
        status: 502,
        code: 'upstream_failed',
        message: 'Storage refused the download.',
      });
    }
    const blob = await res.blob();
    const objectUrl = createMediaObjectUrl(blob, 'video/mp4');
    anchor.href = objectUrl;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return;
  }
  anchor.href = url;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
