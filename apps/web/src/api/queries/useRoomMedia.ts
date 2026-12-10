import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo } from 'react';
import { useAccess } from '../AccessProvider';
import { useRuntime, useFeatureTransport, useSessionEpoch } from '../RuntimeProvider';
import { fetchDownload, uploadFile, type BlobResource } from '../clients/blobs';
import {
  attachRoomMedia,
  getRoomMediaDownload,
  listRoomMedia,
  removeRoomMedia,
  reorderRoomMedia,
  type RoomMedia,
  type RoomMediaPage,
  type RoomMediaVariant,
} from '../clients/roomMedia';
import { checkRoomMediaFile } from '../../lib/roomMediaLimits';
import { makeRoomThumbnail } from '../../lib/roomMediaThumbnail';
import { calKeys, useCalendarQueryClient } from './calendarKeys';
import { createMediaObjectUrl, holdObjectUrl } from './objectUrls';
import { RoomMediaRejectedError, readVideoDuration, sniffRoomMediaType } from './roomMediaUpload';

// Room media is read through the `calendar.settings` feature (apps/web/src/api/migratedModules.ts).
// A signed download URL lasts 300 s, so the cached data is kept for 240 s before it is refetched.
const ROOM_MEDIA_STALE_MS = 240_000;
const ROOM_MEDIA_GC_MS = 600_000;

/** The room's photos and videos in position order. `roomId` null disables the query. */
export function useRoomMedia(roomId: string | null) {
  const transport = useFeatureTransport('calendar.settings');
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useQuery<RoomMedia[]>(
    {
      queryKey: calKeys.media(epoch, roomId ?? ''),
      queryFn: ({ signal }) => listRoomMedia(transport, roomId ?? '', signal),
      enabled: roomId !== null && canAccess('calendar.settings'),
      staleTime: ROOM_MEDIA_STALE_MS,
      gcTime: ROOM_MEDIA_GC_MS,
    },
    queryClient
  );
}

/**
 * Uploads a photo or video, then attaches it. The browser reads the type from the first 64 bytes, checks
 * the count, the size, the type and (for a video) the length, and throws a RoomMediaRejectedError before
 * any upload when a rule fails. The upload declares the detected type, never the file's own. A photo also
 * gets a small copy (makeRoomThumbnail), uploaded and attached with it; a copy that cannot be made or
 * uploaded is skipped, and the photo still attaches.
 */
export function useAddRoomMedia(roomId: string) {
  const transport = useFeatureTransport('calendar.settings');
  const runtime = useRuntime();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useMutation<RoomMedia, Error, File>(
    {
      mutationFn: async (file) => {
        const detectedType = await sniffRoomMediaType(file);
        const durationSeconds = detectedType?.startsWith('video/') ? await readVideoDuration(file) : null;
        const current = await listRoomMedia(transport, roomId);
        const reason = checkRoomMediaFile({
          detectedType,
          sizeBytes: file.size,
          durationSeconds,
          currentCount: current.length,
        });
        if (reason !== null || detectedType === null) {
          throw new RoomMediaRejectedError(reason ?? 'type');
        }
        const external = runtime.router.external('calendar.settings');
        const thumbnail = detectedType?.startsWith('image/') ? await makeRoomThumbnail(file) : null;
        const blob: BlobResource = await uploadFile(transport, external, {
          name: file.name,
          type: detectedType,
          size: file.size,
          arrayBuffer: () => file.arrayBuffer(),
        });
        let thumbnailBlobId: string | undefined;
        if (thumbnail !== null) {
          try {
            // The type is read from the copy's bytes, as for the photo.
            const thumbnailType = await sniffRoomMediaType(thumbnail);
            if (thumbnailType !== null) {
              const thumbnailBlob: BlobResource = await uploadFile(transport, external, {
                name: file.name,
                type: thumbnailType,
                size: thumbnail.size,
                arrayBuffer: () => thumbnail.arrayBuffer(),
              });
              thumbnailBlobId = thumbnailBlob.id;
            }
          } catch {
            thumbnailBlobId = undefined;
          }
        }
        return attachRoomMedia(transport, roomId, blob.id, thumbnailBlobId);
      },
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: calKeys.media(epoch, roomId) });
        void queryClient.invalidateQueries({ queryKey: calKeys.roomsAll(epoch) });
      },
    },
    queryClient
  );
}

