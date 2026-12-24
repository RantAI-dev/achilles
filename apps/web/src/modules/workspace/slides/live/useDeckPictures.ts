// Where the pictures of a deck load from, for its stage: each is asked for once, again when its signed
// address has run out, and again after a failure once the connection is back.
import { useCallback, useEffect, useRef, useState } from 'react';
import { resolveInlineMediaSrc } from '../../../../api/clients/fileDownload';
import { useWorkspaceQueryClient } from '../../../../api/queries/workspaceKeys';
import { useFeatureTransport, useRuntime, useSessionEpoch } from '../../../../api/RuntimeProvider';
import { BLOB_PREFIX } from '../../docs/editor/attributeRules';
import { imageDownloadOptions } from '../../docs/imageDownload';
import { INLINE_URL_STALE_MS } from '../../drive/useInlineFileUrl';
import type { ImageUrl, PictureSource } from '../stage/pictures';

interface Held {
  source: PictureSource;
  askedAt: number;
  release?: () => void;
}

export function useDeckPictures(assetId: string, connected: boolean): ImageUrl {
  const transport = useFeatureTransport('workspace');
  const external = useRuntime().router.external('workspace');
  const epoch = useSessionEpoch();
  const queryClient = useWorkspaceQueryClient();
  const [pictures] = useState(() => new Map<string, Held>());
  const [version, setVersion] = useState(0);
  // Read when a picture is asked for, so that a new runtime object draws nothing again.
  const door = useRef({ transport, external, epoch, queryClient });
  door.current = { transport, external, epoch, queryClient };

  const load = useCallback(
    async (blobId: string, held: Held) => {
      const { transport, external, epoch, queryClient } = door.current;
      try {
        const download = await queryClient.fetchQuery(imageDownloadOptions(queryClient, transport, epoch, assetId, blobId));
        const found = await resolveInlineMediaSrc(external, download.url, download.contentType ?? 'image/png', new AbortController().signal);
        // The screen has gone meanwhile.
        if (pictures.get(blobId) !== held) return found.revoke();
        held.release?.();
        held.release = found.revoke;
        held.source = { url: found.src };
      } catch {
        // An address that was shown stays, so that a picture on screen does not go away.
        if (held.source === 'loading') held.source = 'failed';
      }
      setVersion((n) => n + 1);
    },
    [assetId, pictures],
  );

  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      // Strict mode runs this and the effect again at once: what is on its way stays awaited.
      queueMicrotask(() => {
        if (!gone.current) return;
        for (const held of pictures.values()) held.release?.();
        pictures.clear();
      });
    };
  }, [pictures]);

  useEffect(() => {
    if (!connected) return;
    let again = false;
    for (const [blobId, held] of pictures) if (held.source === 'failed') again = pictures.delete(blobId);
    if (again) setVersion((n) => n + 1);
  }, [connected, pictures]);

  // A new function for each answer: the stage and the thumbnails draw again.
  return useCallback(
    (picture) => {
      const blobId = picture.src.slice(BLOB_PREFIX.length);
      let held = pictures.get(blobId);
      const expired = held && typeof held.source !== 'string' && Date.now() - held.askedAt > INLINE_URL_STALE_MS;
      if (!held || expired) {
        if (!held) pictures.set(blobId, (held = { source: 'loading', askedAt: 0 }));
        held.askedAt = Date.now();
        const asked = held;
        // Not while something renders: the answer sets state.
        queueMicrotask(() => void load(blobId, asked));
      }
      return held!.source;
    },
    [version, pictures, load],
  );
}