/** Sets the order to exactly the room's current ids. The cover follows the first image. */
export function useReorderRoomMedia(roomId: string) {
  const transport = useFeatureTransport('calendar.settings');
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useMutation<RoomMediaPage, Error, string[]>(
    {
      mutationFn: (mediaIds) => reorderRoomMedia(transport, roomId, mediaIds),
      onSuccess: (page) => {
        queryClient.setQueryData(calKeys.media(epoch, roomId), page.data);
        void queryClient.invalidateQueries({ queryKey: calKeys.roomsAll(epoch) });
      },
    },
    queryClient
  );
}

export function useRemoveRoomMedia(roomId: string) {
  const transport = useFeatureTransport('calendar.settings');
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  return useMutation<void, Error, string>(
    {
      mutationFn: (mediaId) => removeRoomMedia(transport, roomId, mediaId),
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: calKeys.media(epoch, roomId) });
        void queryClient.invalidateQueries({ queryKey: calKeys.roomsAll(epoch) });
      },
    },
    queryClient
  );
}

/**
 * The media as an object URL, fetched once per media id and variant and kept for 240 s after the last
 * view, so reopening the gallery does not download again. The type comes from the download response.
 * Null while the bytes load, when `enabled` is false, or when `mediaId` is null.
 */
export function useRoomMediaUrl(
  roomId: string,
  mediaId: string | null,
  enabled = true,
  variant?: RoomMediaVariant
): { url: string | null; isLoading: boolean; isError: boolean } {
  const transport = useFeatureTransport('calendar.settings');
  const runtime = useRuntime();
  const { canAccess } = useAccess();
  const epoch = useSessionEpoch();
  const queryClient = useCalendarQueryClient();
  const id = mediaId ?? '';
  const resolvedVariant = variant ?? 'original';
  // Memoized on what the URL depends on: a new key or callback on every render would re-run the
  // hold effect below, releasing and re-taking the object URL on every render.
  const queryKey = useMemo(
    () => calKeys.mediaUrl(epoch, id, resolvedVariant),
    [epoch, id, resolvedVariant]
  );
  // A refetch may have cached a newer URL by the time an older one is revoked; that one stays.
  const dropCachedUrl = useCallback(
    (revoked: string) => {
      if (queryClient.getQueryData(queryKey) === revoked) queryClient.removeQueries({ queryKey, exact: true });
    },
    [queryClient, queryKey]
  );

  const query = useQuery<string>(
    {
      queryKey,
      queryFn: async () => {
        const { download, blob } = await getRoomMediaDownload(transport, roomId, id, variant);
        const bytes = await fetchDownload(runtime.router.external('calendar.settings'), download.url);
        const url = createMediaObjectUrl(bytes, blob.contentType);
        // Registered and released at once, so the grace timer runs from now: a view that mounts within
        // the grace takes its own hold and stops the timer; if every view unmounted while the download
        // was in flight, the URL is revoked when the grace ends instead of leaking.
        holdObjectUrl(url, { graceMs: ROOM_MEDIA_STALE_MS, onRevoked: () => dropCachedUrl(url) })();
        return url;
      },
      enabled: enabled && mediaId !== null && canAccess('calendar.settings'),
      staleTime: ROOM_MEDIA_STALE_MS,
      gcTime: ROOM_MEDIA_GC_MS,
    },
    queryClient
  );

  const url = query.data ?? null;
  useEffect(() => {
    if (!url) return;
    return holdObjectUrl(url, { graceMs: ROOM_MEDIA_STALE_MS, onRevoked: () => dropCachedUrl(url) });
  }, [url, queryClient, queryKey, dropCachedUrl]);

  return { url, isLoading: query.isLoading, isError: query.isError };
}
